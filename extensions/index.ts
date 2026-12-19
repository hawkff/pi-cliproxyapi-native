import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { PROVIDER_ID, parseConfig } from "../src/config.ts";
import { registerMediaTools } from "../src/media.ts";
import { registerModelPicker } from "../src/picker.ts";
import { createCliproxyProvider, metadataCatalog } from "../src/provider.ts";
import { registerAutoRetry } from "../src/retry.ts";

export default async function (pi: ExtensionAPI) {
  let contents = "{}";
  try {
    contents = await readFile(join(getAgentDir(), "pi-cliproxyapi.json"), "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw new Error("Cannot read pi-cliproxyapi.json.");
    }
  }
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
  } catch {
    throw new Error("pi-cliproxyapi.json must contain valid JSON.");
  }
  const config = parseConfig(raw, process.env.CLIPROXYAPI_BASE_URL);
  const compactionSignals = new WeakSet<AbortSignal>();
  pi.on("session_before_compact", (event) => {
    compactionSignals.add(event.signal);
  });
  let context: ExtensionContext | undefined;
  const waits = new Map<symbol, { seconds: number; label: string }>();
  pi.on("session_start", (_event, ctx) => {
    context = ctx;
  });
  pi.on("session_shutdown", () => {
    context?.ui.setStatus("cliproxyapi-quota", undefined);
    context = undefined;
    waits.clear();
  });
  const provider = createCliproxyProvider(
    config,
    // Session context exposes Pi's refreshed catalogs, including models newer than its bundled data.
    () => metadataCatalog(context && ((id) => context?.modelRegistry.getProvider(id)?.getModels())),
    (id, seconds, service) => {
      if (!context) return;
      if (seconds === undefined) waits.delete(id);
      else {
        if (!waits.has(id)) {
          const reason = service?.summary ?? "CLIProxyAPI quota limit.";
          const message = `${reason} Retrying at ${new Date(Date.now() + seconds * 1000).toLocaleString()}. Cancel the current request to stop waiting.`;
          if (context.mode === "print" || context.mode === "json") process.stderr.write(`${message}\n`);
          else context.ui.notify(message, "warning");
        }
        waits.set(id, { seconds, label: service ? `HTTP ${service.status}` : "quota" });
      }
      const [next] = [...waits.values()].sort((a, b) => a.seconds - b.seconds);
      const remaining = next?.seconds ?? 0;
      context.ui.setStatus(
        "cliproxyapi-quota",
        next
          ? `CLIProxyAPI ${next.label}: retry in ${Math.floor(remaining / 3600)}h ${Math.floor(remaining / 60) % 60}m ${remaining % 60}s`
          : undefined,
      );
    },
    compactionSignals,
  );
  pi.registerProvider(provider);
  registerAutoRetry(pi);
  registerMediaTools(pi, config);
  registerModelPicker(pi, config);
  pi.registerCommand("cliproxyapi-refresh", {
    description: "Refresh the CLIProxyAPI model catalog",
    async handler(args, ctx) {
      if (args.trim()) {
        ctx.ui.notify("Usage: /cliproxyapi-refresh", "error");
        return;
      }
      if (ctx.modelRegistry.getProviderAuthStatus(PROVIDER_ID).configured === false) {
        ctx.ui.notify("Use /login cliproxyapi or set CLIPROXYAPI_API_KEY before refreshing.", "warning");
        return;
      }
      const result = await ctx.modelRegistry.refresh({
        providers: [PROVIDER_ID],
        force: true,
        signal: AbortSignal.timeout(15000),
      });
      const error = result.errors.get(PROVIDER_ID);
      if (error || result.aborted) {
        ctx.ui.notify(error?.message ?? "CLIProxyAPI refresh timed out.", "error");
        return;
      }
      const count = ctx.modelRegistry.getAll().filter((model) => model.provider === PROVIDER_ID).length;
      const images = ctx.modelRegistry.getModelsOfType("image", PROVIDER_ID).length;
      const skipped = provider.skippedModels();
      const listed = [
        ...skipped.slice(0, 20),
        ...(skipped.length > 20 ? [`${skipped.length - 20} more`] : []),
      ];
      ctx.ui.notify(
        `CLIProxyAPI: ${count} chat models, ${images} image models.${listed.length ? ` Not registered (missing or ambiguous Pi metadata): ${listed.join(", ")}.` : ""}`,
        "info",
      );
    },
  });
}
