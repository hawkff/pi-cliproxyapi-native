import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  type Api,
  type AssistantMessage,
  type Context,
  createModels,
  getSupportedThinkingLevels,
  hasApi,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  isRetryableAssistantError,
  type Model,
  normalizeContext,
} from "@earendil-works/pi-ai";
import { DefaultResourceLoader, ModelRuntime, resolveCliModel } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import extension from "../extensions/index.ts";
import {
  IMAGE_API,
  mapCatalog,
  mapImageModels,
  modelRoute,
  parseCatalog,
  routedName,
} from "../src/catalog.ts";
import { claudeQuotaState, fetchClaudeQuota, waitForClaudeQuota } from "../src/claude-quota.ts";
import { isRecord, normalizeBaseUrl, PROVIDER_ID, parseConfig } from "../src/config.ts";
import {
  builtinCatalog,
  createCliproxyProvider,
  discover,
  metadataCatalog,
  nonStrictTools,
  quotaRetryAt,
} from "../src/provider.ts";
import { server } from "./server.ts";

const key = "fixture-api-key";
const known: Model<Api>[] = [
  ["anthropic", "anthropic-messages", "claude-fixture"],
  ["openai", "openai-responses", "gpt-fixture"],
  ["openai-codex", "openai-codex-responses", "codex-fixture"],
  ["google", "google-generative-ai", "gemini-fixture"],
  ["openai", "openai-completions", "chat-fixture"],
].map(([provider, api, id]) => ({
  id,
  provider,
  api,
  name: id,
  baseUrl: "https://upstream.example/v1",
  headers: { "x-upstream-only": "must-not-forward" },
  reasoning: true,
  thinkingLevelMap: { off: null, high: "high", xhigh: "max", max: "max" },
  input: ["text", "image"],
  contextWindow: 128000,
  maxTokens: 8192,
  cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
  compat: {
    forceAdaptiveThinking: true,
    supportsMidConvoSystemMessages: true,
    supportsMidConvoToolChanges: true,
    supportsMidConvoToolAdditions: true,
  },
}));
const catalog = { data: known.map(({ id, provider }) => ({ id, owned_by: provider })) };
const noEnvironment = { env: async () => undefined, fileExists: async () => false };

async function collection(baseUrl: string, store = new InMemoryModelsStore(), authenticated = true) {
  const credentials = new InMemoryCredentialStore();
  if (authenticated) await credentials.modify(PROVIDER_ID, async () => ({ type: "api_key", key }));
  const models = createModels({ credentials, modelsStore: store, authContext: noEnvironment });
  const provider = createCliproxyProvider(parseConfig({ baseUrl }), known);
  models.setProvider(provider);
  return { models, provider, store };
}

test("configuration normalizes prefixes and rejects unsafe or invalid values", () => {
  assert.equal(normalizeBaseUrl("http://localhost:8317/v1/"), "http://localhost:8317");
  assert.equal(normalizeBaseUrl("https://proxy.example/gateway/v1beta"), "https://proxy.example/gateway");
  assert.equal(normalizeBaseUrl("http://[::1]:8317"), "http://[::1]:8317");
  for (const value of [
    "ftp://proxy.example",
    "http://proxy.example",
    "https://x:y@proxy.example",
    "https://proxy.example?key=fixture",
    "https://proxy.example#fragment",
    "not-a-url",
  ]) {
    assert.throws(() => normalizeBaseUrl(value));
  }
  for (const value of [
    null,
    [],
    { apiKey: "fixture" },
    { baseUrl: 7 },
    { aliases: null },
    { aliases: [] },
    { aliases: { alias: 7 } },
    { aliases: { alias: "unsupported/example" } },
    { aliases: { alias: "anthropicX" } },
    { aliases: { alias: "anthropic/" } },
    { quota: null },
    { quota: { waitForWeeklyReset: "true" } },
    { quota: { unknown: true } },
    ...[null, "529", 399, 429.5, 600].map((cooldownStatusCode) => ({ quota: { cooldownStatusCode } })),
  ]) {
    assert.throws(() => parseConfig(value));
  }
  assert.equal(parseConfig({}).quota.cooldownStatusCode, 529);
  assert.equal(parseConfig({}).quota.waitForWeeklyReset, false);
  assert.equal(parseConfig({ quota: { waitForWeeklyReset: true } }).quota.waitForWeeklyReset, true);
  assert.equal(
    parseConfig({ baseUrl: "https://old.example" }, "https://new.example").baseUrl,
    "https://new.example",
  );
  assert.equal(parseConfig({ baseUrl: "https://old.example" }, "").baseUrl, "https://old.example");
  assert.equal(parseConfig({}, "").baseUrl, "http://localhost:8317");
  assert.throws(() => parseConfig({ baseUrl: "" }));
});

test("mapping keeps native metadata and routes every supported family to the proxy", () => {
  const before = structuredClone(known);
  const result = mapCatalog(catalog, parseConfig({}), known);
  assert.equal(result.models.length, 5);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(
    result.models.map((model) => model.api),
    [
      "anthropic-messages",
      "openai-responses",
      "openai-responses",
      "google-generative-ai",
      "openai-completions",
    ],
  );
  assert.deepEqual(
    result.models.map((model) => model.baseUrl),
    [
      "http://localhost:8317",
      "http://localhost:8317/v1",
      "http://localhost:8317/v1",
      "http://localhost:8317/v1beta",
      "http://localhost:8317/v1",
    ],
  );
  for (const model of result.models) {
    assert.equal(model.provider, PROVIDER_ID);
    assert.equal(model.headers, undefined);
    assert.deepEqual(model.cost, known[0].cost);
    assert.deepEqual(model.thinkingLevelMap, known[0].thinkingLevelMap);
    assert.equal(model.contextWindow, 128000);
  }
  assert.deepEqual(known, before);
  const claude = result.models[0];
  assert.ok(hasApi(claude, "anthropic-messages"));
  assert.equal(claude.compat?.forceAdaptiveThinking, true);
  assert.equal(claude.compat?.supportsEagerToolInputStreaming, false);
  assert.equal(claude.compat?.supportsMidConvoToolChanges, false);
  for (const model of result.models) {
    if (hasApi(model, "google-generative-ai")) continue;
    const compat = model.compat;
    const midConvo =
      compat && "supportsMidConvoSystemMessages" in compat
        ? compat.supportsMidConvoSystemMessages
        : undefined;
    // OpenAI-owned Responses routes keep Pi's transcript capabilities; other families stay conservative.
    assert.equal(midConvo, hasApi(model, "openai-responses"));
    if (hasApi(model, "openai-completions")) assert.equal(model.compat?.supportsMidConvoToolAdditions, false);
  }
});

test("aliases keep wire IDs, hidden entries disappear, and unknowns are not guessed", () => {
  const config = parseConfig({ aliases: { "team-chat": "anthropic/claude-fixture" } });
  const result = mapCatalog(
    {
      data: [
        { id: "team-chat" },
        { id: "team-chat" },
        { id: "future-fixture" },
        { id: "gpt-fixture", visibility: "hide" },
      ],
    },
    config,
    known,
  );
  assert.deepEqual(
    result.models.map((model) => model.id),
    ["team-chat"],
  );
  assert.deepEqual(result.skipped, ["future-fixture"]);
  const ambiguous = [...known, { ...known[1], id: known[0].id }];
  assert.equal(mapCatalog({ data: [{ id: known[0].id }] }, config, ambiguous).models.length, 0);
  assert.equal(
    mapCatalog({ data: [{ id: known[0].id, owned_by: "claude" }] }, config, ambiguous).models[0].api,
    "anthropic-messages",
  );
});

test("auth prefixes keep separate entries and reuse metadata without guessing custom prefixes", () => {
  const config = parseConfig({
    aliases: {
      "team-chat": "anthropic/claude-fixture",
      "api/team-chat": "openai/gpt-fixture",
    },
  });
  const ids = known.flatMap(({ id }) => [id, `oauth/${id}`, `api/${id}`]);
  const data = [...ids, "oauth/team-chat", "api/team-chat", "custom/claude-fixture", "API/claude-fixture"];
  const mapped = mapCatalog({ data: data.map((id) => ({ id })) }, config, known);
  assert.deepEqual(
    mapped.models.map((model) => model.id),
    data.slice(0, -2),
  );
  assert.deepEqual(mapped.skipped, data.slice(-2));
  for (const model of mapped.models) {
    assert.match(
      model.name,
      model.id.startsWith("api/")
        ? / · API key$/
        : model.id.startsWith("oauth/")
          ? / · OAuth$/
          : / · Automatic \(proxy routing\)$/,
    );
  }
  assert.equal(mapped.models.find((model) => model.id === "oauth/team-chat")?.api, "anthropic-messages");
  assert.equal(mapped.models.find((model) => model.id === "api/team-chat")?.api, "openai-responses");
  const ambiguous = [...known, { ...known[1], id: known[0].id }];
  assert.deepEqual(mapCatalog({ data: [{ id: "api/claude-fixture" }] }, config, ambiguous).models, []);
  assert.equal(
    mapCatalog({ data: [{ id: "api/claude-fixture", owned_by: "claude" }] }, config, ambiguous).models[0].api,
    "anthropic-messages",
  );
});

test("Antigravity tier IDs use exact metadata fallbacks without changing advertised IDs", () => {
  const sources = builtinCatalog();
  for (const [provider, canonical, tier] of [
    ["anthropic", "claude-opus-5-5", "high"],
    ["anthropic", "claude-sonnet-5-5", "high"],
    ["google", "gemini-4-argon", "high"],
    ["google", "gemini-4-carbon", "high"],
    ["google", "gemini-4-hydrogen", "xhigh"],
    ["google", "gemini-4-neon", "xhigh"],
    ["google", "gemini-3.8-flash", "high"],
    ["google", "gemini-3.8-flash", "tiered"],
  ]) {
    const reference = sources.find((model) => model.provider === provider && model.id === canonical);
    assert.ok(reference);
    const bare = `${canonical}-${tier}`;
    for (const id of [
      bare,
      ...["antigravity", "vertex", "api", "oauth"].map((prefix) => `${prefix}/${bare}`),
    ]) {
      const catalog = { data: [{ id }] };
      const mapped = mapCatalog(catalog, parseConfig({}), sources);
      assert.deepEqual(mapped.skipped, []);
      assert.equal(mapped.models.length, 1);
      const model = mapped.models[0];
      assert.equal(model.id, id);
      assert.equal(model.name, routedName(id, `${id} (${reference.name})`));
      assert.equal(model.api, reference.api);
      assert.equal(model.contextWindow, reference.contextWindow);
      assert.equal(model.maxTokens, reference.maxTokens);
      assert.deepEqual(model.thinkingLevelMap, reference.thinkingLevelMap);
      assert.deepEqual(model.cost, reference.cost);
      assert.deepEqual(mapCatalog(catalog, parseConfig({}), known).skipped, [id]);
      assert.deepEqual(mapCatalog(catalog, parseConfig({}), [reference, reference]).models, []);
      const exact: Model<Api> = { ...reference, id: bare, contextWindow: 42 };
      assert.equal(mapCatalog(catalog, parseConfig({}), [...sources, exact]).models[0].contextWindow, 42);
      assert.deepEqual(
        mapCatalog(catalog, parseConfig({}), [...sources, exact, { ...known[1], id: bare }]).models,
        [],
      );
      const config = parseConfig({ aliases: { [bare]: "openai/gpt-fixture" } });
      assert.equal(mapCatalog(catalog, config, [...sources, ...known]).models[0].api, "openai-responses");
      assert.deepEqual(mapCatalog(catalog, config, sources).models, []);
      const fullAlias = parseConfig({
        aliases: { [bare]: "openai/gpt-fixture", [id]: "google/gemini-fixture" },
      });
      assert.equal(
        mapCatalog(catalog, fullAlias, [...sources, ...known]).models[0].api,
        "google-generative-ai",
      );
    }
    for (const id of [`${bare}-extra`, `${canonical}-low`, `custom/${bare}`, `Antigravity/${bare}`]) {
      assert.deepEqual(mapCatalog({ data: [{ id }] }, parseConfig({}), sources).skipped, [id]);
    }
  }
});

test("Copilot-owned IDs use Copilot metadata, and other owners keep native metadata", () => {
  const sources = builtinCatalog();
  const data = [
    { id: "claude-sonnet-5.5", owned_by: "copilot" },
    { id: "mai-code-2", owned_by: "copilot" },
    { id: "copilot/mai-code-2", owned_by: "copilot" },
    { id: "oauth/copilot/claude-sonnet-5.5", owned_by: "copilot" },
    { id: "copilot/gpt-6.2-sol", owned_by: "copilot" },
    { id: "gpt-6.2-sol", owned_by: "copilot" },
    { id: "gemini-4-argon", owned_by: "antigravity" },
    { id: "antigravity/gemini-4-argon", owned_by: "antigravity" },
    { id: "claude-opus-5.5", owned_by: "antigravity" },
    { id: "copilot/claude-opus-5.5", owned_by: "custom" },
    { id: "copilot/custom/mai-code-2", owned_by: "copilot" },
  ];
  const mapped = mapCatalog({ data }, parseConfig({}), sources);
  assert.deepEqual(
    mapped.skipped,
    data.slice(-3).map(({ id }) => id),
  );
  assert.deepEqual(
    mapped.models.map(({ id }) => id),
    data.slice(0, -3).map(({ id }) => id),
  );
  assert.match(mapped.models[2].name, / · Copilot$/);
  assert.match(mapped.models[3].name, / · Copilot · OAuth$/);
  for (const model of mapped.models) {
    const owner = data.find(({ id }) => id === model.id)?.owned_by;
    const reference = sources.find(
      (source) =>
        source.provider === (owner === "copilot" ? "github-copilot" : "google") &&
        source.id === modelRoute(model.id).metadataId,
    );
    assert.ok(reference, model.id);
    assert.equal(model.provider, PROVIDER_ID);
    assert.equal(model.api, reference.api);
    assert.equal(model.contextWindow, reference.contextWindow);
    assert.equal(model.maxTokens, reference.maxTokens);
    // Copilot's editor headers belong to Copilot, not to the proxy.
    assert.equal(model.headers, undefined);
    assert.deepEqual(model.promptCache, reference.promptCache);
  }
  const claude = mapped.models[0];
  assert.ok(hasApi(claude, "anthropic-messages"));
  assert.equal(claude.compat?.supportsStrictTools, false);
  // A Copilot-owned alias to native Claude metadata keeps Pi's cache refreshes too.
  const native = sources.find((model) => model.provider === "anthropic");
  assert.ok(native);
  const aliased = mapCatalog(
    { data: [{ id: "team-claude", owned_by: "copilot" }] },
    parseConfig({ aliases: { "team-claude": `anthropic/${native.id}` } }),
    sources,
  ).models[0];
  assert.deepEqual(aliased.promptCache, native.promptCache);
});

test("Copilot aliases stay separate from bare names and media routes", () => {
  const aliases = {
    team: "google/gemini-fixture",
    "copilot/team": "anthropic/claude-fixture",
    "oauth/copilot/override": "openai/gpt-fixture",
    "copilot/override": "google/gemini-fixture",
  };
  const ids = ["copilot/team", "oauth/copilot/team", "oauth/copilot/override"];
  const data = ids.map((id) => ({ id, owned_by: "copilot" }));
  const mapped = mapCatalog({ data }, parseConfig({ aliases }), known);
  assert.deepEqual(
    mapped.models.map((model) => model.api),
    ["anthropic-messages", "anthropic-messages", "openai-responses"],
  );
  const media = { data: [{ id: "copilot/gpt-image-2" }, { id: "oauth/copilot/gemini-3-pro-image" }] };
  assert.deepEqual(mapImageModels(media, parseConfig({})), []);
});

