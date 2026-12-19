import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Api,
  createProvider,
  envApiKeyAuth,
  lazyStream,
  type Model,
  type ProviderStreams,
  type RefreshModelsContext,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
// Pi's SDK loader aliases these entry points; deep pi-ai imports resolve to invalid paths.
import {
  anthropicMessagesApi,
  googleGenerativeAIApi,
  openAICompletionsApi,
  openAIResponsesApi,
} from "@earendil-works/pi-ai/compat";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import {
  applyResponsesCapabilities,
  type CpaApi,
  endpoint,
  fetchCatalog,
  IMAGE_API,
  mapCatalog,
  mapImageModels,
  modelRoute,
} from "./catalog.ts";
import { type RetryWaitHandler, waitForClaudeQuota } from "./claude-quota.ts";
import { withCompactionRecovery } from "./compaction.ts";
import { type Config, isRecord, PROVIDER_ID, validateKey } from "./config.ts";
import { generateNativeImages } from "./media.ts";

export function builtinCatalog() {
  return [
    ...getBuiltinModels("anthropic"),
    ...getBuiltinModels("openai"),
    ...getBuiltinModels("openai-codex"),
    ...getBuiltinModels("google"),
    ...getBuiltinModels("xai"),
    ...getBuiltinModels("github-copilot"),
  ];
}

// Pi's live catalogs add models released after this Pi build; bundled metadata wins for known IDs.
export function metadataCatalog(live?: (provider: string) => readonly Model<Api>[] | undefined) {
  const bundled = builtinCatalog();
  if (!live) return bundled;
  const ids = new Set(bundled.map(({ provider, id }) => `${provider}/${id}`));
  return [
    ...bundled,
    ...["anthropic", "openai", "openai-codex", "google", "xai", "github-copilot"]
      .flatMap((provider) => live(provider) ?? [])
      .filter(({ provider, id }) => !ids.has(`${provider}/${id}`)),
  ];
}

export async function discover(
  config: Config,
  key: string,
  signal: AbortSignal,
  known: readonly Model<Api>[],
) {
  return mapCatalog(await fetchCatalog(config, key, signal), config, known);
}

export function nonStrictTools(payload: unknown) {
  if (!isRecord(payload) || !Array.isArray(payload.tools)) return payload;
  return {
    ...payload,
    tools: payload.tools.map((tool: unknown) =>
      isRecord(tool) && tool.type === "function" && tool.strict === undefined
        ? { ...tool, strict: null }
        : tool,
    ),
  };
}

function quotaError(message: string | undefined) {
  let error: unknown;
  if (message && message.length <= 65536) {
    try {
      const body: unknown = JSON.parse(message.slice(message.indexOf("{"), message.lastIndexOf("}") + 1));
      error = isRecord(body) && isRecord(body.error) ? body.error : body;
    } catch {
      // SDK messages without a JSON body can still carry Retry-After headers.
    }
  }
  return isRecord(error) ? error : undefined;
}

const quotaErrorTypes = ["model_cooldown", "rate_limit_error", "rate_limit_exceeded", "usage_limit_reached"];

function isQuotaFailure(error: ReturnType<typeof quotaError>, status?: number) {
  const code = error?.code ?? error?.type;
  if (code === "permission_error" || code === "authentication_error") return false;
  const quota = typeof code === "string" && quotaErrorTypes.includes(code);
  return status === undefined ? code === "model_cooldown" : status === 429 || (status === 403 && quota);
}

function retryAfterAt(headers: Headers, now: number) {
  const value = headers.get("retry-after")?.trim();
  if (!value) return undefined;
  const seconds = /^\d+$/.test(value);
  if (!seconds && !/^[a-z]{3,9},? /i.test(value)) return undefined;
  const serverDate = Date.parse(headers.get("date") ?? "");
  const delay = seconds
    ? Number(value) * 1000
    : Date.parse(value) - (Number.isFinite(serverDate) ? serverDate : now);
  if (Number.isSafeInteger(delay) && delay > 0 && delay <= 7 * 86400000) return now + delay;
}

type ChatResponse = Pick<Response, "status" | "headers"> & { retryAt?: number };

