# Changelog

For releases before 0.3.6, see the [GitHub releases](https://github.com/hawkff/pi-cliproxyapi-native/releases).

## [0.3.21] - 2026-12-28

- `/cli:model` now marks two Gemini image previews as retired if the proxy
  still lists them. For `gemini-3.1-flash-image-preview`, choose
  `gemini-nano-banana-3`. For `gemini-3-pro-image-preview`, choose
  `gemini-3-pro-image`. The extension never switches to a replacement on its own.
- The extension targets Pi 1.12.0 and CLIProxyAPI 8.1.40.
- Updated the development lockfile to `semver` 7.8.6 and `ws` 8.23.4 to fix two
  denial-of-service advisories. The extension doesn't bundle either package.

## [0.3.20] - 2026-12-22

- The extension targets Pi 1.11.0 and CLIProxyAPI 8.1.36. Pi 1.11.0 adds
  metadata for Claude Opus 5.6, Claude Sonnet 5.6, and Gemini Helium, so they
  register without an alias when your proxy lists them.
- Live Claude quota requests use Claude Code 2.1.354, the default in
  CLIProxyAPI 8.1.36.
- An empty `CLIPROXYAPI_BASE_URL` now counts as unset. Before, it stopped the
  extension from loading.

## [0.3.19] - 2026-12-19

- Chat and compaction now wait for `Retry-After` on HTTP 529. If your proxy uses
  a different cooldown code, set `quota.cooldownStatusCode` to match it.
  HTTP 429 and 503 still work as before.
- Pi sends mid-conversation thinking effort updates on `api/` routes only when
  the proxy confirms support. Otherwise Pi sets the effort on the request.
  Refresh the catalog online once before using offline mode.
- Live Claude quota requests use Claude Code 2.1.351, the default in
  CLIProxyAPI 8.1.31.

## [0.3.18] - 2026-12-15

- When CLIProxyAPI returns HTTP 503 with `Retry-After`, chat and compaction
  requests wait and retry once before Pi spends a retry. The countdown stops
  when you cancel. If the proxy reports `auth_unavailable` with an upstream
  HTML error page but no retry time, the extension waits one minute.
- Gateway errors now show a short explanation instead of the HTML page.

## [0.3.17] - 2026-12-14

- Copilot chat models now appear under the IDs CLIProxyAPI advertises, such as
  `copilot/mai-code-2` and `oauth/copilot/claude-sonnet-5.5`. Requests keep the
  full ID. Older proxies that list bare Copilot IDs still work.
- CLIProxyAPI 8.1.26 and later can report that a route lacks native OpenAI
  grammar support. Pi then sends tools such as codemode as functions on that
  route. Other routes keep their existing settings.
- The extension targets Pi 1.10.0 and CLIProxyAPI 8.1.27. Refresh the catalog
  once online before using offline mode after this update.

## [0.3.16] - 2026-12-12

- Google's `gemini-nano-banana-3` registers as the Nano Banana 3 image model, with its `vertex/` and `antigravity/` routes. CLIProxyAPI 8.1.21 added the ID, and discovery skipped it. It takes Nano Banana 2's aspect ratios, including `1:8` and `8:1`, at `1K`, `2K`, and `4K`. The extension leaves out `8K`: its 67-megapixel images exceed the 32 MiB image response limit.
- The extension targets Pi 1.10.0 and CLIProxyAPI 8.1.23. Pi 1.10.0 bundles metadata for `gpt-6.3-astra`, so CLIProxyAPI's Codex and `api/` routes for it register without an alias. Pi 1.10.0 drops GitHub Copilot's `kimi-k3` metadata, so the Copilot `kimi-k3` that CLIProxyAPI still lists stays unregistered until you add an alias.

## [0.3.15] - 2026-12-10

- The extension targets Pi 1.9.0 and CLIProxyAPI 8.1.20. The code is unchanged, so Pi 1.7.0 and later keep working.
- CLIProxyAPI 8.1.15 added the `cloak.cache-ttl` setting. Its default keeps OAuth Claude caches for an hour, which matches the lifetime the extension reports. If the proxy sets it to `5m`, Claude caches under Pi's default short retention expire after five minutes, but Pi still assumes an hour and won't refresh them before they expire. Set `promptCache.short` to 300 for those IDs through `modelOverrides` in Pi's `models.json`.

## [0.3.14] - 2026-11-27

- Pi image calls to OpenAI image models turn `aspectRatio` and `size` into an exact pixel size instead of failing. The ratio stays exact in multiples of 16, and the tier sets a pixel budget as it does on Gemini: `1K` is about one megapixel, so `16:9` becomes `1280x720`, `16:9` at `4K` becomes `3840x2160`, and a square `4K` stops at OpenAI's 8.3-megapixel cap with `2880x2880`. A ratio alone uses `1K`, and a tier alone makes a square image. Ratios above 3:1, sizes OpenAI's limits can't hold exactly, and pixel sizes such as `1024x1536` fail before the request. GPT Image 1.5 accepts only its `1:1`, `3:2`, and `2:3` presets at `1K`. Edits need an `aspectRatio` with `size`, so a tier alone can't reshape the input.
- OpenAI image payloads leave out unset fields, so defaults that a payload hook places before its spread survive.

## [0.3.13] - 2026-11-27

- Pi image calls, such as codemode's `models.generateImages()`, honor Pi 1.7's `aspectRatio` and `size` options. Google and xAI image models check them against their `aspect_ratio` and `resolution` controls, and the tier's letter case doesn't matter, so `2K` reaches xAI as `2k`. OpenAI image models reject both, because their size sets the ratio. Before, the extension dropped both options and used the backend defaults.
- The extension targets Pi 1.7.0 and CLIProxyAPI 8.1.8.

## [0.3.12] - 2026-11-26

- Copilot models from CLIProxyAPI 8.1's GitHub Copilot provider register with Pi's `github-copilot` metadata, so they get Copilot's context and output limits. Before, discovery skipped Copilot-only IDs such as `claude-sonnet-5.5`, `kimi-k3`, and `mai-code-2`, and gave shared IDs such as `gpt-6.2-sol` the OpenAI limits. Other owners never resolve to Copilot metadata, so Antigravity's `gemini-4-argon` keeps its Google metadata.
- Copilot's Claude models keep Pi's five-minute cache refreshes. The one-hour cache lifetime applies only to CLIProxyAPI's own Claude routes.
- Pi 1.6.1 bundles Gemini 4 Carbon, Hydrogen, and Neon metadata, so their Antigravity IDs no longer need Pi's pi.dev catalog.
- The extension targets Pi 1.6.1 and CLIProxyAPI 8.1.4.

## [0.3.11] - 2026-11-20

- Antigravity's `gemini-4-neon-xhigh` registers with `google/gemini-4-neon` metadata. CLIProxyAPI 8.0.78 added the ID, and discovery skipped it. Pi 1.5.2 doesn't bundle Gemini 4 Neon metadata, so the ID needs Pi's pi.dev catalog, as Gemini 4 Carbon and Hydrogen do.
- The extension targets Pi 1.5.2 and CLIProxyAPI 8.0.79.

## [0.3.10] - 2026-11-15

- Antigravity's `gemini-4-hydrogen-xhigh` registers with `google/gemini-4-hydrogen` metadata, and `gemini-3.8-flash-tiered` with `google/gemini-3.8-flash` metadata. CLIProxyAPI 8.0.68 added both IDs, and discovery skipped them. Pi 1.5.2 doesn't bundle Gemini 4 Hydrogen metadata, so `gemini-4-hydrogen` and `gemini-4-hydrogen-xhigh` need Pi's pi.dev catalog, as Gemini 4 Carbon does.
- The extension targets Pi 1.5.2 and CLIProxyAPI 8.0.72.

## [0.3.9] - 2026-11-11

- Antigravity's `gemini-4-carbon-high` and `gemini-3.8-flash-high` register with `google/gemini-4-carbon` and `google/gemini-3.8-flash` metadata, as `gemini-4-argon-high` does with `google/gemini-4-argon`. Before, discovery skipped both IDs. Pi 1.5.2 doesn't bundle Gemini 4 Carbon metadata. Until a Pi release does, `gemini-4-carbon-high` needs the metadata from Pi's pi.dev catalog, which Pi downloads only while Google has credentials in Pi, such as a stored login or `GEMINI_API_KEY`.
- The extension targets Pi 1.5.2 and CLIProxyAPI 8.0.67.

## [0.3.8] - 2026-11-10

- Model discovery skips an ID it cannot use and keeps the rest of the catalog. CLIProxyAPI accepts any text as a model alias, and one ID with a space, a non-ASCII character, or more than 256 characters made discovery fail. A catalog with no usable ID still fails, so it cannot replace a working model list.
- `cliproxyapi_generate_image` creates its output directory before the request. If `.pi/` cannot be created, the call fails before anything is generated. Before, the extension generated the image and then discarded it.
- Image edits reject `data:` URLs and paths over 4096 characters as image data. Before, the file error repeated the whole value.
- Live Claude quota lookups run less often while the reset is far away. The interval grows with the remaining wait, up to ten minutes. Within 20 minutes of the reset they run every minute, as before.
- `/cli:model` reports the reason for a failure, such as the HTTP status or a rejected login. Before, most failures showed one generic message.

## [0.3.7] - 2026-11-10

- Model discovery accepts catalogs where a provider's name is empty or contains spaces. CLIProxyAPI reports the configured name of an OpenAI-compatible provider as `owned_by`, and one such entry made login, `/cliproxyapi-refresh`, `/cli:model`, and the media tools fail.
- Image edits accept JPEG files with data after the end marker, such as Samsung camera photos and motion photos. Before, the extension rejected them as unsupported images.
- `cliproxyapi_generate_image` accepts `n: 1` and `partial_images: 0` on Google and xAI models. Both values are the defaults, and the extension rejected them there as unsupported.
- Large streamed image previews no longer freeze Pi. The extension copied the pending frame for each network chunk, so a 20 MiB preview and final image blocked Pi for over a second. Reading them now takes under 50 ms.
- Aliases accept `xai/` metadata references.
- The extension targets Pi 1.5.2 and CLIProxyAPI 8.0.64.

## [0.3.6] - 2026-11-10

- Pi's background prompt-cache refreshes skip the quota wait. Before, a refresh that hit a quota limit showed a quota countdown while Pi sat idle, then sent the whole request again after the reset.
- Claude on unprefixed, `oauth/`, `vertex/`, and `antigravity/` routes reports a one-hour cache lifetime, so Pi stops refreshing those caches every five minutes. CLIProxyAPI keeps OAuth Claude caches for an hour. `api/` routes keep Pi's five-minute refreshes.
- Claude message threads stay off. A proxy route that drops the `thread` field would send only the newest messages.
- Live Claude quota lookups send the Claude Code version that CLIProxyAPI 8.0.63 uses.
- The `/cli:model` picker reports Pi as waiting for input in terminals that show program status.
- The extension targets Pi 1.5.1 and CLIProxyAPI 8.0.63.