test("Claude routes keep message threads off and report one-hour caches except on API keys", () => {
  const claude: Model<Api> = {
    ...known[0],
    promptCache: { short: 300, long: 3600 },
    compat: { ...known[0].compat, supportsMessageThreads: true },
  };
  const ids = [
    claude.id,
    ...["oauth", "vertex", "antigravity", "api"].map((prefix) => `${prefix}/${claude.id}`),
    known[1].id,
  ];
  const mapped = mapCatalog({ data: ids.map((id) => ({ id })) }, parseConfig({}), [
    claude,
    ...known.slice(1),
  ]);
  assert.deepEqual(
    mapped.models.map(({ id, promptCache }) => [id, promptCache]),
    ids.map((id) => [
      id,
      id === known[1].id
        ? undefined
        : id.startsWith("api/")
          ? claude.promptCache
          : { short: 3600, long: 3600 },
    ]),
  );
  for (const model of mapped.models.slice(0, -1)) {
    assert.ok(hasApi(model, "anthropic-messages"));
    assert.equal(model.compat?.supportsMessageThreads, false);
  }
});

test("malformed catalogs fail rather than replacing a working list, and unusable IDs are skipped", () => {
  for (const value of [
    null,
    {},
    { data: null },
    { data: [null] },
    { data: [{}] },
    { data: [{ id: 7 }] },
    { data: [{ id: "bad\nvalue" }] },
    { data: [{ id: "valid", owned_by: {} }] },
    { data: Array(10001).fill({ id: "fixture" }) },
  ]) {
    assert.throws(() => parseCatalog(value));
  }
  assert.deepEqual(parseCatalog({ data: [] }), []);
  // An owner is only a hint. The proxy reports a custom provider's configured name, which may be empty.
  const named = { data: ["My Router", "", "claude"].map((owned_by) => ({ id: known[0].id, owned_by })) };
  assert.deepEqual(
    parseCatalog(named).map(({ owner }) => owner),
    [undefined, undefined, "claude"],
  );
  assert.equal(mapCatalog(named, parseConfig({}), known).models[0].api, "anthropic-messages");
  // The proxy accepts any text as a model alias. One that requests cannot carry must not hide the rest.
  const ids = ["bad\nvalue", "two words", "", "モデル", "x".repeat(257), known[0].id];
  assert.deepEqual(
    parseCatalog({ data: ids.map((id) => ({ id })) }).map(({ id }) => id),
    [known[0].id],
  );
});

test("native refresh persists metadata, restores offline, keeps failures, and accepts an empty catalog", async (t) => {
  let body: unknown = catalog;
  let status = 200;
  let requests = 0;
  const baseUrl = await server(t, (req, res) => {
    requests++;
    assert.equal(req.url, "/gateway/v1/models");
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  const first = await collection(`${baseUrl}/gateway`);
  assert.equal((await first.models.refresh()).errors.size, 0);
  assert.equal(first.provider.getModels().length, 5);
  const stored = await first.store.read(PROVIDER_ID);
  assert.ok(stored?.etag);
  assert.ok(!JSON.stringify(stored).includes(key));
  assert.ok(!JSON.stringify(stored).includes("must-not-forward"));
  const second = await collection(`${baseUrl}/gateway`, first.store);
  await second.models.refresh({ allowNetwork: false });
  assert.equal(requests, 1);
  assert.equal(second.provider.getModels().length, 5);
  status = 401;
  body = { error: key };
  const failed = await second.models.refresh({ force: true });
  assert.match(failed.errors.get(PROVIDER_ID)?.message ?? "", /HTTP 401/);
  assert.ok(!failed.errors.get(PROVIDER_ID)?.message.includes(key));
  assert.equal(second.provider.getModels().length, 5);
  status = 200;
  // A catalog without one usable ID is broken, not empty.
  for (const broken of [{ broken: true }, { data: [{ id: "" }] }]) {
    body = broken;
    assert.equal((await second.models.refresh()).errors.size, 1);
    assert.equal(second.provider.getModels().length, 5);
  }
  body = { data: [] };
  await second.models.refresh();
  assert.equal(second.provider.getModels().length, 0);
  assert.equal((await second.store.read(PROVIDER_ID))?.models.length, 0);
});

test("fresh Pi runtimes need provider registration to resolve cached models and thinking suffixes", async (t) => {
  let requests = 0;
  const baseUrl = await server(t, (_req, res) => {
    requests++;
    res.end(JSON.stringify(catalog));
  });
  const first = await collection(baseUrl);
  await first.models.refresh();
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(PROVIDER_ID, async () => ({ type: "api_key", key }));
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    modelsStore: first.store,
    credentials,
  });
  const reference = `${PROVIDER_ID}/${known[0].id}`;
  for (const suffix of ["", ":high", ":max"]) {
    assert.ok(resolveCliModel({ cliModel: `${reference}${suffix}`, modelRuntime: runtime }).error);
  }
  runtime.registerNativeProvider(createCliproxyProvider(parseConfig({ baseUrl }), known));
  assert.equal((await runtime.refresh({ allowNetwork: false })).errors.size, 0);
  assert.equal(runtime.getAvailableSnapshot().filter((model) => model.provider === PROVIDER_ID).length, 5);
  for (const source of known) {
    for (const level of [undefined, "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
      const resolved = resolveCliModel({
        cliModel: `${PROVIDER_ID}/${source.id}${level ? `:${level}` : ""}`,
        modelRuntime: runtime,
      });
      assert.equal(resolved.error, undefined);
      assert.equal(resolved.warning, undefined);
      assert.equal(resolved.model?.provider, PROVIDER_ID);
      assert.equal(resolved.model?.id, source.id);
      assert.equal(resolved.thinkingLevel, level);
      assert.deepEqual(resolved.model?.thinkingLevelMap, source.thinkingLevelMap);
      assert.ok(resolved.model);
      assert.deepEqual(getSupportedThinkingLevels(resolved.model), [
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
    }
  }
  assert.equal(requests, 1);
});

test("old-policy chat catalogs cannot restore qualified retired media aliases", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Offline restoration must not contact the proxy"));
  const id = "vertex/imagen-4.0-generate-001";
  const config = parseConfig({ aliases: { [id]: "google/gemini-fixture" } });
  const provider = createCliproxyProvider(config, known);
  await provider.refreshModels({
    allowNetwork: false,
    signal: AbortSignal.timeout(5000),
    stored: {
      etag: createHash("sha256")
        .update(JSON.stringify([1, config]))
        .digest("hex"),
      models: [{ ...known[3], id, provider: PROVIDER_ID, headers: undefined }],
    },
    async publish(publication) {
      publication.update?.();
      return true;
    },
  });
  assert.deepEqual(provider.getModels(), []);
});

test("previous Pi compatibility catalogs cannot restore unverified transcript capabilities", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Offline restoration must not contact the proxy"));
  const config = parseConfig({});
  const provider = createCliproxyProvider(config, known);
  await provider.refreshModels({
    allowNetwork: false,
    signal: AbortSignal.timeout(5000),
    stored: {
      etag: createHash("sha256")
        .update(JSON.stringify([3, config]))
        .digest("hex"),
      models: [{ ...known[0], provider: PROVIDER_ID, headers: undefined }],
    },
    async publish(publication) {
      publication.update?.();
      return true;
    },
  });
  assert.deepEqual(provider.getModels(), []);
});

test("cache cannot cross endpoints or alias configurations", async (t) => {
  const baseUrl = await server(t, (_req, res) => res.end(JSON.stringify(catalog)));
  const first = await collection(baseUrl);
  await first.models.refresh();
  const weekly = createCliproxyProvider(parseConfig({ baseUrl, quota: { waitForWeeklyReset: true } }), known);
  first.models.setProvider(weekly);
  await first.models.refresh({ allowNetwork: false });
  assert.equal(weekly.getModels().length, 5);
  const changed = await collection(`${baseUrl}/different`, first.store);
  await changed.models.refresh({ allowNetwork: false });
  assert.equal(changed.provider.getModels().length, 0);
  const aliasProvider = createCliproxyProvider(
    parseConfig({ baseUrl, aliases: { alias: "anthropic/claude-fixture" } }),
    known,
  );
  first.models.setProvider(aliasProvider);
  await first.models.refresh({ allowNetwork: false });
  assert.equal(aliasProvider.getModels().length, 0);
});

test("unconfigured providers and offline refreshes do not access the network", async (t) => {
  let requests = 0;
  const baseUrl = await server(t, (_req, res) => {
    requests++;
    res.end(JSON.stringify(catalog));
  });
  const { models } = await collection(baseUrl, undefined, false);
  await models.refresh();
  await models.refresh({ allowNetwork: false });
  assert.equal(requests, 0);
  assert.equal(await models.getAuth(PROVIDER_ID), undefined);
});

test("stored keys win over ambient keys, and login validates without publishing credentials", async (t) => {
  const baseUrl = await server(t, (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    res.end(JSON.stringify(catalog));
  });
  const { provider } = await collection(baseUrl);
  const auth = provider.auth.apiKey;
  assert.ok(auth?.login);
  const result = await auth.resolve({
    credential: { type: "api_key", key },
    ctx: { ...noEnvironment, env: async () => "wrong-fixture-key" },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(result?.auth.apiKey, key);
  assert.equal(result?.auth.headers?.Authorization, `Bearer ${key}`);
  const credential = await auth.login({
    prompt: async () => key,
    notify() {},
    signal: AbortSignal.timeout(5000),
  });
  assert.deepEqual(credential, { type: "api_key", key });
  assert.deepEqual(provider.getModels(), []);
  await assert.rejects(
    auth.resolve({
      ctx: { ...noEnvironment, env: async () => "bad\nkey" },
      signal: AbortSignal.timeout(5000),
    }),
    /without whitespace/,
  );
});

test("discovery rejects redirects, oversized bodies, and raw error content", async (t) => {
  let mode = "redirect";
  const baseUrl = await server(t, (_req, res) => {
    if (mode === "redirect") res.writeHead(302, { location: "https://must-not-contact.example" }).end();
    else if (mode === "oversized") res.end("x".repeat(4 * 1024 * 1024 + 1));
    else res.end(`invalid-json-${key}`);
  });
  const run = () => discover(parseConfig({ baseUrl }), key, AbortSignal.timeout(5000), known);
  await assert.rejects(run(), /redirect error/);
  mode = "oversized";
  await assert.rejects(run(), /larger than 4 MiB/);
  mode = "malformed";
  await assert.rejects(run(), (error: unknown) => error instanceof Error && !error.message.includes(key));
});

test("cancelled and superseded refreshes cannot overwrite the latest catalog", async (t) => {
  let count = 0;
  const waiting = Promise.withResolvers<void>();
  const baseUrl = await server(t, (_req, res) => {
    count++;
    if (count === 1) {
      waiting.resolve();
      return;
    }
    res.end(JSON.stringify({ data: [{ id: "gpt-fixture" }] }));
  });
  const { models, provider } = await collection(baseUrl);
  const first = models.refresh();
  await waiting.promise;
  const second = models.refresh({ force: true });
  await Promise.all([first, second]);
  assert.deepEqual(
    provider.getModels().map((model) => model.id),
    ["gpt-fixture"],
  );
  const signal = AbortSignal.abort();
  assert.equal((await models.refresh({ signal })).aborted, true);
  assert.equal(count, 2);
});

test("non-strict Responses tools retain optional arguments and explicit strictness", () => {
  const input = {
    tools: [
      {
        type: "function",
        name: "optional",
        parameters: { type: "object", properties: { optional: { type: "string" } } },
      },
      { type: "function", strict: true },
      { type: "custom", name: "grammar" },
    ],
  };
  const output = nonStrictTools(input);
  assert.ok(isRecord(output) && Array.isArray(output.tools));
  assert.equal(output.tools[0].strict, null);
  assert.equal(output.tools[1].strict, true);
  assert.equal(output.tools[2].strict, undefined);
  assert.ok(!("strict" in input.tools[0]));
});

function sse(res: ServerResponse, events: unknown[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) {
    if (isRecord(event) && typeof event.type === "string") res.write(`event: ${event.type}\n`);
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

function respond(res: ServerResponse, api: string, model?: string) {
  if (api === "anthropic-messages") {
    sse(res, [
      {
        type: "message_start",
        message: {
          id: "fixture-message",
          model,
          type: "message",
          role: "assistant",
          content: [],
          usage: { input_tokens: 3, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]);
  } else if (api === "google-generative-ai") {
    sse(res, [
      {
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
      },
    ]);
  } else if (api === "openai-completions") {
    sse(res, [
      {
        id: "fixture",
        choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
      },
      {
        id: "fixture",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      },
    ]);
  } else {
    const item = {
      type: "message",
      id: "msg_fixture",
      role: "assistant",
      content: [{ type: "output_text", text: "ok", annotations: [] }],
    };
    sse(res, [
      { type: "response.created", response: { id: "resp_fixture" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, delta: "ok" },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_fixture",
          status: "completed",
          output: [item],
          usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
        },
      },
    ]);
  }
}

test("native adapters stream each family and qualified route through the right endpoint with the proxy key", async (t) => {
  for (const source of known.flatMap((model) => [
    model,
    ...["vertex", "antigravity", "api", "oauth"].map((prefix) => ({ ...model, id: `${prefix}/${model.id}` })),
  ])) {
    await t.test(source.id, async (t) => {
      const actualApi = source.api === "openai-codex-responses" ? "openai-responses" : source.api;
      let seenPath = "";
      let seenBody: unknown;
      let providerEvents = 0;
      const baseUrl = await server(t, (req, res) => {
        assert.equal(req.headers.authorization, `Bearer ${key}`);
        assert.equal(req.headers["x-upstream-only"], undefined);
        if (req.method === "GET") {
          res.end(JSON.stringify({ data: [{ id: source.id, owned_by: source.provider }] }));
          return;
        }
        seenPath = req.url ?? "";
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          seenBody = JSON.parse(body);
          respond(res, actualApi, source.id.slice(source.id.indexOf("/") + 1));
        });
      });
      const { models } = await collection(`${baseUrl}/gateway`);
      await models.refresh();
      const model = models.getModel(PROVIDER_ID, source.id);
      assert.ok(model);
      const stream = models.streamSimple(
        { ...model, baseUrl: "https://must-not-contact.example" },
        {
          systemPrompt: "fixture-system",
          messages: [
            { role: "user", content: "fixture", timestamp: 0 },
            {
              role: "system",
              content: "fixture-update",
              toolsAdded: [
                { name: "late_fixture_tool", description: "Fixture tool", parameters: Type.Object({}) },
              ],
              timestamp: 0,
            },
            { role: "user", content: "Return ok.", timestamp: 0 },
          ],
          tools: [
            {
              name: "fixture_tool",
              description: "Fixture tool",
              parameters: Type.Object({ optional: Type.Optional(Type.String()) }),
            },
          ],
        },
        {
          maxTokens: 32,
          maxRetries: 0,
          signal: AbortSignal.timeout(10000),
          reasoning: actualApi === "anthropic-messages" ? "high" : undefined,
          async onProviderStreamEvent(event, hookModel) {
            await Promise.resolve();
            assert.ok(isRecord(event));
            assert.equal(hookModel.id, source.id);
            assert.equal(hookModel.provider, PROVIDER_ID);
            assert.equal(hookModel.api, actualApi);
            assert.ok(hookModel.baseUrl.startsWith(`${baseUrl}/gateway`));
            providerEvents++;
          },
        },
      );
      const partials = new Set<AssistantMessage>();
      for await (const event of stream) {
        if ("partial" in event) partials.add(event.partial);
      }
      const result = await stream.result();
      if (actualApi !== "google-generative-ai") assert.equal(partials.size, 1);
      assert.equal(result.stopReason, "stop", result.errorMessage);
      assert.equal(
        result.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join(""),
        "ok",
      );
      assert.equal(result.usage.output, 1);
      assert.ok(providerEvents > 0);
      if (source.id.includes("/")) assert.equal(result.model, source.id);
      const expected =
        actualApi === "anthropic-messages"
          ? "/gateway/v1/messages"
          : actualApi === "google-generative-ai"
            ? `/gateway/v1beta/models/${source.id}:streamGenerateContent`
            : actualApi === "openai-completions"
              ? "/gateway/v1/chat/completions"
              : "/gateway/v1/responses";
      const requestUrl = new URL(seenPath, baseUrl);
      assert.equal(requestUrl.pathname, expected);
      if (actualApi === "google-generative-ai") assert.equal(requestUrl.searchParams.get("alt"), "sse");
      assert.ok(isRecord(seenBody));
      for (const marker of ["fixture-system", "fixture-update", "late_fixture_tool"])
        assert.ok(JSON.stringify(seenBody).includes(marker), marker);
      if (actualApi !== "google-generative-ai") assert.equal(seenBody.model, source.id);
      if (actualApi === "anthropic-messages") {
        assert.ok(isRecord(seenBody.thinking));
        assert.equal(seenBody.thinking.type, "adaptive");
        assert.deepEqual(seenBody.output_config, { effort: "high" });
      }
      if (actualApi === "openai-responses") {
        assert.ok(Array.isArray(seenBody.tools));
        assert.equal(seenBody.tools[0].strict, null);
        assert.ok(!seenBody.tools[0].parameters.required?.includes("optional"));
      }
    });
  }
});

test("quota timing requires a temporary limit and a bounded future reset", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const response = (status: number, retryAfter?: string) => ({
    status,
    headers: new Headers(retryAfter === undefined ? {} : { "retry-after": retryAfter }),
  });
  const cooldown = JSON.stringify({ error: { code: "model_cooldown", reset_seconds: 3180 } });
  assert.equal(quotaRetryAt(`429 ${cooldown}`, undefined, now), now + 3181000);
  assert.equal(quotaRetryAt("Too many requests", response(429, "3180"), now), now + 3181000);
  assert.equal(quotaRetryAt(cooldown, response(403), now), now + 3181000);
  for (const type of ["rate_limit_error", "rate_limit_exceeded", "usage_limit_reached"]) {
    assert.equal(
      quotaRetryAt(JSON.stringify({ error: { type, reset_seconds: 3180 } }), response(429), now),
      now + 3181000,
    );
  }
  assert.equal(quotaRetryAt(cooldown, response(429, "604800"), now), now + 604801000);
  assert.equal(quotaRetryAt(undefined, response(429, "Tue, 01 Jan 2030 00:53:00 GMT"), now), now + 3181000);
  const skewed = response(429, "Tue, 01 Jan 2030 00:53:00 GMT");
  skewed.headers.set("date", "Tue, 01 Jan 2030 00:00:00 GMT");
  assert.equal(quotaRetryAt(undefined, skewed, now + 30000), now + 3211000);
  for (const status of [200, 401, 404, 500]) {
    assert.equal(quotaRetryAt(cooldown, response(status, "3180"), now), undefined);
  }
  assert.equal(quotaRetryAt("Forbidden", response(403, "3180"), now), undefined);
  assert.equal(quotaRetryAt('{"error":{"type":"permission_error"}}', response(403, "3180"), now), undefined);
  for (const delay of [
    "",
    "0",
    "-1",
    "1e3",
    "Infinity",
    "604801",
    "9".repeat(400),
    "Mon, 31 Dec 2029 23:00:00 GMT",
  ]) {
    assert.equal(quotaRetryAt("Rate limit", response(429, delay), now), undefined, delay);
  }
  for (const reset_seconds of [null, "3180", -1, 0, 604801, 1e100]) {
    assert.equal(
      quotaRetryAt(JSON.stringify({ error: { code: "model_cooldown", reset_seconds } }), undefined, now),
      undefined,
    );
  }
  for (const message of [
    undefined,
    "quota exceeded",
    "{broken}",
    cooldown.repeat(1000),
    '{"error":{"code":"model_cooldown"}}',
  ]) {
    assert.equal(quotaRetryAt(message, undefined, now), undefined);
  }
});

test("native chat adapters wait for quota reset before retrying the same request", {
  timeout: 20000,
}, async (t) => {
  for (const source of [
    known[1],
    known[4],
    { ...known[0], id: `api/${known[0].id}` },
    { ...known[3], id: `antigravity/${known[3].id}` },
  ]) {
    await t.test(source.api, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2030-01-01T00:00:00Z") });
      const waiting = Promise.withResolvers<void>();
      const updates: (number | undefined)[] = [];
      const bodies: string[] = [];
      const baseUrl = await server(t, (req, res) => {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          bodies.push(body);
          if (bodies.length === 1) {
            res
              .writeHead(429, { "content-type": "application/json", "retry-after": "3180" })
              .end(JSON.stringify({ error: { code: "model_cooldown", reset_seconds: 3180 } }));
          } else respond(res, source.api, source.id);
        });
      });
      const config = parseConfig({ baseUrl });
      const provider = createCliproxyProvider(config, known, (_id, seconds) => {
        updates.push(seconds);
        if (seconds !== undefined) waiting.resolve();
      });
      const model = mapCatalog({ data: [{ id: source.id }] }, config, known).models[0];
      assert.ok(model);
      const stream = provider.streamSimple(
        model,
        normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
        {
          apiKey: key,
          maxRetries: 0,
          timeoutMs: 500,
          maxTokens: 32,
          env: { CLIPROXYAPI_MANAGEMENT_KEY: "fixture-management-key" },
        },
      );
      const events: string[] = [];
      const completed = (async () => {
        for await (const event of stream) events.push(event.type);
        return stream.result();
      })();
      await waiting.promise;
      assert.equal(updates[0], 3181);
      assert.equal(events.length, 0);
      assert.equal(bodies.length, 1);
      t.mock.timers.tick(3180999);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(bodies.length, 1);
      t.mock.timers.tick(1);
      const result = await completed;
      assert.equal(result.stopReason, "stop", result.errorMessage);
      assert.equal(result.model, source.id);
      assert.equal(bodies.length, 2);
      assert.equal(bodies[0], bodies[1]);
      assert.equal(events.filter((event) => event === "start").length, 1);
      assert.equal(events.filter((event) => event === "done").length, 1);
      assert.ok(!events.includes("error"));
      assert.equal(updates.at(-1), undefined);
    });
  }
});

const gatewayError = {
  error: {
    code: "internal_server_error",
    message: "auth_unavailable: no auth available (last upstream error: <!DOCTYPE html>\n<html>private...)",
  },
};

test("service cooldowns wait outside SDK retries and only publish the recovered stream", {
  timeout: 10000,
}, async (t) => {
  for (const [index, status] of [
    [1, 503],
    [4, 503],
    [0, 503],
    [3, 503],
    [0, 529],
    [3, 529],
    [1, 425],
  ]) {
    await t.test(`${known[index].api} HTTP ${status}`, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2030-01-01T00:00:00Z") });
      const waiting = Promise.withResolvers<void>();
      const updates: (number | undefined)[] = [];
      let requests = 0;
      const baseUrl = await server(t, (req, res) => {
        req.resume();
        if (++requests === 1) {
          res
            .writeHead(status, {
              "content-type": "application/json",
              date: "Thu, 01 Jan 2026 00:00:00 GMT",
              "retry-after": "Thu, 01 Jan 2026 00:01:10 GMT",
            })
            .end(JSON.stringify(gatewayError));
        } else respond(res, known[index].api, known[index].id);
      });
      const config = parseConfig({ baseUrl, quota: status === 425 ? { cooldownStatusCode: status } : {} });
      const provider = createCliproxyProvider(config, known, (_id, seconds, service) => {
        updates.push(seconds);
        if (seconds !== undefined) {
          assert.equal(service?.status, status);
          waiting.resolve();
        }
      });
      const stream = provider.streamSimple(
        mapCatalog(catalog, config, known).models[index],
        normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
        { apiKey: key, maxRetries: 2, timeoutMs: 500, maxRetryDelayMs: 1000 },
      );
      await waiting.promise;
      assert.deepEqual(updates, [71]);
      t.mock.timers.tick(70999);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(requests, 1);
      t.mock.timers.tick(1);
      const events = [];
      for await (const event of stream) events.push(event.type);
      assert.equal((await stream.result()).stopReason, "stop");
      assert.ok(!events.includes("error"));
      assert.equal(requests, 2);
      assert.equal(updates.at(-1), undefined);
    });
  }
});