function serverFailure(response: ChatResponse, message: string, model: string) {
  const { status, headers } = response;
  const html = /<!doctype\s+html\b|<(?:html|head|body)\b/i.test(message);
  const unavailable = status === 503 && /\bauth_unavailable\b/.test(message);
  const summary = `CLIProxyAPI (HTTP ${status}): ${
    unavailable ? `No account is available for ${model}.` : "The upstream service is unavailable."
  }`;
  let retryAt = response.retryAt;
  // CLIProxyAPI cools a route for one minute after a gateway failure. Some proxies strip the hint.
  if (
    unavailable &&
    html &&
    /last upstream error:/i.test(message) &&
    !headers.has("retry-after") &&
    headers.get("x-should-retry") !== "false"
  )
    retryAt = Date.now() + 60000;
  return { status, html, summary, retryAt: retryAt === undefined ? undefined : retryAt + 1000 };
}

export function quotaRetryAt(
  message: string | undefined,
  response?: Pick<Response, "status" | "headers">,
  now = Date.now(),
) {
  const error = quotaError(message);
  if (!isQuotaFailure(error, response?.status)) return undefined;
  const resets: number[] = [];
  const retryAfter = response && retryAfterAt(response.headers, now);
  if (retryAfter !== undefined) resets.push(retryAfter);
  const code = error?.code ?? error?.type;
  if (
    typeof code === "string" &&
    quotaErrorTypes.includes(code) &&
    typeof error?.reset_seconds === "number"
  ) {
    resets.push(now + error.reset_seconds * 1000);
  }
  // Support five-hour and weekly windows without trusting unbounded server delays.
  const valid = resets.filter((at) => Number.isSafeInteger(at) && at > now && at - now <= 7 * 86400000);
  return valid.length ? Math.max(...valid) + 1000 : undefined;
}

async function waitForRetry(
  resetAt: number,
  signal?: AbortSignal,
  onWait?: RetryWaitHandler,
  service?: ReturnType<typeof serverFailure>,
) {
  const id = Symbol();
  try {
    for (let remaining = resetAt - Date.now(); remaining > 0; remaining = resetAt - Date.now()) {
      signal?.throwIfAborted();
      onWait?.(id, Math.ceil(remaining / 1000), service);
      await sleep(Math.min(remaining, 1000), undefined, { signal });
    }
    signal?.throwIfAborted();
  } finally {
    onWait?.(id, undefined);
  }
}

