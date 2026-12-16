# Antigravity · Magpie

Run Paseo's built-in Antigravity provider through a Magpie gateway using a pure Node 24 TypeScript ACP adapter. The plugin manages takeover and restore of the provider command, preserving existing Antigravity sessions and built-in provider behavior. It has no production dependencies or installation build step.

## How it works

The plugin materializes its adapter under `plugin-data/agy-magpie/` in the Paseo data directory. Applying management checks the Node/AGY launch command, saves the original command once, writes the adapter configuration, updates only `agents.providers.antigravity.command`, and triggers one provider discovery refresh.

ACP startup reads the model list and thinking presets from local `magpie-settings.json`, and resolves missing display names from a gateway-scoped local cache (`plugin-data/agy-magpie/model-labels.json`, preferring `magpie_label` over `display_name` and `name`). When every model already has a local label or hits the cache, startup makes zero blocking network requests; only a cache miss triggers a bounded 800 ms `/v1/models` backfill that falls back silently to the model ID if the gateway is slow or offline. Local configuration and the key file must remain valid; generation still requires an available gateway.

The protocol bridge handles Gemini contents cleanup, per-turn thinking levels, SSE heartbeats, SSE/JSON responses, upstream errors and cancellation, profile isolation, and merging the existing `magpie-web-search` MCP entry into ACP sessions. Search supports stdio and Streamable HTTP (`url` or `serverUrl`, with headers); HTTP injection requires AGY's advertised HTTP MCP capability. Client-supplied entries with the same name take precedence. Non-streaming conversion belongs to the Magpie gateway.

Model browsing, file watching, and discovery refresh scheduling belong to Paseo / Model Sync. This plugin does not poll catalogs or write `providers.antigravity.models`. If a nonempty static override is detected, Settings directs you to clear it in Model Sync.

## Setup

- Paseo 0.18.2 or newer and a Node 24+ adapter runtime; no host npm installation step or Python runtime is required.
- Antigravity CLI with `agy acp` support.
- A Magpie gateway, a local token file, and `magpie-settings.json` with `magpie/<model ID>` base entries and optional thinking aliases.
- Optionally, `paseo-model-sync` v0.5.0+ for centralized model catalog management.

Open **Settings → Plugins → Antigravity · Magpie**, enter `gatewayUrl`, and check optional file paths, `nodeBinary`, profile settings, and timeouts. Empty `nodeBinary` reuses the daemon's Node executable on standalone Node hosts, or probes for a standalone Node 24+ binary on Electron desktop Paseo hosts (never falling back to `Paseo.exe`). **Test connection** checks configuration, local files, Node 24+/AGY startup (with `ELECTRON_RUN_AS_NODE` stripped), and gateway authentication against a temporary configuration. Its model match counts are diagnostics and do not filter the startup catalog.

Apply management when ready. The recovery controls restore the original command, restore the built-in default, or abandon management while keeping the current command. External command changes require an explicit choice before takeover. Command Center provides a shortcut to Settings.

## Upgrades and search

Stable `launch.ts` and `search-policy.ts` entrypoints forward to a content-addressed runtime. Plugin upgrades atomically update these shims without rewriting Paseo configuration in the background. One historical TypeScript runtime is retained alongside the current version. Legacy Python runtimes are not automatically pruned, preserving command and hook paths that have not yet migrated. Saved settings sync the local `adapter.json`; changing the Node executable requires reapplying the command.

v0.2 settings migrate to the Node runtime and discard obsolete Python and catalog polling settings. Existing managed Python launcher paths are recognized as outdated; reapply management to switch to the stable Node entrypoint while preserving the backup.

Settings also shows a stable search hook path and a copyable `--install` command based on the saved profile. Custom profiles use `<profileDir>/config/hooks.json`, independently of `appDataDir`; default profiles use the resolved host location. Save profile changes before copying the command. Run it on the host, using PowerShell on Windows, only if you want to deny built-in `search_web` and direct the agent to Magpie's `web_search`. Hook installation is manual and preserves other entries; old Python hooks need reinstallation.

## Data access and limits

- Configuration mutations use Paseo's injected API. The plugin does not open a separate daemon connection or read `local-credential`.
- The gateway token is loaded from `keyFile` by each adapter or preflight process; plugin settings store only its path. Restart the adapter to use a changed key.
- Adapter configuration and management state are written with `0600` file mode; Windows access follows filesystem ACLs.
- Model requests go to the configured Magpie gateway; search uses the configured MCP server.
- Restore the desired provider command before uninstalling. Plugin cleanup does not automatically revert it, and abandoning management keeps the current command.
- Gateway availability and quota remain external requirements. Local fixture tests do not replace live AGY/gateway integration checks or Windows host validation.

See the README for configuration defaults, the local model format, manual adapter commands, development checks, and the optional `adapter/tests/smoke-agy.ts` test against a real AGY executable and a local simulated gateway. These checks do not install, reload, or publish the plugin.