test("Retry-After: 0 leaves immediate retries to the adapter", { timeout: 5000 }, async (t) => {
  let requests = 0;
  const baseUrl = await server(t, (req, res) => {
    req.resume();
    if (++requests === 1) res.writeHead(503, { "retry-after": "0" }).end();
    else respond(res, "openai-responses");
  });
  const config = parseConfig({ baseUrl });
  const provider = createCliproxyProvider(config, known, () => assert.fail("Unexpected cooldown"));
  const result = await provider
    .streamSimple(
      mapCatalog(catalog, config, known).models[1],
      normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
      { apiKey: key, maxRetries: 1 },
    )
    .result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(requests, 2);
});

test("a headerless gateway cooldown retries once and hides HTML on persistent failure", {
  timeout: 10000,
}, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2030-01-01T00:00:00Z") });
  const waiting = Promise.withResolvers<number>();
  let requests = 0;
  const config = parseConfig({});
  const provider = createCliproxyProvider(config, known, (_id, seconds) => {
    if (seconds !== undefined) waiting.resolve(seconds);
  });
  const result = provider
    .stream(
      mapCatalog(catalog, config, known).models[1],
      normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
      {
        apiKey: key,
        maxRetries: 0,
        fetch: async () => {
          requests++;
          return Response.json(gatewayError, { status: 503 });
        },
      },
    )
    .result();
  assert.equal(await waiting.promise, 61);
  t.mock.timers.tick(61000);
  const failure = await result;
  assert.equal(requests, 2);
  assert.equal(failure.stopReason, "error");
  assert.match(failure.errorMessage ?? "", /503.*No account.*gpt-fixture/);
  assert.doesNotMatch(failure.errorMessage ?? "", /html|private/i);
});

test("quota waiting is cancellable and ordinary failures keep native error behavior", {
  timeout: 10000,
}, async (t) => {
  for (const fixture of [
    {
      status: 429,
      headers: { "retry-after": "3180" },
      body: { error: { type: "rate_limit_error" } },
      waits: true,
    },
    {
      status: 403,
      headers: {},
      body: { error: { code: "model_cooldown", reset_seconds: 3180 } },
      waits: true,
    },
    {
      status: 403,
      headers: { "retry-after": "3180" },
      body: { error: { type: "permission_error" } },
      waits: false,
    },
    { status: 429, headers: {}, body: { error: { type: "rate_limit_error" } }, waits: false },
    { status: 503, headers: {}, body: { error: { message: "server_busy" } }, waits: false },
    { status: 425, headers: { "retry-after": "3180" }, body: gatewayError, waits: false },
    { status: 529, headers: {}, body: { error: { type: "overloaded_error" } }, waits: false },
    {
      status: 529,
      headers: { "retry-after": "30", "x-should-retry": "false" },
      body: gatewayError,
      waits: false,
    },
    { status: 503, headers: { "retry-after": "invalid" }, body: gatewayError, waits: false },
    { status: 503, headers: { "retry-after": "604801" }, body: gatewayError, waits: false },
    {
      status: 503,
      headers: { "retry-after": "30", "x-should-retry": "false" },
      body: gatewayError,
      waits: false,
    },
    {
      status: 500,
      headers: { "retry-after": "3180" },
      body: { error: { code: "model_cooldown", reset_seconds: 3180 } },
      waits: false,
    },
  ]) {
    const controller = new AbortController();
    let requests = 0;
    const updates: (number | undefined)[] = [];
    const baseUrl = await server(t, (req, res) => {
      req.resume();
      requests++;
      res
        .writeHead(fixture.status, { "content-type": "application/json", ...fixture.headers })
        .end(JSON.stringify(fixture.body));
    });
    const config = parseConfig({ baseUrl });
    const provider = createCliproxyProvider(config, known, (_id, seconds) => {
      updates.push(seconds);
      if (seconds !== undefined) controller.abort();
    });
    const model = mapCatalog(catalog, config, known).models[1];
    const result = await provider
      .stream(
        model,
        normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
        { apiKey: key, maxRetries: 0, signal: controller.signal },
      )
      .result();
    assert.equal(result.stopReason, fixture.waits ? "aborted" : "error", result.errorMessage);
    assert.equal(requests, 1);
    if (fixture.waits) {
      assert.equal(updates[0], 3181);
      assert.equal(updates.at(-1), undefined);
    } else assert.deepEqual(updates, []);
  }
});

test("quota handling does not replay a stream after it starts", async (t) => {
  let requests = 0;
  const baseUrl = await server(t, (req, res) => {
    req.resume();
    requests++;
    respond(res, "google-generative-ai");
  });
  const config = parseConfig({ baseUrl });
  const provider = createCliproxyProvider(config, known, () => assert.fail("Started streams must not wait"));
  const model = mapCatalog(catalog, config, known).models[3];
  const stream = provider.streamSimple(
    model,
    normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
    {
      apiKey: key,
      maxRetries: 0,
      onProviderStreamEvent() {
        throw new Error('429 {"error":{"code":"model_cooldown","reset_seconds":3180}}');
      },
    },
  );
  const events: string[] = [];
  for await (const event of stream) events.push(event.type);
  assert.deepEqual(events, ["start", "error"]);
  assert.equal((await stream.result()).stopReason, "error");
  assert.equal(requests, 1);
});

function mockClaudeManagement(t: TestContext, baseUrl: string, usage: (account: string) => unknown) {
  const original = globalThis.fetch;
  const urls: string[] = [];
  const seen = {
    urls,
    calls: 0,
    status: 200,
    modelIds: [known[0].id],
    accounts: [
      {
        provider: "claude",
        auth_index: "fixture-account",
        name: "fixture.json",
        disabled: false,
        unavailable: true,
      },
    ],
  };
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!url.pathname.includes("/management/")) return original(input, init);
    seen.urls.push(url.href);
    assert.ok(url.href.startsWith(`${baseUrl}/v8/management/`));
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-management-key");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    if (url.href === `${baseUrl}/v8/management/credentials`) {
      assert.equal(init?.method, "GET");
      return Response.json({ files: seen.accounts });
    }
    if (url.pathname.endsWith("/credentials/models")) {
      assert.equal(init?.method, "GET");
      assert.ok(seen.accounts.some((account) => account.name === url.searchParams.get("name")));
      return Response.json({ models: seen.modelIds.map((id) => ({ id })) });
    }
    assert.equal(url.href, `${baseUrl}/v8/management/requests/api-call`);
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.method, "GET");
    assert.equal(body.url, "https://api.anthropic.com/api/oauth/usage");
    assert.equal(body.header.Authorization, "Bearer $TOKEN$");
    assert.equal(body.header["User-Agent"], "claude-cli/2.1.354 (external, cli)");
    seen.calls++;
    return Response.json({
      status_code: seen.status,
      header: { Date: [new Date(Date.now()).toUTCString()] },
      body: JSON.stringify(usage(body.auth_index)),
    });
  });
  return seen;
}

function claudeUsage(fiveReset: number, fiveUsed = 100, weekUsed = 25) {
  return {
    five_hour: { utilization: fiveUsed, resets_at: new Date(fiveReset).toISOString() },
    seven_day: { utilization: weekUsed, resets_at: new Date(fiveReset + 86400000).toISOString() },
  };
}

function claudeCooldown(res: ServerResponse) {
  res.writeHead(429, { "content-type": "application/json" }).end(
    JSON.stringify({
      type: "error",
      error: {
        type: "rate_limit_error",
        // CLIProxyAPI 8.0.58 and newer append the reset delay.
        message:
          "All credentials for model claude-fixture are cooling down via provider claude (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (reset after 15m0s)",
      },
    }),
  );
}