function route(
  streams: ProviderStreams,
  config: Config,
  compactionSignals: WeakSet<AbortSignal>,
  onWait?: RetryWaitHandler,
): ProviderStreams {
  const wrap =
    (stream: ProviderStreams["streamSimple"]): ProviderStreams["streamSimple"] =>
    (selected, context, options) => {
      // A resumed selection must not send the current key to an old endpoint.
      const model = { ...selected, baseUrl: endpoint(config.baseUrl, selected.api) };
      const { metadataId, prefix, backend, authType } = modelRoute(model.id);
      const google = (prefix || backend) && model.api === "google-generative-ai";
      const managementKey =
        options?.env?.CLIPROXYAPI_MANAGEMENT_KEY ?? process.env.CLIPROXYAPI_MANAGEMENT_KEY ?? "";
      const liveClaude =
        model.api === "anthropic-messages" && !backend && authType !== "api-key" && managementKey !== "";
      // Pi's cache warmer replays a request with these options. A delayed replay cannot keep a cache warm.
      const warming =
        options?.disableContinuation === true && options.maxTokens === 1 && options.maxRetries === 0;
      const adapterModel = google ? { ...model, id: metadataId } : model;
      // Google needs canonical IDs for tool turns. Swap identities to keep bare history cross-route.
      const adapterContext = google
        ? {
            ...context,
            messages: context.messages.map((message) =>
              message.role === "assistant" && message.provider === model.provider
                ? {
                    ...message,
                    model:
                      message.model === model.id
                        ? metadataId
                        : message.model === metadataId
                          ? model.id
                          : message.model,
                  }
                : message,
            ),
          }
        : context;
      const onPayload: SimpleStreamOptions["onPayload"] = async (payload) => {
        // Responses defaults omitted strictness to strict; preserve optional tool arguments.
        const adapted =
          google && isRecord(payload)
            ? { ...payload, model: model.id }
            : model.api === "openai-responses"
              ? nonStrictTools(payload)
              : payload;
        const result = await options?.onPayload?.(adapted, model);
        return result === undefined ? adapted : result;
      };
      let response: ChatResponse | undefined;
      const run = (retriedService: boolean) => {
        response = undefined;
        return stream(adapterModel, adapterContext, {
          ...options,
          fetch: async (input, init) => {
            response = undefined;
            const result = await (options?.fetch ?? globalThis.fetch)(input, init);
            const retryAt =
              result.status !== 429 &&
              (result.status === 503 || result.status === config.quota.cooldownStatusCode) &&
              !retriedService &&
              !warming &&
              result.headers.get("x-should-retry") !== "false"
                ? retryAfterAt(result.headers, Date.now())
                : undefined;
            response = { status: result.status, headers: result.headers, retryAt };
            // Only suppress adapter retries when the extension takes over the wait.
            if ((liveClaude && result.status === 429) || retryAt !== undefined) {
              const headers = new Headers(result.headers);
              headers.set("x-should-retry", "false");
              if (model.api === "google-generative-ai" && options?.maxRetries) {
                // Google's SDK drops error headers, so pass them straight to Pi's retry handler.
                void result.body?.cancel().catch(() => {});
                throw Object.assign(new Error(`CLIProxyAPI (HTTP ${result.status}): Service unavailable.`), {
                  status: result.status,
                  headers,
                });
              }
              return new Response(result.body, {
                status: result.status,
                statusText: result.statusText,
                headers,
              });
            }
            return result;
          },
          onPayload,
          onResponse: options?.onResponse ? (response) => options.onResponse?.(response, model) : undefined,
          onProviderStreamEvent: options?.onProviderStreamEvent
            ? (event) => options.onProviderStreamEvent?.(event, model)
            : undefined,
        });
      };
      return lazyStream(model, async () => ({
        async *[Symbol.asyncIterator]() {
          let waitDeadline: number | undefined;
          let retriedService = false;
          for (;;) {
            let started = false;
            let retry = false;
            for await (const event of run(retriedService)) {
              const service =
                event.type === "error" &&
                response &&
                (response.status >= 500 || response.retryAt !== undefined)
                  ? serverFailure(response, event.error.errorMessage ?? "", model.id)
                  : undefined;
              if (event.type === "error" && event.reason === "error" && !started && !warming) {
                const resetAt =
                  (!retriedService && service?.retryAt) || quotaRetryAt(event.error.errorMessage, response);
                const failure = quotaError(event.error.errorMessage);
                const upstream =
                  failure?.provider ??
                  (typeof failure?.message === "string"
                    ? /via provider ([\w-]+)/.exec(failure.message)?.[1]
                    : undefined);
                const checkClaude =
                  liveClaude &&
                  (upstream === undefined || upstream === "claude") &&
                  (isQuotaFailure(failure, response?.status) ||
                    // Claude rewrites the error type for custom cooldowns but keeps this retry hint.
                    (response?.retryAt !== undefined &&
                      response.status === config.quota.cooldownStatusCode &&
                      typeof failure?.message === "string" &&
                      /\(retry after (?:\d+h)?(?:\d+m)?\d+s\)$/.test(failure.message)));
                if ((checkClaude || resetAt) && !options?.signal?.aborted) {
                  waitDeadline ??= Date.now() + 7 * 86400000 + 1000;
                  try {
                    let waited = false;
                    if (checkClaude) {
                      waited = await waitForClaudeQuota(
                        config,
                        managementKey,
                        model.id,
                        waitDeadline,
                        options?.signal,
                        onWait,
                        typeof failure?.message === "string" &&
                          /would exceed your account's rate limit/i.test(failure.message),
                      );
                    }
                    // Live quota may recover before the proxy reopens the route.
                    if (!waited || service?.retryAt !== undefined) {
                      if (!resetAt) {
                        yield event;
                        return;
                      }
                      if (resetAt > waitDeadline)
                        throw new Error("The seven-day waiting deadline was reached.");
                      await waitForRetry(resetAt, options?.signal, onWait, service);
                    }
                    if (service) retriedService = true;
                    if (Date.now() >= waitDeadline)
                      throw new Error("The seven-day waiting deadline was reached.");
                  } catch (error) {
                    const reason = options?.signal?.aborted ? ("aborted" as const) : ("error" as const);
                    yield {
                      type: "error" as const,
                      reason,
                      error: {
                        ...event.error,
                        model: model.id,
                        stopReason: reason,
                        errorMessage:
                          reason === "aborted"
                            ? "Request was aborted while waiting to retry."
                            : `CLIProxyAPI ${service ? "service" : "quota"} wait stopped. ${error instanceof Error ? error.message : "Could not verify the retry time."}`,
                      },
                    };
                    return;
                  }
                  retry = true;
                  break;
                }
              }
              started = true;
              if (event.type === "error" && service?.html)
                yield { ...event, error: { ...event.error, model: model.id, errorMessage: service.summary } };
              else if (!google) yield event;
              else if (event.type === "done")
                yield { ...event, message: { ...event.message, model: model.id } };
              else if (event.type === "error") yield { ...event, error: { ...event.error, model: model.id } };
              else yield { ...event, partial: { ...event.partial, model: model.id } };
            }
            if (!retry) return;
          }
        },
      }));
    };
  return {
    stream: wrap(streams.stream),
    streamSimple: withCompactionRecovery(wrap(streams.streamSimple), compactionSignals),
  };
}

