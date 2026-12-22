export const PROVIDER_ID = "cliproxyapi";
const DEFAULT_BASE_URL = "http://localhost:8317";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isModelId(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,256}$/.test(value);
}

export function validateKey(key: string) {
  if (!/^[!-~]{1,4096}$/.test(key)) {
    throw new Error("CLIProxyAPI requires a non-empty API key without whitespace or control characters.");
  }
  return key;
}

export function deadline(signal: AbortSignal | undefined, milliseconds: number) {
  return AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(milliseconds)]);
}

// Fetch and Node web-stream readers both satisfy this shape.
export type StreamReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
};

// Throws on a body over maxBytes or invalid JSON. The caller cancels the reader and reports the failure.
export async function readJson(reader: StreamReader, maxBytes: number) {
  const chunks: Uint8Array[] = [];
  for (let size = 0; ; ) {
    const chunk = await reader.read();
    if (chunk.done || !chunk.value) break;
    size += chunk.value.byteLength;
    if (size > maxBytes) throw new Error("Response too large.");
    chunks.push(chunk.value);
  }
  const value: unknown = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  return value;
}

export function normalizeBaseUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("CLIProxyAPI baseUrl must be an absolute HTTP(S) URL.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("CLIProxyAPI requires HTTPS except on loopback addresses.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("CLIProxyAPI baseUrl must not contain credentials, a query, or a fragment.");
  }
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/(?:v1|v1beta)$/, "");
  return url.href.replace(/\/+$/, "");
}

export function parseConfig(value: unknown, baseUrlOverride?: string) {
  if (!isRecord(value) || Object.keys(value).some((key) => !["baseUrl", "aliases", "quota"].includes(key))) {
    throw new Error("pi-cliproxyapi.json accepts only baseUrl, aliases, and quota.");
  }
  if (value.baseUrl !== undefined && typeof value.baseUrl !== "string") {
    throw new Error("CLIProxyAPI baseUrl must be a string.");
  }
  const quota = value.quota === undefined ? {} : value.quota;
  if (
    !isRecord(quota) ||
    Object.keys(quota).some((key) => key !== "waitForWeeklyReset" && key !== "cooldownStatusCode") ||
    (quota.waitForWeeklyReset !== undefined && typeof quota.waitForWeeklyReset !== "boolean")
  ) {
    throw new Error("CLIProxyAPI quota accepts only waitForWeeklyReset (boolean) and cooldownStatusCode.");
  }
  const cooldownStatusCode = quota.cooldownStatusCode === undefined ? 529 : quota.cooldownStatusCode;
  if (
    typeof cooldownStatusCode !== "number" ||
    !Number.isInteger(cooldownStatusCode) ||
    cooldownStatusCode < 400 ||
    cooldownStatusCode > 599
  ) {
    throw new Error("CLIProxyAPI quota.cooldownStatusCode must be an integer from 400 to 599.");
  }
  const rawAliases = value.aliases === undefined ? {} : value.aliases;
  if (!isRecord(rawAliases)) throw new Error("CLIProxyAPI aliases must be an object.");
  const aliases = Object.fromEntries(
    Object.entries(rawAliases).map(([id, reference]) => {
      if (!isModelId(id) || typeof reference !== "string") {
        throw new Error("CLIProxyAPI aliases must map model IDs to provider/model references.");
      }
      const separator = reference.indexOf("/");
      const provider = reference.slice(0, separator);
      if (
        separator < 1 ||
        !isModelId(reference.slice(separator + 1)) ||
        !["anthropic", "openai", "openai-codex", "google", "xai"].includes(provider)
      ) {
        throw new Error(
          "CLIProxyAPI aliases require an anthropic, openai, openai-codex, google, or xai reference.",
        );
      }
      return [id, reference] as const;
    }),
  );
  return {
    // An empty environment variable counts as unset, like an empty CLIPROXYAPI_API_KEY.
    baseUrl: normalizeBaseUrl(baseUrlOverride || (value.baseUrl ?? DEFAULT_BASE_URL)),
    aliases,
    quota: { waitForWeeklyReset: quota.waitForWeeklyReset ?? false, cooldownStatusCode },
  };
}

export type Config = ReturnType<typeof parseConfig>;