test("live Claude quota uses v8 routes and encodes account names under a path prefix", async (t) => {
  const config = parseConfig({ baseUrl: "https://proxy.example/gateway" });
  const seen = mockClaudeManagement(t, config.baseUrl, () => claudeUsage(Date.now() + 900000, 20));
  seen.accounts[0].name = "fixture +#.json";
  assert.deepEqual(await fetchClaudeQuota(config, "fixture-management-key", known[0].id), { state: "ready" });
  assert.deepEqual(seen.urls, [
    "https://proxy.example/gateway/v8/management/credentials",
    "https://proxy.example/gateway/v8/management/credentials/models?name=fixture%20%2B%23.json",
    "https://proxy.example/gateway/v8/management/requests/api-call",
  ]);
  assert.equal(seen.calls, 1);
});

test("live Claude windows distinguish five-hour, weekly, and model-scoped exhaustion", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const usage = claudeUsage(now + 900000);
  const blocked = claudeQuotaState(usage, "claude-opus-fixture", now);
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.retryAt, now + 901000);
  assert.equal(blocked.weeklyResetAt, undefined);
  assert.equal(claudeQuotaState(claudeUsage(now + 900000, 50), "claude-opus-fixture", now).state, "ready");
  const weekly = claudeQuotaState(claudeUsage(now + 900000, 50, 100), "claude-opus-fixture", now);
  assert.equal(weekly.weeklyResetAt, now + 900000 + 86400000);
  const scoped = {
    ...usage,
    seven_day_sonnet: { utilization: 100, resets_at: new Date(now + 2 * 86400000).toISOString() },
  };
  assert.equal(claudeQuotaState(scoped, "claude-opus-fixture", now).weeklyResetAt, undefined);
  assert.equal(claudeQuotaState(scoped, "claude-sonnet-fixture", now).weeklyResetAt, now + 2 * 86400000);
  assert.equal(claudeQuotaState(usage, "claude-opus-fixture", now + 30000, now).retryAt, now + 931000);
  // Fable has its own weekly window. An active scoped limit, which Claude reports as "Fable", replaces it.
  const reset = new Date(now + 2 * 86400000).toISOString();
  const fable = { ...claudeUsage(now + 900000, 50), iguana_necktie: { utilization: 100, resets_at: reset } };
  const limit = (percent: number, is_active = true) => ({
    kind: "weekly_scoped",
    is_active,
    percent,
    resets_at: reset,
    scope: { model: { display_name: "Fable" }, surface: null },
  });
  assert.equal(claudeQuotaState(fable, "claude-opus-fixture", now).state, "ready");
  assert.equal(claudeQuotaState(fable, "claude-fable-fixture", now).weeklyResetAt, now + 2 * 86400000);
  for (const [limits, state] of [
    [[limit(10)], "ready"],
    [[limit(10, false)], "blocked"],
    [[{ ...limit(10), scope: { model: { display_name: "Opus" } } }], "blocked"],
  ] as const)
    assert.equal(claudeQuotaState({ ...fable, limits }, "claude-fable-fixture", now).state, state);
  for (const payload of [
    {},
    { five_hour: null },
    { ...usage, five_hour: {} },
    { ...usage, five_hour: { utilization: "100" } },
    claudeUsage(now - 1),
    claudeUsage(now + 8 * 86400000),
  ]) {
    assert.throws(() => claudeQuotaState(payload, "claude-opus-fixture", now));
  }
});

test("Claude waits on the first rejection and refreshes live reset changes without chat retries", {
  timeout: 10000,
}, async (t) => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  let requests = 0;
  const baseUrl = await server(t, (req, res) => {
    req.resume();
    requests++;
    if (requests === 1) claudeCooldown(res);
    else respond(res, "anthropic-messages");
  });
  const seen = mockClaudeManagement(t, baseUrl, () =>
    claudeUsage(now + (seen.calls === 1 ? 900000 : 90000), seen.calls < 3 ? 99 : 0),
  );
  const first = Promise.withResolvers<void>();
  const refreshed = Promise.withResolvers<void>();
  const updates: (number | undefined)[] = [];
  const config = parseConfig({ baseUrl });
  const provider = createCliproxyProvider(config, known, (_id, seconds) => {
    updates.push(seconds);
    if (seconds !== undefined && seen.calls === 1) first.resolve();
    if (seconds !== undefined && seen.calls === 2) refreshed.resolve();
  });
  const stream = provider.streamSimple(
    mapCatalog(catalog, config, known).models[0],
    normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
    {
      apiKey: key,
      maxRetries: 3,
      timeoutMs: 500,
      maxTokens: 32,
      env: { CLIPROXYAPI_MANAGEMENT_KEY: "fixture-management-key" },
    },
  );
  const events: string[] = [];
  const completed = (async () => {
    for await (const event of stream) events.push(event.type);
    return stream.result();
  })();
  await first.promise;
  assert.equal(requests, 1);
  assert.equal(updates[0], 901);
  t.mock.timers.tick(60000);
  await refreshed.promise;
  assert.equal(requests, 1);
  assert.equal(updates.at(-1), 31);
  assert.equal(events.length, 0);
  t.mock.timers.tick(30999);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  t.mock.timers.tick(1);
  const result = await completed;
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(requests, 2);
  assert.equal(seen.calls, 3);
  assert.equal(events.filter((type) => type === "start").length, 1);
  assert.ok(!events.includes("error"));
  assert.equal(updates.at(-1), undefined);
});

for (const status of [503, 529]) {
  test(`Claude respects HTTP ${status} Retry-After even when quota recovers sooner`, {
    timeout: 5000,
  }, async (t) => {
    const now = Date.parse("2030-01-01T00:00:00Z");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
    let requests = 0;
    const baseUrl = await server(t, (req, res) => {
      req.resume();
      if (++requests > 1) return respond(res, "anthropic-messages");
      res.writeHead(status, { "content-type": "application/json", "retry-after": "120" }).end(
        JSON.stringify({
          type: "error",
          error: { type: "overloaded_error", message: "Rate limit reached. (retry after 2m0s)" },
        }),
      );
    });
    const seen = mockClaudeManagement(t, baseUrl, () => claudeUsage(now + 10000, seen.calls === 1 ? 100 : 0));
    const quota = Promise.withResolvers<number>();
    const cooldown = Promise.withResolvers<number>();
    const config = parseConfig({ baseUrl });
    const provider = createCliproxyProvider(config, known, (_id, seconds, service) => {
      if (seconds !== undefined) (service ? cooldown : quota).resolve(seconds);
    });
    const result = provider
      .streamSimple(
        mapCatalog(catalog, config, known).models[0],
        normalizeContext({ messages: [{ role: "user", content: "fixture", timestamp: 0 }] }),
        { apiKey: key, maxRetries: 0, env: { CLIPROXYAPI_MANAGEMENT_KEY: "fixture-management-key" } },
      )
      .result();
    if (status === 529) {
      assert.equal(await quota.promise, 11);
      t.mock.timers.tick(11000);
    }
    const remaining = await cooldown.promise;
    assert.equal(remaining, status === 529 ? 110 : 121);
    assert.equal(seen.calls, status === 529 ? 2 : 0);
    assert.equal(requests, 1);
    t.mock.timers.tick(remaining * 1000);
    assert.equal((await result).stopReason, "stop");
    assert.equal(requests, 2);
  });
}

test("Claude keeps configured SDK retries for non-quota failures", async (t) => {
  let requests = 0;
  const baseUrl = await server(t, (req, res) => {
    req.resume();
    requests++;
    assert.equal(new URL(req.url ?? "", "http://localhost").pathname, "/v1/messages");
    if (requests === 1)
      res
        .writeHead(503, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { type: "overloaded_error", message: "Temporarily unavailable" } }));
    else respond(res, "anthropic-messages");
  });
  const config = parseConfig({ baseUrl });
  const provider = createCliproxyProvider(config, known);
  const result = await provider
    .streamSimple(
      mapCatalog(catalog, config, known).models[0],
      normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
      {
        apiKey: key,
        maxRetries: 1,
        signal: AbortSignal.timeout(5000),
        env: { CLIPROXYAPI_MANAGEMENT_KEY: "" },
      },
    )
    .result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(requests, 2);
});

test("successive live cooldowns use new reset times and cancellation stops the second wait", {
  timeout: 15000,
}, async (t) => {
  for (const cancel of [false, true])
    await t.test(String(cancel), async (t) => {
      const now = Date.parse("2030-01-01T00:00:00Z");
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
      let requests = 0;
      const controller = new AbortController();
      const baseUrl = await server(t, (req, res) => {
        req.resume();
        requests++;
        if (requests < 3) claudeCooldown(res);
        else respond(res, "anthropic-messages");
      });
      const seen = mockClaudeManagement(t, baseUrl, () =>
        claudeUsage(now + (requests === 1 ? 10000 : 41000), seen.calls % 2 ? 100 : 0),
      );
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      const config = parseConfig({ baseUrl });
      const updates: (number | undefined)[] = [];
      const provider = createCliproxyProvider(config, known, (_id, seconds) => {
        updates.push(seconds);
        if (seconds !== undefined && requests === 1) first.resolve();
        if (seconds !== undefined && requests === 2) second.resolve();
      });
      const stream = provider.streamSimple(
        mapCatalog(catalog, config, known).models[0],
        normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
        {
          apiKey: key,
          signal: controller.signal,
          env: { CLIPROXYAPI_MANAGEMENT_KEY: "fixture-management-key" },
        },
      );
      const events: string[] = [];
      const completed = (async () => {
        for await (const event of stream) events.push(event.type);
        return stream.result();
      })();
      await first.promise;
      assert.equal(requests, 1);
      t.mock.timers.tick(10999);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(requests, 1);
      t.mock.timers.tick(1);
      await second.promise;
      assert.equal(requests, 2);
      assert.equal(updates.at(-1), 31);
      assert.equal(events.length, 0);
      if (cancel) controller.abort();
      else {
        t.mock.timers.tick(30999);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(requests, 2);
        t.mock.timers.tick(1);
      }
      const result = await completed;
      assert.equal(result.stopReason, cancel ? "aborted" : "stop", result.errorMessage);
      assert.equal(requests, cancel ? 2 : 3);
      assert.equal(events.filter((type) => type === "error").length, cancel ? 1 : 0);
      assert.equal(updates.at(-1), undefined);
    });
});

test("weekly policy and transient fallback keep distinct retry behavior", {
  timeout: 20000,
}, async (t) => {
  for (const mode of [
    "weekly",
    "weekly-wait",
    "missing-key",
    "missing-key-header",
    "rejected",
    "stale",
    "ready",
    "ready-header",
  ] as const)
    await t.test(mode, async (t) => {
      const now = Date.parse("2030-01-01T00:00:00Z");
      t.mock.timers.enable({ apis: ["Date"], now });
      const headerWait = mode.endsWith("-header");
      const retryable = mode === "missing-key" || mode === "ready";
      let requests = 0;
      const controller = new AbortController();
      const baseUrl = await server(t, (req, res) => {
        req.resume();
        requests++;
        if (headerWait) res.setHeader("retry-after", "900");
        claudeCooldown(res);
      });
      const seen = mockClaudeManagement(t, baseUrl, () =>
        claudeUsage(
          now + (mode === "stale" ? -1 : 900000),
          mode.startsWith("ready") ? 0 : 100,
          mode.startsWith("weekly") ? 100 : 25,
        ),
      );
      if (mode === "rejected") seen.status = 403;
      const config = parseConfig({ baseUrl, quota: { waitForWeeklyReset: mode === "weekly-wait" } });
      const provider = createCliproxyProvider(config, known, (_id, seconds) => {
        if (seconds !== undefined) {
          assert.ok(mode === "weekly-wait" || headerWait);
          controller.abort();
        }
      });
      const result = await provider
        .streamSimple(
          mapCatalog(catalog, config, known).models[0],
          normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
          {
            apiKey: key,
            maxRetries: 3,
            signal: controller.signal,
            env: {
              CLIPROXYAPI_MANAGEMENT_KEY: mode.startsWith("missing-key") ? "" : "fixture-management-key",
            },
          },
        )
        .result();
      assert.equal(requests, mode === "missing-key" ? 4 : 1);
      assert.equal(result.stopReason, mode === "weekly-wait" || headerWait ? "aborted" : "error");
      assert.equal(isRetryableAssistantError(result), retryable);
      assert.ok(!result.errorMessage?.includes("fixture-management-key"));
      if (mode === "weekly") {
        assert.match(result.errorMessage ?? "", /Seven-day quota.*2030-01-02T00:15:00.000Z/);
        assert.match(result.errorMessage ?? "", /quota.waitForWeeklyReset/);
      }
      if (mode.startsWith("missing-key")) assert.equal(seen.calls, 0);
    });
});

test("weekly exhaustion discovered during a wait stops before another chat request", {
  timeout: 10000,
}, async (t) => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  let requests = 0;
  const waiting = Promise.withResolvers<void>();
  const baseUrl = await server(t, (req, res) => {
    req.resume();
    requests++;
    claudeCooldown(res);
  });
  const seen = mockClaudeManagement(t, baseUrl, () =>
    claudeUsage(now + 900000, 100, seen.calls === 1 ? 25 : 100),
  );
  const config = parseConfig({ baseUrl });
  const provider = createCliproxyProvider(config, known, (_id, seconds) => {
    if (seconds !== undefined) waiting.resolve();
  });
  const stream = provider.streamSimple(
    mapCatalog(catalog, config, known).models[0],
    normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
    { apiKey: key, env: { CLIPROXYAPI_MANAGEMENT_KEY: "fixture-management-key" } },
  );
  await waiting.promise;
  t.mock.timers.tick(60000);
  const result = await stream.result();
  assert.equal(requests, 1);
  assert.equal(seen.calls, 2);
  assert.match(result.errorMessage ?? "", /Seven-day quota is exhausted/);
  assert.equal(isRetryableAssistantError(result), false);
});

test("management quota failures reject redirects and oversized bodies without exposing upstream content", async (t) => {
  for (const fixture of [
    () => new Response("fixture-private-content", { status: 401 }),
    () => new Response("fixture-private-content", { status: 404 }),
    () => new Response("fixture-private-content", { status: 503 }),
    () =>
      new Response("fixture-private-content", {
        status: 302,
        headers: { location: "https://must-not-contact.example" },
      }),
    () => new Response("fixture-private-content"),
    () => new Response("x".repeat(2 * 1024 * 1024 + 1)),
  ]) {
    const urls: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      urls.push(String(input));
      assert.equal(init?.redirect, "error");
      return fixture();
    });
    await assert.rejects(
      fetchClaudeQuota(
        parseConfig({ baseUrl: "https://proxy.example" }),
        "fixture-management-key",
        known[0].id,
      ),
      (error: unknown) =>
        error instanceof Error &&
        !error.message.includes("fixture-private-content") &&
        !error.message.includes("fixture-management-key"),
    );
    assert.deepEqual(urls, ["https://proxy.example/v8/management/credentials"]);
    t.mock.restoreAll();
  }
});