export function createCliproxyProvider(
  config: Config,
  known: readonly Model<Api>[] | (() => readonly Model<Api>[]) = builtinCatalog,
  onWait?: RetryWaitHandler,
  compactionSignals = new WeakSet<AbortSignal>(),
) {
  const metadata = typeof known === "function" ? known : () => known;
  let skipped: string[] = [];
  const standardAuth = envApiKeyAuth("CLIProxyAPI API key", ["CLIPROXYAPI_API_KEY"]);
  const scope = createHash("sha256")
    .update(JSON.stringify([9, { baseUrl: config.baseUrl, aliases: config.aliases }]))
    .digest("hex");
  const provider = createProvider<CpaApi>({
    id: PROVIDER_ID,
    name: "CLIProxyAPI",
    baseUrl: config.baseUrl,
    auth: {
      apiKey: {
        ...standardAuth,
        async login(interaction) {
          const credential = await standardAuth.login?.(interaction);
          if (!credential?.key) throw new Error("CLIProxyAPI requires an API key.");
          validateKey(credential.key);
          await discover(config, credential.key, interaction.signal, metadata());
          return credential;
        },
        async resolve(input) {
          const result = await standardAuth.resolve(input);
          if (!result?.auth.apiKey) return undefined;
          const key = validateKey(result.auth.apiKey);
          return { ...result, auth: { apiKey: key, headers: { Authorization: `Bearer ${key}` } } };
        },
      },
    },
    models: [],
    async fetchModels(context) {
      if (context.credential?.type !== "api_key" || !context.credential.key) {
        throw new Error("Use /login cliproxyapi or set CLIPROXYAPI_API_KEY before refreshing.");
      }
      const payload = await fetchCatalog(config, context.credential.key, context.signal);
      const chat = mapCatalog(payload, config, metadata());
      await applyResponsesCapabilities(chat.models, config, context.credential.key, context.signal);
      skipped = chat.skipped;
      return [...chat.models, ...mapImageModels(payload, config)];
    },
    images: {
      [IMAGE_API]: {
        generateImages: (model, context, options) => generateNativeImages(config, model, context, options),
      },
    },
    api: {
      "anthropic-messages": route(anthropicMessagesApi(), config, compactionSignals, onWait),
      "openai-responses": route(openAIResponsesApi(), config, compactionSignals, onWait),
      "openai-completions": route(openAICompletionsApi(), config, compactionSignals, onWait),
      "google-generative-ai": route(googleGenerativeAIApi(), config, compactionSignals, onWait),
    },
  });
  const refresh = provider.refreshModels;
  return {
    ...provider,
    // Chat IDs without Pi metadata from the latest network refresh, for diagnostics.
    skippedModels: () => skipped,
    async refreshModels(context: RefreshModelsContext) {
      await refresh?.({
        ...context,
        // Pi owns storage and publication; the validator isolates endpoint/config changes.
        stored: context.stored?.etag === scope ? context.stored : { models: [] },
        publish: (publication) =>
          context.publish({
            ...publication,
            persist: publication.persist ? { ...publication.persist, etag: scope } : publication.persist,
          }),
      });
    },
  };
}
