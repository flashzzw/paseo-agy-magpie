---
status: accepted
date: 2026-12-07
---

# Adapter Boundary, Pure Node 24 Runtime, and Stable Shim Entrypoints

## Context

In v0.2.0, `paseo-agy-magpie` bundled a Python 3.10+ ACP adapter, queried Magpie's `GET /v1/models` synchronously on every `agy acp` launch, maintained a 60-second background `CatalogWatcher`, connected back to the local Paseo daemon via `@getpaseo/client` + `ws`, and rendered a full model catalog browser in its settings UI.

With `paseo-model-sync` v0.5.0 (see `paseo-model-sync` ADR-0005), Paseo gained a unified dual-track model catalog control plane where `antigravity` defaults to `discovery-refresh` and watches both `~/.gemini/antigravity-cli/magpie-settings.json` and `<paseoHome>/plugin-data/agy-magpie/adapter.json`. Meanwhile, `paseo-agy-any` demonstrated that a zero-dependency pure Node 24 TypeScript runtime eliminates host `npm` and Python prerequisites.

## Decisions

1. **Strict Three-Plugin Boundary**
   - `paseo-agy-magpie` owns **only** built-in `agents.providers.antigravity.command` lifecycle (takeover, first-time backup, external-override protection, three-mode restore) and the AGY ↔ Magpie protocol bridge (SSE keepalive, SSE/JSON normalization, AGY truncated error frames, upstream cancellation, Gemini `contents` sanitization, per-turn `magpie_thinking_level` injection, `magpie-web-search` MCP merging, profile isolation).
   - Non-streaming conversion stays on the Magpie Gateway side (unlike `paseo-agy-any`, which connects directly to AnyRouter).
   - `paseo-agy-magpie` **never** writes `providers.antigravity.models` and does not schedule periodic model catalog refreshes. Model browsing, watch triggers, static override cleanup, and discovery refresh scheduling belong to `paseo-model-sync` v0.5.0+.
   - When `providers.antigravity.models` has a non-empty static override, `paseo-agy-magpie` reports it read-only (`staticModelsOverride: true`) and directs the user to clear it in Model Sync.

2. **D1 · Local-First Model Loading & Bounded Gateway Label Cache on `agy acp` Startup**
   - `agy acp` in local gateway mode requires `AGY_LLM_GATEWAY_MODELS` at spawn time and per-model thinking `levels` for ACP `magpie_thinking_level` injection.
   - `adapter/catalog.ts` (`loadLocalCatalog` / `loadCatalogWithLabelCache`) reads the model list and thinking presets exclusively from local `magpie-settings.json`. Display names prefer explicit local `label` entries, then fall back to a gateway-scoped local cache (`<paseoHome>/plugin-data/agy-magpie/model-labels.json`, `0600` atomic write, preferring `magpie_label` > `display_name` > `name`), and finally to the raw `modelId`.
   - When all models have explicit local labels or hit `model-labels.json`, startup makes zero blocking network requests (stale caches past TTL trigger an abortable, socket-unref'd background refresh). Only a cache miss triggers a bounded 800 ms `GET <gatewayUrl>/v1/models` backfill that persists on success and falls back silently on timeout or outage, so transient gateway outages never prevent `agy acp` from starting.
   - Live `GET <gatewayUrl>/v1/models` reachability and auth checks remain available on demand via `--check-gateway` during Settings **Preflight** diagnostics (updating `model-labels.json` only when checking saved settings, never when checking unsaved drafts).

3. **D2 · Stable Entrypoint Shims and Zero Production Dependencies**
   - `materializeAdapter` writes versioned files into `<paseoHome>/plugin-data/agy-magpie/runtime/<digest>/` (retaining one historical digest for running sessions), writes `<paseoHome>/plugin-data/agy-magpie/package.json` (`{"type":"module"}`), and atomically updates stable shims `<paseoHome>/plugin-data/agy-magpie/launch.ts` and `search-policy.ts`.
   - `antigravity.command` points to the stable `launch.ts` shim, so plugin upgrades atomically refresh the shim without mutating `~/.paseo/config.json` in the background (and changing `launch.ts` invalidates Paseo's `statSignature` version cache automatically).
   - `isOwnManagedCommand` recognizes both the new stable `launch.ts` command and legacy v0.2.0 `runtime/<digest>/launch.py` commands so existing users transition smoothly via `mode: "outdated"` without false `external_override` alarms.
   - Removing `CatalogWatcher` and background `config.json` mutation eliminates `withLocalPaseo`, `@getpaseo/client`, `ws`, and the `paseo-plugin.json` `build` step. All config mutations run inside RPC handlers via Paseo's injected `{ paseo }` API, while settings changes sync local `adapter.json` directly (triggering `paseo-model-sync`'s file watcher).

4. **D3 · Stable `search-policy.ts` Hook Path with Settings Guidance**
   - The `PreToolUse` hook (`search-policy.ts`) is materialized at the stable path `<paseoHome>/plugin-data/agy-magpie/search-policy.ts` so digest pruning never breaks configured hooks.
   - The Settings screen exposes the path and copyable `--install` command without automatically editing user hook files under `~/.gemini/antigravity-cli`.

5. **D4 · Pure Node 24 TypeScript Adapter Runtime**
   - The entire adapter (`config.ts`, `catalog.ts`, `gemini.ts`, `proxy.ts`, `acp.ts`, `launch.ts`, `search-policy.ts`) is implemented in erasable Node 24 TypeScript using only `node:*` built-in modules, removing the Python 3.10+ prerequisite.
   - Settings schema migrates v1 → v2 automatically (`pythonBinary` → `nodeBinary`, reusing `process.execPath` on standalone Node daemons or probing for a standalone Node 24+ binary on Electron desktop hosts without falling back to `Paseo.exe`, and dropping `autoRefreshEnabled` and `refreshIntervalSeconds`).

## Consequences

- Installing `paseo-agy-magpie` from Git requires neither `npm` nor `python3` on the daemon host—only Paseo (`>=0.18.2`, running Node 24) and `agy`.
- Adapter modules are type-checked directly by `tsc --noEmit` and tested alongside server code in `vitest`, while still embedded via `server/adapter-source.ts` so bundled plugin execution remains self-contained.
- The plugin server uses the MCP root lookup exported by `server/adapter-source.ts`. The generator includes the same `adapter/mcp-root.ts` implementation in the standalone runtime and in the server module so Paseo can compile the plugin within its runtime directory boundaries.