test("account pools use the earliest eligible reset and do not confuse weekly-blocked accounts with available ones", async (t) => {
  // A whole-second clock matches the HTTP Date header, which drops milliseconds.
  const now = Date.parse("2030-01-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const config = parseConfig({ baseUrl: "https://proxy.example/gateway" });
  const seen = mockClaudeManagement(t, config.baseUrl, (account) =>
    claudeUsage(now + (account === "weekly" ? 10000 : 20000), 100, account === "weekly" ? 100 : 10),
  );
  seen.accounts = [
    { provider: "claude", auth_index: "weekly", name: "weekly.json", disabled: false, unavailable: true },
    {
      provider: "claude",
      auth_index: "five-hour",
      name: "five-hour.json",
      disabled: false,
      unavailable: true,
    },
  ];
  const quota = await fetchClaudeQuota(config, "fixture-management-key", known[0].id);
  assert.equal(quota.state, "blocked");
  assert.equal(quota.weeklyResetAt, undefined);
  assert.equal(seen.calls, 2);
  assert.equal(quota.retryAt, now + 21000);
});

test("one malformed account does not hide usable quota in the rest of the pool", async (t) => {
  const config = parseConfig({ baseUrl: "https://proxy.example" });
  const seen = mockClaudeManagement(t, config.baseUrl, (account) =>
    account === "broken" ? {} : claudeUsage(Date.now() + 900000, 20),
  );
  seen.accounts.push({
    provider: "claude",
    auth_index: "broken",
    name: "broken.json",
    disabled: false,
    unavailable: true,
  });
  const quota = await fetchClaudeQuota(config, "fixture-management-key", known[0].id);
  assert.equal(quota.state, "ready");
  assert.equal(seen.calls, 2);
});

test("API-key and Copilot routes return errors without Claude OAuth lookup or route fallback", async (t) => {
  for (const [prefix, status] of [
    ["api", 400],
    ["api", 429],
    ["copilot", 429],
    ["oauth/copilot", 429],
  ] as const) {
    await t.test(`${prefix} ${status}`, async (t) => {
      const id = `${prefix}/${known[0].id}`;
      const requests: string[] = [];
      const baseUrl = await server(t, (req, res) => {
        requests.push(new URL(req.url ?? "", "http://localhost").pathname);
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          assert.equal(new URL(req.url ?? "", "http://localhost").pathname, "/v1/messages");
          assert.equal(JSON.parse(body).model, id);
          res.writeHead(status, { "content-type": "application/json" }).end(
            JSON.stringify({
              error: {
                type: status === 429 ? "rate_limit_error" : "invalid_request_error",
                message: "Fixture API limit",
              },
            }),
          );
        });
      });
      const config = parseConfig({ baseUrl });
      const provider = createCliproxyProvider(config, known, () => assert.fail("Must not wait on OAuth"));
      const owner = prefix === "api" ? "claude" : "copilot";
      const model = mapCatalog({ data: [{ id, owned_by: owner }] }, config, known).models[0];
      assert.ok(model);
      const result = await provider
        .streamSimple(
          model,
          normalizeContext({ messages: [{ role: "user", content: "fixture", timestamp: 0 }] }),
          {
            apiKey: key,
            maxRetries: 0,
            signal: AbortSignal.timeout(5000),
            env: { CLIPROXYAPI_MANAGEMENT_KEY: "fixture-management-key" },
          },
        )
        .result();
      assert.equal(result.stopReason, "error");
      assert.match(result.errorMessage ?? "", /Fixture API limit/);
      assert.deepEqual(requests, ["/v1/messages"]);
    });
  }
});

for (const status of [429, 529]) {
  test(`OAuth routes retain live quota handling for the prefixed model on HTTP ${status}`, async (t) => {
    const id = `oauth/${known[0].id}`;
    let requests = 0;
    const baseUrl = await server(t, (req, res) => {
      req.resume();
      requests++;
      if (status === 429) claudeCooldown(res);
      else
        res.writeHead(status, { "content-type": "application/json", "retry-after": "120" }).end(
          JSON.stringify({
            type: "error",
            error: { type: "overloaded_error", message: "Rate limit reached. (retry after 2m0s)" },
          }),
        );
    });
    const seen = mockClaudeManagement(t, baseUrl, () => claudeUsage(Date.now() + 900000, 0, 100));
    seen.modelIds = [id];
    const config = parseConfig({ baseUrl });
    const provider = createCliproxyProvider(config, known);
    const model = mapCatalog({ data: [{ id }] }, config, known).models[0];
    assert.ok(model);
    const result = await provider
      .streamSimple(
        model,
        normalizeContext({ messages: [{ role: "user", content: "fixture", timestamp: 0 }] }),
        {
          apiKey: key,
          maxRetries: 0,
          signal: AbortSignal.timeout(5000),
          env: { CLIPROXYAPI_MANAGEMENT_KEY: "fixture-management-key" },
        },
      )
      .result();
    assert.match(result.errorMessage ?? "", /Seven-day quota is exhausted/);
    assert.equal(seen.calls, 1);
    assert.equal(requests, 1);
  });
}

test("OAuth alias quota lookup uses canonical metadata and prefers the full alias", async (t) => {
  const id = "oauth/team-chat";
  const baseUrl = "https://proxy.example";
  const seen = mockClaudeManagement(t, baseUrl, () => ({
    ...claudeUsage(Date.now() + 900000, 0),
    seven_day_opus: { utilization: 100, resets_at: new Date(Date.now() + 86400000).toISOString() },
  }));
  seen.modelIds = [id];
  const config = parseConfig({
    baseUrl,
    aliases: { "team-chat": "anthropic/claude-opus-fixture" },
    quota: { waitForWeeklyReset: true },
  });
  assert.equal((await fetchClaudeQuota(config, "fixture-management-key", id)).state, "blocked");
  config.aliases[id] = "anthropic/claude-sonnet-fixture";
  assert.equal((await fetchClaudeQuota(config, "fixture-management-key", id)).state, "ready");
  // An ID that matches a built-in object property name has no alias.
  seen.modelIds = ["constructor"];
  assert.equal((await fetchClaudeQuota(config, "fixture-management-key", "constructor")).state, "ready");
});

test("live quota lookups slow to every ten minutes while the reset is far away", {
  timeout: 10000,
}, async (t) => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  // Only the clock is mocked. The wait sleeps on real timers, one second at a time.
  t.mock.timers.enable({ apis: ["Date"], now });
  const config = parseConfig({ baseUrl: "https://proxy.example" });
  const waiting = Promise.withResolvers<void>();
  const refreshed = Promise.withResolvers<void>();
  const seen = mockClaudeManagement(t, config.baseUrl, () => {
    if (seen.calls === 2) refreshed.resolve();
    return claudeUsage(now + 5 * 3600000);
  });
  const controller = new AbortController();
  // The wait ends with the test, also when an assertion fails first.
  t.after(() => controller.abort());
  const stopped = assert.rejects(
    waitForClaudeQuota(
      config,
      "fixture-management-key",
      known[0].id,
      now + 7 * 86400000,
      controller.signal,
      (_id, seconds) => {
        if (seconds !== undefined) waiting.resolve();
      },
    ),
  );
  await waiting.promise;
  // Just under ten minutes later the wait wakes from its sleep and must not look up again.
  t.mock.timers.tick(599999);
  await sleep(1200);
  assert.equal(seen.calls, 1);
  t.mock.timers.tick(1);
  await refreshed.promise;
  controller.abort();
  await stopped;
});

test("quota and service waits show distinct countdowns and clear on cancellation", {
  timeout: 10000,
}, async (t) => {
  let code = 429;
  const baseUrl = await server(t, (req, res) => {
    req.resume();
    res
      .writeHead(code, { "retry-after": "3180", "content-type": "application/json" })
      .end(code === 503 ? JSON.stringify(gatewayError) : "");
  });
  const directory = await mkdtemp(join(tmpdir(), "pi-cliproxyapi-quota-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [name, value] of Object.entries({
    PI_CODING_AGENT_DIR: directory,
    CLIPROXYAPI_BASE_URL: baseUrl,
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const loader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    extensionFactories: [extension],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  let waiting = Promise.withResolvers<void>();
  const status: unknown[][] = [];
  const notices: string[] = [];
  const ctx = {
    mode: "rpc",
    ui: {
      setStatus(...update: unknown[]) {
        status.push(update);
        waiting.resolve();
      },
      notify: (text: string) => notices.push(text),
    },
  };
  for (const handler of loaded.extensions[0].handlers.get("session_start") ?? [])
    await handler({ type: "session_start" }, ctx);
  // A frozen clock keeps the countdown at the full delay.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2030-01-01T00:00:00Z") });
  for (code of [429, 503, 529]) {
    waiting = Promise.withResolvers<void>();
    const controller = new AbortController();
    t.after(() => controller.abort());
    const result = loaded.runtime.pendingNativeProviderRegistrations[0].provider
      .streamSimple(
        mapCatalog(catalog, parseConfig({ baseUrl }), known).models[1],
        normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
        { apiKey: key, maxRetries: 0, signal: controller.signal },
      )
      .result();
    await waiting.promise;
    const label = code === 429 ? "quota" : `HTTP ${code}`;
    assert.deepEqual(status.at(-1), ["cliproxyapi-quota", `CLIProxyAPI ${label}: retry in 0h 53m 1s`]);
    assert.equal(notices.length, 1);
    const notice = notices.pop() ?? "";
    if (code === 429) assert.match(notice, /^CLIProxyAPI quota limit\./);
    else if (code === 503) assert.match(notice, /503.*No account.*gpt-fixture/);
    else assert.match(notice, /HTTP 529/);
    assert.match(notice, /Retrying at .+\. Cancel the current request to stop/);
    assert.doesNotMatch(notice, /html|private/i);
    controller.abort();
    assert.equal((await result).stopReason, "aborted");
    assert.deepEqual(status.at(-1), ["cliproxyapi-quota", undefined]);
  }
});

test("repeated header cooldowns cannot extend the original weekly waiting deadline", {
  timeout: 10000,
}, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2030-01-01T00:00:00Z") });
  let requests = 0;
  const waiting = Promise.withResolvers<void>();
  const baseUrl = await server(t, (req, res) => {
    req.resume();
    requests++;
    res.writeHead(429, { "retry-after": "3180" }).end();
  });
  const config = parseConfig({ baseUrl });
  const provider = createCliproxyProvider(config, known, (_id, seconds) => {
    if (seconds !== undefined) waiting.resolve();
  });
  const stream = provider.streamSimple(
    mapCatalog(catalog, config, known).models[1],
    normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
    { apiKey: key, maxRetries: 0 },
  );
  await waiting.promise;
  t.mock.timers.tick(7 * 86400000);
  const result = await stream.result();
  assert.equal(requests, 2);
  assert.match(result.errorMessage ?? "", /waiting deadline/);
  assert.equal(isRetryableAssistantError(result), false);
});

test("late wake-ups cannot retry chat after the quota deadline even when live quota becomes ready", {
  timeout: 15000,
}, async (t) => {
  for (const live of [false, true])
    await t.test(String(live), async (t) => {
      const now = Date.parse("2030-01-01T00:00:00Z");
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
      let requests = 0;
      const waiting = Promise.withResolvers<void>();
      const baseUrl = await server(t, (req, res) => {
        req.resume();
        requests++;
        if (live) claudeCooldown(res);
        else res.writeHead(429, { "retry-after": "900" }).end();
      });
      const seen = mockClaudeManagement(t, baseUrl, () =>
        claudeUsage(now + 900000, seen.calls === 1 ? 100 : 0),
      );
      const config = parseConfig({ baseUrl });
      const provider = createCliproxyProvider(config, known, (_id, seconds) => {
        if (seconds !== undefined) waiting.resolve();
      });
      const stream = provider.streamSimple(
        mapCatalog(catalog, config, known).models[live ? 0 : 1],
        normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
        { apiKey: key, maxRetries: 0, env: { CLIPROXYAPI_MANAGEMENT_KEY: "fixture-management-key" } },
      );
      await waiting.promise;
      t.mock.timers.tick(7 * 86400000 + 2000);
      const result = await stream.result();
      assert.equal(requests, 1);
      assert.equal(result.stopReason, "error");
      assert.match(result.errorMessage ?? "", /waiting deadline/);
      assert.equal(isRetryableAssistantError(result), false);
    });
});

test("cache-warming replays skip quota waits, and other requests without continuation still wait", async (t) => {
  for (const [name, live, warming] of [
    ["header replay", false, true],
    ["live replay", true, true],
    ["request without continuation", false, false],
  ] as const)
    await t.test(name, async (t) => {
      let requests = 0;
      let waits = 0;
      const controller = new AbortController();
      const baseUrl = await server(t, (req, res) => {
        req.resume();
        requests++;
        if (live) claudeCooldown(res);
        else res.writeHead(429, { "retry-after": "900" }).end();
      });
      const seen = mockClaudeManagement(t, baseUrl, () => claudeUsage(Date.now() + 900000));
      const config = parseConfig({ baseUrl });
      const provider = createCliproxyProvider(config, known, (_id, seconds) => {
        if (seconds === undefined) return;
        waits++;
        controller.abort();
      });
      const result = await provider
        .streamSimple(
          mapCatalog(catalog, config, known).models[0],
          normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
          {
            apiKey: key,
            // Pi's cache warmer replays the last request with a one-token cap and no retries.
            maxTokens: warming ? 1 : 32,
            maxRetries: 0,
            disableContinuation: true,
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
            env: { CLIPROXYAPI_MANAGEMENT_KEY: live ? "fixture-management-key" : "" },
          },
        )
        .result();
      assert.equal(result.stopReason, warming ? "error" : "aborted", result.errorMessage);
      assert.equal(waits, warming ? 0 : 1);
      assert.equal(requests, 1);
      assert.deepEqual(seen.urls, []);
    });
});

test("native Anthropic requests retain Antigravity high IDs and separate thinking effort", async (t) => {
  const ids = ["claude-opus-5-5-high", "claude-sonnet-5-5-high"].flatMap((id) => [id, `antigravity/${id}`]);
  const seen: string[] = [];
  const baseUrl = await server(t, (req, res) => {
    assert.equal(new URL(req.url ?? "", "http://localhost").pathname, "/v1/messages");
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const payload = JSON.parse(body);
      seen.push(payload.model);
      assert.deepEqual(payload.output_config, { effort: "high" });
      respond(res, "anthropic-messages", payload.model);
    });
  });
  const config = parseConfig({ baseUrl });
  const sources = builtinCatalog();
  const provider = createCliproxyProvider(config, sources);
  for (const id of ids) {
    const model = mapCatalog({ data: [{ id }] }, config, sources).models[0];
    assert.ok(model);
    const result = await provider
      .streamSimple(
        model,
        normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
        {
          apiKey: key,
          headers: { Authorization: `Bearer ${key}` },
          reasoning: "high",
          maxTokens: 32,
          maxRetries: 0,
          signal: AbortSignal.timeout(5000),
        },
      )
      .result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.equal(result.model, id);
  }
  assert.deepEqual(seen, ids);
});

test("native Gemini requests retain Argon high IDs and send thinking levels instead of token budgets", async (t) => {
  const bare = "gemini-4-argon-high";
  const ids = [bare, ...["antigravity", "vertex", "api", "oauth"].map((prefix) => `${prefix}/${bare}`)];
  const paths: string[] = [];
  const baseUrl = await server(t, (req, res) => {
    paths.push(new URL(req.url ?? "", "http://localhost").pathname);
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const payload = JSON.parse(body);
      assert.equal(payload.generationConfig.thinkingConfig.thinkingLevel, "HIGH");
      assert.equal(payload.generationConfig.thinkingConfig.thinkingBudget, undefined);
      respond(res, "google-generative-ai");
    });
  });
  const config = parseConfig({ baseUrl });
  const sources = builtinCatalog();
  const provider = createCliproxyProvider(config, sources);
  for (const id of ids) {
    const model = mapCatalog({ data: [{ id }] }, config, sources).models[0];
    assert.ok(model);
    const result = await provider
      .streamSimple(
        model,
        normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
        {
          apiKey: key,
          headers: { Authorization: `Bearer ${key}` },
          reasoning: "high",
          maxRetries: 0,
          signal: AbortSignal.timeout(5000),
        },
      )
      .result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.equal(result.model, id);
  }
  assert.deepEqual(
    paths,
    ids.map((id) => `/v1beta/models/${id}:streamGenerateContent`),
  );
});

test("native OpenAI adapters forward effective thinking-level sampling defaults and request overrides", async (t) => {
  for (const fixture of [known[1], known[2], known[4]]) {
    await t.test(fixture.api, async (t) => {
      const source = {
        ...fixture,
        thinkingLevelMap: { off: "none", high: "high" },
        samplingParams: { temperature: 0.7, top_p: 0.9 },
        samplingParamsByThinkingLevel: { off: { temperature: 0.1 }, high: { temperature: 0.3 } },
      };
      const api = source.api === "openai-codex-responses" ? "openai-responses" : source.api;
      const payloads: Record<string, unknown>[] = [];
      const baseUrl = await server(t, (req, res) => {
        assert.equal(req.url, api === "openai-responses" ? "/v1/responses" : "/v1/chat/completions");
        assert.equal(req.headers.authorization, `Bearer ${key}`);
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          payloads.push(JSON.parse(body));
          respond(res, api, source.id);
        });
      });
      const config = parseConfig({ baseUrl });
      const provider = createCliproxyProvider(config, [source]);
      const model = mapCatalog({ data: [{ id: source.id }] }, config, [source]).models[0];
      assert.ok(model);
      assert.deepEqual(model.samplingParamsByThinkingLevel, source.samplingParamsByThinkingLevel);
      for (const [reasoning, temperature, expected] of [
        [undefined, undefined, 0.1],
        ["high", undefined, 0.3],
        ["max", undefined, 0.3],
        ["max", 0.2, 0.2],
      ] as const) {
        const result = await provider
          .streamSimple(
            model,
            normalizeContext({ messages: [{ role: "user", content: "Return ok.", timestamp: 0 }] }),
            {
              apiKey: key,
              headers: { Authorization: `Bearer ${key}` },
              reasoning,
              samplingParams: temperature === undefined ? undefined : { temperature },
              maxTokens: 32,
              maxRetries: 0,
              signal: AbortSignal.timeout(5000),
            },
          )
          .result();
        assert.equal(result.stopReason, "stop", result.errorMessage);
        const payload = payloads.at(-1);
        assert.ok(payload);
        assert.equal(payload.model, source.id);
        assert.equal(payload.temperature, expected);
        assert.equal(payload.top_p, 0.9);
        if (reasoning) {
          if (api === "openai-responses")
            assert.deepEqual(payload.reasoning, { effort: "high", summary: "auto" });
          else assert.equal(payload.reasoning_effort, "high");
        }
      }
      assert.equal(payloads.length, 4);
    });
  }
});

test("Pi loads the package, restores its catalog offline, and sends thinking suffixes as effort", async (t) => {
  const fixture = builtinCatalog().find(
    (model) =>
      hasApi(model, "anthropic-messages") &&
      model.thinkingLevelMap?.max === "max" &&
      model.thinkingLevelMap?.xhigh === "xhigh",
  );
  assert.ok(fixture);
  let requests = 0;
  let seenBody: unknown;
  const baseUrl = await server(t, (req, res) => {
    if (req.method === "POST") {
      assert.equal(new URL(req.url ?? "", "http://localhost").pathname, "/v1/messages");
      assert.equal(req.headers.authorization, `Bearer ${key}`);
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        seenBody = JSON.parse(body);
        respond(res, "anthropic-messages");
      });
      return;
    }
    requests++;
    assert.equal(req.method, "GET");
    assert.equal(req.url, "/v1/models");
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    res.end(
      JSON.stringify({
        data: [
          { id: fixture.id, owned_by: fixture.provider },
          { id: "unknown-fixture", owned_by: "unmapped" },
        ],
      }),
    );
  });
  const home = await mkdtemp(join(tmpdir(), "pi-cliproxyapi-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "settings.json"), JSON.stringify({ packages: [resolve(".")] }));
  const cli = resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
  const options = {
    cwd: home,
    timeout: 30000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      PI_CODING_AGENT_DIR: home,
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
      CLIPROXYAPI_BASE_URL: baseUrl,
      CLIPROXYAPI_API_KEY: key,
    },
  };
  const run = promisify(execFile);
  const cold = await run(process.execPath, [cli, "--list-models", PROVIDER_ID], options);
  assert.ok(!cold.stdout.includes(fixture.id));
  assert.equal(requests, 0);
  // Pi needs an available model to enter RPC, even for extension-only commands.
  // This unrelated fixture never runs inference and does not seed the proxy catalog.
  await writeFile(
    join(home, "models.json"),
    JSON.stringify({
      providers: {
        fixture: { baseUrl, api: "openai-completions", apiKey: key, models: [{ id: "bootstrap" }] },
      },
    }),
  );
  const rpc = spawn(
    process.execPath,
    [cli, "--mode", "rpc", "--no-session", "--model", "fixture/bootstrap"],
    options,
  );
  const closed = once(rpc, "close");
  const refreshed = Promise.withResolvers<void>();
  let buffer = "";
  let diagnostics = "";
  let notified = false;
  let accepted = false;
  rpc.stderr.setEncoding("utf8");
  rpc.stderr.on("data", (chunk) => {
    diagnostics += chunk;
  });
  rpc.stdout.setEncoding("utf8");
  rpc.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const event: unknown = JSON.parse(line);
        if (isRecord(event)) {
          if (
            event.type === "extension_ui_request" &&
            event.method === "notify" &&
            event.message ===
              "CLIProxyAPI: 1 chat models, 0 image models. Not registered (missing or ambiguous Pi metadata): unknown-fixture." &&
            event.notifyType === "info"
          )
            notified = true;
          if (event.type === "response" && event.id === "refresh") {
            if (event.success === true) accepted = true;
            else refreshed.reject(new Error("Refresh command failed."));
          }
          if (accepted && notified) refreshed.resolve();
        }
      } catch (error) {
        refreshed.reject(error);
      }
      newline = buffer.indexOf("\n");
    }
  });
  rpc.stdin.write(`${JSON.stringify({ id: "refresh", type: "prompt", message: "/cliproxyapi-refresh" })}\n`);
  try {
    await Promise.race([
      refreshed.promise,
      closed.then(() => {
        throw new Error(`RPC exited before refresh completed: ${diagnostics}`);
      }),
    ]);
  } finally {
    rpc.kill();
    await closed;
  }
  assert.ok(notified, diagnostics);
  assert.ok(!diagnostics.includes("[pi-cliproxyapi]"), diagnostics);
  assert.ok(requests > 0);
  await rm(join(home, "models.json"));
  const afterRefresh = requests;
  const { stdout, stderr } = await run(
    process.execPath,
    [cli, "--offline", "--list-models", PROVIDER_ID],
    options,
  );
  assert.ok(stdout.includes(fixture.id), `${stdout}\n${stderr}`);
  assert.ok(stdout.includes(PROVIDER_ID));
  assert.ok(!stderr.includes("Failed to load extension"));
  assert.equal(requests, afterRefresh);
  await run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict";
    const { DefaultResourceLoader, ModelRuntime, resolveCliModel } = await import(${JSON.stringify(pathToFileURL(resolve("node_modules/@earendil-works/pi-coding-agent/dist/index.js")).href)});
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(), agentDir: process.env.PI_CODING_AGENT_DIR,
      noExtensions: true, noSkills: true, noContextFiles: true,
      additionalExtensionPaths: [${JSON.stringify(resolve("extensions/index.ts"))}],
    });
    await loader.reload();
    const { errors, runtime: registrations } = loader.getExtensions();
    assert.deepEqual(errors, []);
    assert.equal(registrations.pendingNativeProviderRegistrations.length, 1);
    const runtime = await ModelRuntime.create();
    for (const { provider } of registrations.pendingNativeProviderRegistrations) runtime.registerNativeProvider(provider);
    assert.equal((await runtime.refresh({ allowNetwork: false })).errors.size, 0);
    for (const suffix of ["", ":high", ":xhigh", ":max"]) {
      const resolved = resolveCliModel({ cliModel: ${JSON.stringify(`${PROVIDER_ID}/${fixture.id}`)} + suffix, modelRuntime: runtime });
      assert.equal(resolved.error, undefined);
      assert.equal(resolved.warning, undefined);
      assert.equal(resolved.model.id, ${JSON.stringify(fixture.id)});
      assert.equal(resolved.thinkingLevel, suffix ? suffix.slice(1) : undefined);
    }
  `,
    ],
    options,
  );
  for (const level of [undefined, "high", "xhigh", "max"] as const) {
    seenBody = undefined;
    const pending = run(
      process.execPath,
      [
        cli,
        "--offline",
        "--no-extensions",
        "-e",
        resolve("extensions/index.ts"),
        "--no-session",
        "--no-tools",
        "--no-skills",
        "--no-context-files",
        "--model",
        `${PROVIDER_ID}/${fixture.id}${level ? `:${level}` : ""}`,
        "-p",
        "Return ok.",
      ],
      options,
    );
    pending.child.stdin?.end();
    await pending.then(({ stdout, stderr }) => assert.equal(stdout.trim(), "ok", stderr));
    assert.ok(isRecord(seenBody));
    assert.equal(seenBody.model, fixture.id);
    if (level) {
      assert.ok(isRecord(seenBody.thinking));
      assert.equal(seenBody.thinking.type, "adaptive");
      assert.ok(isRecord(seenBody.output_config));
      assert.equal(seenBody.output_config.effort, level);
    }
  }
  assert.equal(requests, afterRefresh);
});

test("catalog preserves separate backend IDs, canonical aliases and exact alias precedence without owner routing guesses", () => {
  const ids = known.flatMap(({ id }) => [id, `vertex/${id}`, `antigravity/${id}`]);
  const config = parseConfig({
    aliases: {
      "team-chat": "anthropic/claude-fixture",
      "vertex/team-chat": "google/gemini-fixture",
      "custom/chat": "anthropic/claude-fixture",
    },
  });
  const data = [
    ...ids,
    "vertex/team-chat",
    "antigravity/team-chat",
    "custom/chat",
    "custom/gemini-fixture",
    "vertex/custom/gemini-fixture",
    "vertex/future",
    "Vertex/gemini-fixture",
  ];
  const mapped = mapCatalog(
    { data: [...data, ids[0]].map((id) => ({ id, owned_by: "google" })) },
    config,
    known,
  );
  assert.deepEqual(
    mapped.models.map((model) => model.id),
    data.slice(0, -4),
  );
  for (const model of mapped.models) {
    assert.match(
      model.name,
      model.id.startsWith("vertex/")
        ? / · Vertex$/
        : model.id.startsWith("antigravity/")
          ? / · Antigravity$/
          : model.id.includes("/")
            ? / · Unknown backend$/
            : / · Automatic \(proxy routing\)$/,
    );
  }
  assert.equal(mapped.models.find((model) => model.id === "vertex/team-chat")?.api, "google-generative-ai");
  assert.equal(
    mapped.models.find((model) => model.id === "antigravity/team-chat")?.api,
    "anthropic-messages",
  );
  const ambiguous = [...known, { ...known[0], name: "Duplicate metadata" }];
  assert.deepEqual(mapCatalog({ data: [{ id: "antigravity/team-chat" }] }, config, ambiguous).models, []);
});

test("qualified chat IDs restore in the native registry and resolve exact CLI thinking references", async (t) => {
  const ids = [
    known[0].id,
    ...["vertex", "antigravity", "api", "oauth"].map((prefix) => `${prefix}/${known[0].id}`),
  ];
  let gets = 0;
  const baseUrl = await server(t, (_req, res) => {
    gets++;
    res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
  });
  const first = await collection(baseUrl);
  await first.models.refresh();
  const runtime = await ModelRuntime.create({ modelsPath: null, modelsStore: first.store });
  runtime.registerNativeProvider(createCliproxyProvider(parseConfig({ baseUrl }), known));
  await runtime.refresh({ allowNetwork: false });
  for (const id of ids) {
    const resolved = resolveCliModel({ cliModel: `${PROVIDER_ID}/${id}:high`, modelRuntime: runtime });
    assert.equal(resolved.error, undefined);
    assert.equal(resolved.model?.id, id);
    assert.equal(resolved.thinkingLevel, "high");
  }
  assert.equal(gets, 1);
});

test("qualified Gemini adapters retain thinking, tool IDs, strict sampling, image turns and route-isolated signatures", async (t) => {
  const ids = [
    "gemini-2.5-flash",
    "gemini-3.1-pro-preview",
    "gemini-4-argon",
    "gemini-flash-latest",
    "gemini-flash-lite-latest",
  ];
  const sources = builtinCatalog().filter((model) => model.provider === "google" && ids.includes(model.id));
  assert.equal(sources.length, ids.length);
  const baseUrl = await server(t, (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      assert.equal(JSON.parse(body).generationConfig.temperature, 0.25);
      respond(res, "google-generative-ai");
    });
  });
  const provider = createCliproxyProvider(parseConfig({ baseUrl }), sources);
  for (const source of sources) {
    const signature = "c2lnbmF0dXJl";
    const history = (id: string): Context => ({
      systemPrompt: "fixture-system",
      messages: [
        { role: "user", content: "fixture", timestamp: 0 },
        {
          role: "assistant",
          api: "google-generative-ai",
          provider: PROVIDER_ID,
          model: id,
          content: [
            { type: "thinking", thinking: "fixture thought", thinkingSignature: signature },
            { type: "toolCall", id: "call_1", name: "fixture", arguments: {}, thoughtSignature: signature },
          ],
          stopReason: "toolUse",
          timestamp: 0,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        } satisfies AssistantMessage,
        {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "fixture",
          content: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
          isError: false,
          timestamp: 0,
        },
      ],
      tools: [
        {
          name: "fixture",
          description: "fixture",
          parameters: Type.Object({}),
          constrainedSampling: { type: "json_schema", strict: "prefer" },
        },
      ],
    });
    let baseline: unknown;
    const run = async (id: string, context: Context, inspect: (payload: Record<string, unknown>) => void) => {
      const model = mapCatalog({ data: [{ id }] }, parseConfig({ baseUrl }), sources).models[0];
      assert.ok(model);
      const before = structuredClone(context);
      const stream = provider.streamSimple(model, normalizeContext(context), {
        apiKey: key,
        headers: { Authorization: `Bearer ${key}` },
        reasoning: "high",
        maxRetries: 0,
        signal: AbortSignal.timeout(5000),
        onPayload(payload, hookModel) {
          assert.equal(hookModel.id, id);
          assert.ok(isRecord(payload));
          assert.equal(payload.model, id);
          assert.ok(isRecord(payload.config));
          assert.equal(payload.config.systemInstruction, "fixture-system");
          inspect(payload);
          return { ...payload, config: { ...(payload.config as object), temperature: 0.25 } };
        },
      });
      for await (const event of stream) {
        const message =
          event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial;
        assert.equal(message.model, id);
      }
      const result = await stream.result();
      assert.equal(result.stopReason, "stop", result.errorMessage);
      assert.deepEqual(context, before);
    };
    await run(source.id, history(source.id), ({ model: _model, ...payload }) => {
      baseline = JSON.parse(JSON.stringify(payload));
    });
    for (const prefix of ["vertex", "antigravity", "api", "oauth"]) {
      const id = `${prefix}/${source.id}`;
      await run(id, history(id), ({ model: _model, ...payload }) => {
        assert.deepEqual(JSON.parse(JSON.stringify(payload)), baseline);
        assert.ok(JSON.stringify(payload).includes(signature));
        if (source.id.startsWith("gemini-3")) {
          assert.match(JSON.stringify(payload), /"id":"call_1"/);
          assert.match(JSON.stringify(payload), /VALIDATED/);
        }
        if (source.id.startsWith("gemini-2")) assert.match(JSON.stringify(payload), /Tool result image:/);
      });
      for (const previous of [
        source.id,
        ...["vertex", "antigravity", "api", "oauth"]
          .filter((other) => other !== prefix)
          .map((other) => `${other}/${source.id}`),
      ]) {
        await run(id, history(previous), (payload) =>
          assert.ok(!JSON.stringify(payload).includes(signature)),
        );
      }
    }
  }
});

test("previous auth-route policy cannot restore prefixed media as chat aliases", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Offline restoration must not contact the proxy"));
  const id = "api/gpt-image-1.5";
  const config = parseConfig({ aliases: { [id]: "openai/gpt-fixture" } });
  const provider = createCliproxyProvider(config, known);
  await provider.refreshModels({
    allowNetwork: false,
    signal: AbortSignal.timeout(5000),
    stored: {
      etag: createHash("sha256")
        .update(JSON.stringify([4, { baseUrl: config.baseUrl, aliases: config.aliases }]))
        .digest("hex"),
      models: [{ ...known[1], id, provider: PROVIDER_ID, headers: undefined }],
    },
    async publish(publication) {
      publication.update?.();
      return true;
    },
  });
  assert.deepEqual(provider.getModels(), []);
});

test("previous-policy caches cannot restore GPT-image chat aliases", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Offline restoration must not contact the proxy"));
  for (const id of [
    "gpt-image-1.5",
    "gpt-image-2",
    "gpt-image-2.5-flare",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.5",
    "gpt-image-2.6-flare",
    "gpt-image-2.6-sunburst",
    "gpt-image-2.6",
  ]) {
    const config = parseConfig({ aliases: { [id]: "openai/gpt-fixture" } });
    const provider = createCliproxyProvider(config, known);
    await provider.refreshModels({
      allowNetwork: false,
      signal: AbortSignal.timeout(5000),
      stored: {
        etag: createHash("sha256")
          .update(JSON.stringify([2, config]))
          .digest("hex"),
        models: [{ ...known[1], id, provider: PROVIDER_ID, headers: undefined }],
      },
      async publish(publication) {
        publication.update?.();
        return true;
      },
    });
    assert.deepEqual(provider.getModels(), []);
  }
});

test("catalogs saved under an older metadata policy cannot be restored offline", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Offline restoration must not contact the proxy"));
  const config = parseConfig({});
  // 8 did not check the proxy's effort restrictions.
  for (const version of [5, 6, 7, 8, 9]) {
    const provider = createCliproxyProvider(config, known);
    await provider.refreshModels({
      allowNetwork: false,
      signal: AbortSignal.timeout(5000),
      stored: {
        etag: createHash("sha256")
          .update(JSON.stringify([version, { baseUrl: config.baseUrl, aliases: config.aliases }]))
          .digest("hex"),
        models: [
          { ...known[0], provider: PROVIDER_ID, headers: undefined, promptCache: { short: 300, long: 3600 } },
        ],
      },
      async publish(publication) {
        publication.update?.();
        return true;
      },
    });
    // The current policy restores the same entry, so only the version blocks the older cache.
    assert.equal(provider.getModels().length, version === 9 ? 1 : 0);
  }
});

test("live Pi catalogs add newer metadata, bundled metadata wins, and xAI chat uses the proxy Responses route", () => {
  const bundled = builtinCatalog();
  const openai = bundled.find((model) => model.provider === "openai");
  const grok = bundled.find((model) => model.provider === "xai");
  assert.ok(openai && grok);
  assert.deepEqual(metadataCatalog(), bundled);
  const newer = { ...openai, id: "gpt-live-fixture" };
  const merged = metadataCatalog((provider) =>
    provider === "openai" ? [{ ...openai, contextWindow: 1 }, newer] : undefined,
  );
  assert.equal(merged.length, bundled.length + 1);
  assert.equal(
    merged.find((model) => model.provider === "openai" && model.id === openai.id)?.contextWindow,
    openai.contextWindow,
  );
  const data = [
    { id: newer.id, owned_by: "openai" },
    { id: grok.id, owned_by: "xai" },
    { id: `api/${grok.id}` },
  ];
  const aliased = parseConfig({ aliases: { "team-grok": `xai/${grok.id}` } });
  assert.equal(mapCatalog({ data: [{ id: "team-grok" }] }, aliased, merged).models[0].api, grok.api);
  const mapped = mapCatalog({ data }, parseConfig({}), merged);
  assert.deepEqual(mapped.skipped, []);
  assert.deepEqual(
    mapped.models.map(({ id, api, baseUrl, compat }) => ({
      id,
      api,
      baseUrl,
      strict: compat && "supportsStrictMode" in compat ? compat.supportsStrictMode : undefined,
    })),
    data.map(({ id }) => ({
      id,
      api: "openai-responses",
      baseUrl: "http://localhost:8317/v1",
      strict: id === newer.id,
    })),
  );
  assert.deepEqual(mapCatalog({ data: [{ id: newer.id }] }, parseConfig({}), bundled).skipped, [newer.id]);
});

test("refresh registers available image models for Pi and reports unmapped chat IDs without media", async (t) => {
  const media = [
    "gpt-image-2.5-sunburst",
    "api/gpt-image-2.5",
    "api/gpt-image-2",
    "gemini-3-pro-image",
    "grok-imagine-video",
    "imagen-4.0-generate-001",
    "gpt-image-2.6-flare",
    "api/gpt-image-2.6",
  ];
  const baseUrl = await server(t, (_req, res) =>
    res.end(
      JSON.stringify({ data: [...catalog.data, { id: "future-fixture" }, ...media.map((id) => ({ id }))] }),
    ),
  );
  const { models, provider } = await collection(baseUrl);
  assert.equal((await models.refresh()).errors.size, 0);
  assert.equal(provider.getModels().length, 5);
  assert.deepEqual(provider.skippedModels(), ["future-fixture"]);
  const images = models.getModelsOfType("image", PROVIDER_ID);
  assert.deepEqual(
    images.map(({ id, api, input, output, baseUrl }) => ({ id, api, input, output, baseUrl })),
    [
      ["gpt-image-2.5-sunburst", ["text", "image"]],
      ["api/gpt-image-2", ["text", "image"]],
      ["gemini-3-pro-image", ["text"]],
      ["gpt-image-2.6-flare", ["text", "image"]],
    ].map(([id, input]) => ({ id, api: IMAGE_API, input, output: ["image"], baseUrl })),
  );
  assert.deepEqual(images[0].cost, { input: 5, output: 30, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(images[2].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(images[3].cost, images[0].cost);
});

test("Pi image calls reuse proxy validation, honor payload hooks, report usage, and return errors as results", async (t) => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
  const id = "api/gpt-image-2.5-sunburst";
  const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const bodies: { path: string | undefined; body: unknown }[] = [];
  const tenants: unknown[] = [];
  let status = 200;
  const baseUrl = await server(t, (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    tenants.push(req.headers["x-tenant"]);
    if (req.method === "GET")
      return void res.end(
        JSON.stringify({
          data: [
            { id },
            { id: "gemini-3-pro-image" },
            { id: "api/gpt-image-2.6-flare" },
            { id: "grok-imagine-image" },
          ],
        }),
      );
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      const body: unknown = JSON.parse(text);
      bodies.push({ path: req.url, body });
      if (status !== 200)
        return void res
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { message: `Rejected for ${key}` } }));
      if (req.url?.endsWith(":generateContent"))
        return void res.end(
          JSON.stringify({
            candidates: [
              {
                finishReason: "STOP",
                content: { parts: [{ inlineData: { mimeType: "image/png", data: png } }] },
              },
            ],
          }),
        );
      res.end(
        JSON.stringify({
          data: [{ b64_json: isRecord(body) && body.output_format === "gif" ? gif : png }],
          usage: {
            input_tokens: 60,
            input_tokens_details: { text_tokens: 10, image_tokens: 50 },
            output_tokens: 1000,
            total_tokens: 1060,
          },
        }),
      );
    });
  });
  const { models } = await collection(baseUrl);
  await models.refresh();
  const image = models.getModelOfType("image", PROVIDER_ID, id);
  assert.ok(image);
  const generated = await models.generateImages(
    image,
    {
      input: [
        { type: "text", text: "fixture" },
        { type: "image", data: png, mimeType: "image/png" },
      ],
    },
    { onPayload: (payload) => (isRecord(payload) ? { ...payload, quality: "low" } : payload) },
  );
  assert.equal(generated.stopReason, "stop", generated.errorMessage);
  assert.deepEqual(generated.output, [{ type: "image", data: png, mimeType: "image/png" }]);
  assert.deepEqual(bodies[0], {
    path: "/v1/images/edits",
    body: {
      model: id,
      prompt: "fixture",
      n: 1,
      images: [{ image_url: `data:image/png;base64,${png}` }],
      quality: "low",
    },
  });
  assert.equal(generated.usage?.totalTokens, 1060);
  assert.ok(Math.abs((generated.usage?.cost.total ?? 0) - (10 * 5 + 50 * 8 + 1000 * 30) / 1e6) < 1e-12);
  const fetched: string[] = [];
  const statuses: number[] = [];
  const routed = await models.generateImages(
    image,
    { input: [{ type: "text", text: "fixture" }] },
    {
      headers: { "x-tenant": "fixture", authorization: "Bearer wrong-fixture" },
      fetch: (input, init) => {
        fetched.push(String(input));
        return fetch(input, init);
      },
      onResponse: (response) => {
        statuses.push(response.status);
      },
    },
  );
  assert.equal(routed.stopReason, "stop", routed.errorMessage);
  assert.deepEqual(fetched, [`${baseUrl}/v1/images/generations`]);
  assert.deepEqual(statuses, [200]);
  assert.equal(tenants.at(-1), "fixture");
  assert.equal(tenants[0], undefined);
  const flare = models.getModelOfType("image", PROVIDER_ID, "api/gpt-image-2.6-flare");
  assert.ok(flare);
  // The decoder follows the payload a hook sends, so a hook-selected GIF is not parsed as a raster image.
  const animated = await models.generateImages(
    flare,
    { input: [{ type: "text", text: "fixture" }] },
    { onPayload: (payload) => (isRecord(payload) ? { ...payload, output_format: "gif" } : payload) },
  );
  assert.equal(animated.stopReason, "stop", animated.errorMessage);
  assert.deepEqual(animated.output, [{ type: "image", data: gif, mimeType: "image/gif" }]);
  status = 400;
  const failed = await models.generateImages(image, { input: [{ type: "text", text: "fixture" }] });
  assert.equal(failed.stopReason, "error");
  assert.equal(failed.errorMessage, "CLIProxyAPI media request failed (HTTP 400): Rejected for [redacted]");
  const gemini = models.getModelOfType("image", PROVIDER_ID, "gemini-3-pro-image");
  assert.ok(gemini);
  const refused = await models.generateImages(gemini, {
    input: [
      { type: "text", text: "fixture" },
      { type: "image", data: png, mimeType: "image/png" },
    ],
  });
  assert.equal(refused.stopReason, "error");
  assert.match(refused.errorMessage ?? "", /OpenAI image model/);
  const empty = await models.generateImages(image, { input: [{ type: "text", text: " " }] });
  assert.match(empty.errorMessage ?? "", /non-empty prompt/);
  const aborted = await models.generateImages(
    image,
    { input: [{ type: "text", text: "fixture" }] },
    { signal: AbortSignal.abort() },
  );
  assert.equal(aborted.stopReason, "aborted");
  assert.equal(bodies.length, 4);
  status = 200;
  // Pi's aspectRatio and size tier map to the route's controls; tier spelling is matched case-insensitively.
  const sized = await models.generateImages(
    gemini,
    { input: [{ type: "text", text: "fixture" }] },
    { aspectRatio: "16:9", size: "2k" },
  );
  assert.equal(sized.stopReason, "stop", sized.errorMessage);
  assert.deepEqual(sized.output, [{ type: "image", data: png, mimeType: "image/png" }]);
  assert.deepEqual(bodies[4], {
    path: "/v1beta/models/gemini-3-pro-image:generateContent",
    body: {
      contents: [{ role: "user", parts: [{ text: "fixture" }] }],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"],
        candidateCount: 1,
        imageConfig: { imageSize: "2K", aspectRatio: "16:9" },
      },
    },
  });
  const unsupported = await models.generateImages(
    gemini,
    { input: [{ type: "text", text: "fixture" }] },
    { aspectRatio: "9:21" },
  );
  assert.equal(unsupported.stopReason, "error");
  assert.match(unsupported.errorMessage ?? "", /aspect_ratio is unsupported/);
  assert.equal(bodies.length, 5);
  const grok = models.getModelOfType("image", PROVIDER_ID, "grok-imagine-image");
  assert.ok(grok);
  const xai = await models.generateImages(
    grok,
    { input: [{ type: "text", text: "fixture" }] },
    { size: "2K" },
  );
  assert.equal(xai.stopReason, "stop", xai.errorMessage);
  assert.deepEqual(bodies[5]?.body, {
    model: "grok-imagine-image",
    prompt: "fixture",
    n: 1,
    response_format: "b64_json",
    resolution: "2k",
  });
  // Without Pi options, a hook's defaults placed before its spread survive.
  const hooked = await models.generateImages(
    image,
    { input: [{ type: "text", text: "fixture" }] },
    { onPayload: (payload) => (isRecord(payload) ? { quality: "low", ...payload } : payload) },
  );
  assert.equal(hooked.stopReason, "stop", hooked.errorMessage);
  assert.deepEqual(bodies[6]?.body, { quality: "low", model: id, prompt: "fixture", n: 1 });
  // One Pi option leaves the other key out, so a hook's nested default survives too.
  const tiered = await models.generateImages(
    gemini,
    { input: [{ type: "text", text: "fixture" }] },
    {
      size: "2K",
      onPayload: (payload) => {
        const config = isRecord(payload) ? payload.generationConfig : undefined;
        if (!isRecord(payload) || !isRecord(config) || !isRecord(config.imageConfig)) return payload;
        const imageConfig = { aspectRatio: "16:9", ...config.imageConfig };
        return { ...payload, generationConfig: { ...config, imageConfig } };
      },
    },
  );
  assert.equal(tiered.stopReason, "stop", tiered.errorMessage);
  const tieredBody = bodies[7]?.body;
  assert.ok(isRecord(tieredBody) && isRecord(tieredBody.generationConfig));
  assert.deepEqual(tieredBody.generationConfig.imageConfig, { aspectRatio: "16:9", imageSize: "2K" });
});

test("Pi image options become exact OpenAI sizes within the tier budget or fail before the request", async (t) => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
  const bodies: { path: string | undefined; body: unknown }[] = [];
  const baseUrl = await server(t, (req, res) => {
    if (req.method === "GET")
      return void res.end(
        JSON.stringify({ data: [{ id: "api/gpt-image-2.5-sunburst" }, { id: "api/gpt-image-1.5" }] }),
      );
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      bodies.push({ path: req.url, body: JSON.parse(text) });
      res.end(JSON.stringify({ data: [{ b64_json: png }] }));
    });
  });
  const { models } = await collection(baseUrl);
  await models.refresh();
  const custom = models.getModelOfType("image", PROVIDER_ID, "api/gpt-image-2.5-sunburst");
  const presets = models.getModelOfType("image", PROVIDER_ID, "api/gpt-image-1.5");
  assert.ok(custom && presets);
  const prompt = { input: [{ type: "text" as const, text: "fixture" }] };
  const sizeOf = async (model: typeof custom, options: { aspectRatio?: string; size?: string }) => {
    const result = await models.generateImages(model, prompt, options);
    assert.equal(result.stopReason, "stop", result.errorMessage);
    const body = bodies.at(-1)?.body;
    return isRecord(body) ? body.size : undefined;
  };
  // Tiers are pixel budgets; each size keeps the exact ratio in multiples of 16 within OpenAI's limits.
  for (const [options, size] of [
    [{ aspectRatio: "16:9" }, "1280x720"],
    [{ aspectRatio: "16:9", size: "4K" }, "3840x2160"],
    [{ size: "4k" }, "2880x2880"],
    [{ size: "2K" }, "2048x2048"],
    [{ aspectRatio: "1:3" }, "576x1728"],
    [{ aspectRatio: "21:9", size: "2K" }, "3024x1296"],
    // The edge limit binds before the pixel cap, and a coarse ratio fits a larger tier.
    [{ aspectRatio: "3:1", size: "4K" }, "3840x1280"],
    [{ aspectRatio: "97:96", size: "2K" }, "1552x1536"],
  ] as const)
    assert.equal(await sizeOf(custom, options), size, JSON.stringify(options));
  assert.equal(await sizeOf(presets, { aspectRatio: "3:2" }), "1536x1024");
  assert.equal(await sizeOf(presets, { size: "1K" }), "1024x1024");
  const sent = bodies.length;
  for (const [model, options, message] of [
    [custom, { aspectRatio: "16:9 " }, /whole numbers/],
    [custom, { aspectRatio: "0:1" }, /whole numbers/],
    [custom, { aspectRatio: "1.5:1" }, /whole numbers/],
    [custom, { size: "1024x1536" }, /whole numbers/],
    [custom, { size: "auto" }, /whole numbers/],
    [custom, { aspectRatio: "4:1" }, /exact 4:1 image/],
    [custom, { aspectRatio: "97:96" }, /exact 97:96 image/],
    [custom, { aspectRatio: "9999:1" }, /exact 9999:1 image/],
    // The largest 51:50 size within 1K, 816x800, is below OpenAI's minimum.
    [custom, { aspectRatio: "51:50" }, /exact 51:50 image/],
    [custom, { size: "constructor" }, /whole numbers/],
    [custom, { size: null as unknown as string }, /whole numbers/],
    [custom, { aspectRatio: ["16:9"] as unknown as string }, /whole numbers/],
    [presets, { aspectRatio: "16:9" }, /only 1:1, 3:2, and 2:3 at 1K/],
    [presets, { size: "2K" }, /only 1:1, 3:2, and 2:3 at 1K/],
  ] as const) {
    const result = await models.generateImages(model, prompt, options);
    assert.equal(result.stopReason, "error", JSON.stringify(options));
    assert.match(result.errorMessage ?? "", message);
  }
  const edit = { input: [...prompt.input, { type: "image" as const, data: png, mimeType: "image/png" }] };
  const square = await models.generateImages(custom, edit, { size: "2K" });
  assert.match(square.errorMessage ?? "", /edits need an aspectRatio/);
  assert.equal(bodies.length, sent);
  const edited = await models.generateImages(custom, edit, { aspectRatio: "2:3" });
  assert.equal(edited.stopReason, "stop", edited.errorMessage);
  assert.equal(bodies.at(-1)?.path, "/v1/images/edits");
  const editBody = bodies.at(-1)?.body;
  assert.ok(isRecord(editBody) && editBody.size === "832x1248");
  // Unset controls stay out of the payload, so a hook's defaults before its spread survive.
  const hooked = await models.generateImages(custom, prompt, {
    aspectRatio: "1:1",
    onPayload: (payload) => (isRecord(payload) ? { quality: "low", ...payload } : payload),
  });
  assert.equal(hooked.stopReason, "stop", hooked.errorMessage);
  assert.deepEqual(bodies.at(-1)?.body, {
    quality: "low",
    model: "api/gpt-image-2.5-sunburst",
    prompt: "fixture",
    size: "1024x1024",
    n: 1,
  });
});

const responsesFlags = [
  "supportsStrictMode",
  "supportsMidConvoSystemMessages",
  "supportsOpenAIGrammarTools",
  "supportsToolSearch",
  "supportsAdditionalTools",
];

function compatFlags(compat: unknown) {
  return responsesFlags.map((flag) => (isRecord(compat) ? compat[flag] : undefined));
}

function midConvoEffort(compat: unknown) {
  return isRecord(compat) ? compat.supportsMidConvoEffort : undefined;
}

function openAIReferences() {
  const sources = builtinCatalog();
  const references = sources.filter(
    (model) =>
      model.provider === "openai" &&
      model.api === "openai-responses" &&
      compatFlags(model.compat).every((value) => value === true) &&
      midConvoEffort(model.compat) === true,
  );
  assert.ok(references.length >= 3);
  return { sources, references };
}

test("OpenAI routes keep Pi's Responses capabilities, and only API keys keep mid-conversation effort", () => {
  const {
    sources,
    references: [reference],
  } = openAIReferences();
  const compat = (id: string, owner?: string) =>
    mapCatalog({ data: [{ id, owned_by: owner }] }, parseConfig({}), sources).models[0]?.compat;
  const codex = sources.find((model) => model.provider === "openai-codex" && model.id === reference.id);
  assert.ok(codex);
  const api = `api/${reference.id}`;
  assert.deepEqual(compat(api, "openai"), reference.compat);
  assert.deepEqual(compat(api, "codex"), codex.compat);
  for (const id of [reference.id, `oauth/${reference.id}`]) {
    assert.deepEqual(compat(id, "openai"), { ...reference.compat, supportsMidConvoEffort: false });
    assert.deepEqual(compat(id, "openai-codex"), { ...codex.compat, supportsMidConvoEffort: false });
  }
  const conservative: [string, string | undefined][] = [
    [`vertex/${reference.id}`, "openai"],
    [api, "openrouter"],
    [api, undefined],
    [reference.id, undefined],
    [`custom/${reference.id}`, "openai"],
  ];
  const aliased = ["custom", "oauth/api"].map((route) => {
    const id = `${route}/${reference.id}`;
    const value = mapCatalog(
      { data: [{ id, owned_by: "openai" }] },
      parseConfig({ aliases: { [id]: `openai/${reference.id}` } }),
      sources,
    ).models[0]?.compat;
    assert.ok(value, id);
    return value;
  });
  for (const value of [...conservative.map(([id, owner]) => compat(id, owner)), ...aliased]) {
    if (value === undefined) continue;
    assert.ok(compatFlags(value).every((flag) => flag === false));
    assert.equal(midConvoEffort(value), false);
  }
  const grok = sources.find((model) => model.provider === "xai");
  assert.ok(grok);
  assert.ok(compatFlags(compat(`api/${grok.id}`, "xai")).every((value) => value === false));
});

test("refresh honors exact grammar and effort restrictions without replacing the discovery catalog", async (t) => {
  const {
    sources,
    references: [reference],
  } = openAIReferences();
  const ids = [reference.id, `api/${reference.id}`, `oauth/${reference.id}`];
  const data = ids.map((id) => ({ id, owned_by: "openai" }));
  const requests: string[] = [];
  let status = 200;
  let effort: boolean | undefined = false;
  const baseUrl = await server(t, (req, res) => {
    requests.push(req.url ?? "");
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    if (req.url === "/gateway/v1/models") return void res.end(JSON.stringify({ data }));
    assert.equal(req.url, "/gateway/v1/models?client_version=pi");
    res.writeHead(status).end(
      JSON.stringify({
        models: [
          { slug: ids[1], supports_openai_grammar_tools: true, supports_reasoning_effort_updates: effort },
          { slug: ids[0], supports_openai_grammar_tools: false, apply_patch_tool_type: "freeform" },
          { slug: ids[2], supports_openai_grammar_tools: "false", supports_reasoning_effort_updates: true },
          { slug: "unlisted", supports_openai_grammar_tools: true },
          null,
        ],
      }),
    );
  });
  const provider = createCliproxyProvider(parseConfig({ baseUrl: `${baseUrl}/gateway` }), sources);
  const refresh = async () => {
    await provider.refreshModels({
      allowNetwork: true,
      force: true,
      signal: AbortSignal.timeout(5000),
      credential: { type: "api_key", key },
      async publish(publication) {
        publication.update?.();
        return true;
      },
    });
    return provider.getModels();
  };
  const models = await refresh();
  assert.deepEqual(requests, ["/gateway/v1/models", "/gateway/v1/models?client_version=pi"]);
  assert.deepEqual(
    models.map((model) => model.id),
    ids,
  );
  assert.deepEqual(models[0].compat, {
    ...reference.compat,
    supportsMidConvoEffort: false,
    supportsOpenAIGrammarTools: false,
  });
  assert.deepEqual(models[1].compat, { ...reference.compat, supportsMidConvoEffort: false });
  assert.deepEqual(models[2].compat, { ...reference.compat, supportsMidConvoEffort: false });
  effort = true;
  assert.deepEqual((await refresh())[1].compat, reference.compat);
  effort = undefined;
  assert.deepEqual((await refresh())[1].compat, { ...reference.compat, supportsMidConvoEffort: false });
  status = 404;
  const fallback = await refresh();
  assert.deepEqual(fallback[0].compat, { ...reference.compat, supportsMidConvoEffort: false });
  assert.deepEqual(fallback[1].compat, { ...reference.compat, supportsMidConvoEffort: false });
});

function toolSummary(tools: unknown) {
  return Array.isArray(tools)
    ? tools.map((tool: unknown) => (isRecord(tool) ? [tool.type, tool.name, tool.strict] : []))
    : [];
}

test("OpenAI routes send strict and grammar tools, additional_tools items, in-place instructions, and route-specific effort", async (t) => {
  const {
    sources,
    references: [reference, other],
  } = openAIReferences();
  const bodies = new Map<string, Record<string, unknown>>();
  const baseUrl = await server(t, (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const payload: unknown = JSON.parse(body);
      assert.ok(isRecord(payload) && typeof payload.model === "string");
      bodies.set(payload.model, payload);
      respond(res, "openai-responses");
    });
  });
  const config = parseConfig({ baseUrl });
  const provider = createCliproxyProvider(config, sources);
  const ids = [`api/${reference.id}`, reference.id, `api/${other.id}`];
  const mapped = mapCatalog(
    {
      data: [
        { id: ids[0], owned_by: "openai" },
        { id: ids[1], owned_by: "openai" },
        { id: ids[2], owned_by: "openrouter" },
      ],
    },
    config,
    sources,
  ).models;
  const strictTool = {
    name: "lookup",
    description: "Fixture lookup",
    parameters: Type.Object({ city: Type.String(), unit: Type.Optional(Type.String()) }),
    constrainedSampling: { type: "json_schema" as const, strict: "prefer" as const },
  };
  const grammarTool = {
    name: "shout",
    description: "Fixture grammar tool",
    parameters: Type.Object({ input: Type.String() }),
    constrainedSampling: { type: "grammar" as const, variants: { openai_lark: 'start: "HELLO"' } },
  };
  const lateTool = { name: "late", description: "Fixture late tool", parameters: Type.Object({}) };
  for (const model of mapped) {
    const result = await provider
      .streamSimple(
        model,
        normalizeContext({
          systemPrompt: "fixture-system",
          tools: [strictTool, grammarTool],
          messages: [
            { role: "user", content: "fixture", timestamp: 0 },
            { role: "system", content: "fixture-update", toolsAdded: [lateTool], timestamp: 0 },
            { role: "user", content: "Return ok.", timestamp: 0 },
          ],
        }),
        { apiKey: key, maxRetries: 0, reasoning: "high", signal: AbortSignal.timeout(5000) },
      )
      .result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
  }
  for (const id of ids.slice(0, 2)) {
    const body = bodies.get(id);
    assert.ok(body && Array.isArray(body.input), id);
    assert.equal(body.tools, undefined);
    const declared = body.input.flatMap((item: unknown) =>
      isRecord(item) && item.type === "additional_tools" ? [item.tools] : [],
    );
    assert.deepEqual(declared.flatMap(toolSummary), [
      ["function", "lookup", true],
      ["custom", "shout", undefined],
      ["function", "late", false],
    ]);
    assert.ok(
      body.input.some(
        (item: unknown) =>
          isRecord(item) && item.role === "developer" && String(item.content).includes("fixture-update"),
      ),
    );
    const updates = body.input.filter(
      (item: unknown) => isRecord(item) && item.type === "configuration_update",
    );
    assert.ok(isRecord(body.reasoning));
    // API keys apply configuration_update items; subscriptions need the effort on the request.
    if (id === ids[0]) {
      assert.deepEqual(updates, [{ type: "configuration_update", reasoning: { effort: "high" } }]);
      assert.equal(body.reasoning.effort, "medium");
    } else {
      assert.deepEqual(updates, []);
      assert.equal(body.reasoning.effort, "high");
    }
  }
  const conservative = bodies.get(ids[2]);
  assert.ok(conservative && Array.isArray(conservative.input) && isRecord(conservative.reasoning));
  assert.deepEqual(toolSummary(conservative.tools), [
    ["function", "lookup", null],
    ["function", "shout", null],
    ["function", "late", null],
  ]);
  assert.ok(!conservative.input.some((item: unknown) => isRecord(item) && item.type === "additional_tools"));
  assert.equal(conservative.reasoning.effort, "high");
});

test("tool-call history replays across OpenAI routes and conservative routes with matching call and result types", async (t) => {
  const {
    sources,
    references: [first, second, third],
  } = openAIReferences();
  const ids = [`api/${first.id}`, `api/${second.id}`, first.id, `api/${third.id}`];
  const inputs = new Map<string, unknown[]>();
  const baseUrl = await server(t, (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const payload: unknown = JSON.parse(body);
      assert.ok(isRecord(payload) && typeof payload.model === "string" && Array.isArray(payload.input));
      inputs.set(payload.model, payload.input);
      respond(res, "openai-responses");
    });
  });
  const config = parseConfig({ baseUrl });
  const provider = createCliproxyProvider(config, sources);
  const mapped = mapCatalog(
    { data: ids.map((id, index) => ({ id, owned_by: index === 3 ? "openrouter" : "openai" })) },
    config,
    sources,
  ).models;
  const shout = {
    name: "shout",
    description: "Fixture grammar tool",
    parameters: Type.Object({ input: Type.String() }),
    constrainedSampling: { type: "grammar" as const, variants: { openai_lark: 'start: "HELLO"' } },
  };
  const history = (model: string, id: string): Context => ({
    systemPrompt: "fixture-system",
    tools: [shout],
    messages: [
      { role: "user", content: "fixture", timestamp: 0 },
      {
        role: "assistant",
        api: "openai-responses",
        provider: PROVIDER_ID,
        model,
        content: [{ type: "toolCall", id, name: "shout", arguments: { input: "HELLO" } }],
        stopReason: "toolUse",
        timestamp: 0,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      } satisfies AssistantMessage,
      {
        role: "toolResult",
        toolCallId: id,
        toolName: "shout",
        content: [{ type: "text", text: "done" }],
        isError: false,
        timestamp: 0,
      },
      { role: "user", content: "Return ok.", timestamp: 0 },
    ],
  });
  const replayed = async (source: string, id: string) => {
    inputs.clear();
    for (const model of mapped) {
      const result = await provider
        .streamSimple(model, normalizeContext(history(source, id)), {
          apiKey: key,
          maxRetries: 0,
          signal: AbortSignal.timeout(5000),
        })
        .result();
      assert.equal(result.stopReason, "stop", result.errorMessage);
    }
    return (model: string) =>
      (inputs.get(model) ?? []).flatMap((item: unknown) =>
        isRecord(item) && typeof item.type === "string" && item.type.includes("call")
          ? [[item.type, item.call_id, item.id, item.input ?? item.arguments]]
          : [],
      );
  };
  // Pi keeps call and item IDs for the same model and folds them into one call ID for another model.
  const fromKey = await replayed(ids[0], "call_1|ctc_fixture");
  assert.deepEqual(fromKey(ids[0]), [
    ["custom_tool_call", "call_1", "ctc_fixture", "HELLO"],
    ["custom_tool_call_output", "call_1", undefined, undefined],
  ]);
  for (const id of [ids[1], ids[2]])
    assert.deepEqual(fromKey(id), [
      ["custom_tool_call", "call_1_ctc_fixture", undefined, "HELLO"],
      ["custom_tool_call_output", "call_1_ctc_fixture", undefined, undefined],
    ]);
  assert.deepEqual(fromKey(ids[3]), [
    ["function_call", "call_1_ctc_fixture", undefined, '{"input":"HELLO"}'],
    ["function_call_output", "call_1_ctc_fixture", undefined, undefined],
  ]);
  const fromConservative = await replayed(ids[3], "call_2|fc_fixture");
  assert.deepEqual(fromConservative(ids[3]), [
    ["function_call", "call_2", "fc_fixture", '{"input":"HELLO"}'],
    ["function_call_output", "call_2", undefined, undefined],
  ]);
  assert.deepEqual(fromConservative(ids[2]), [
    ["custom_tool_call", "call_2_fc_fixture", undefined, "HELLO"],
    ["custom_tool_call_output", "call_2_fc_fixture", undefined, undefined],
  ]);
});
