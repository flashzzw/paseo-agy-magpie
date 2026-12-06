# Antigravity · Magpie

Manages Paseo's built-in Antigravity provider so `agy acp` runs against a Magpie model gateway, keeps the model catalog synchronized in the background, and lets you restore the original Antigravity configuration in one click.

## How it works

The plugin bundles a Python ACP adapter and materializes it under Paseo's private plugin data directory (`plugin-data/agy-magpie/`). When you apply settings, the plugin validates the configured Python and Antigravity CLI executables, backs up the existing `agents.providers.antigravity.command` override (if any), writes `adapter.json` with owner-only permissions, and updates `agents.providers.antigravity.command` through Paseo's configuration API without touching unrelated provider fields.

While managed mode is active, Paseo continues to run its built-in Antigravity provider—preserving existing Antigravity sessions, built-in tool call mapping, launch wraps, and session environment variables. Behind the scenes, the adapter queries Magpie's `/v1/models` endpoint, intersects it with the models enabled for AGY in `magpie-settings.json`, keeps full routed model IDs and reasoning levels, sends local SSE heartbeats while the gateway is slow, forwards upstream errors, cancels upstream requests when a turn stops, and merges `magpie-web-search` into ACP MCP servers.

When background auto-refresh is enabled, the plugin periodically probes the adapter's catalog snapshot and calls Paseo's local daemon API to refresh the built-in `antigravity` provider whenever the snapshot changes or a prior refresh needs retry.

## Setup

- Paseo 0.18.2 or newer, with `npm` available on the daemon host for preparation dependencies (`@getpaseo/client` and `ws`).
- The Antigravity CLI, able to run `agy acp`.
- Python 3.10 or newer on the host (standard library only).
- A reachable Magpie gateway and its `/v1/models` endpoint.
- A Magpie gateway key stored in a local file; the plugin stores only the file path.
- An AGY `magpie-settings.json` listing the models to expose.

In **Settings → Plugins → Antigravity · Magpie**, enter `gatewayUrl` and adjust optional paths (`keyFile`, `settingsFile`, `agyBinary`, `pythonBinary`, `profileDir`, `appDataDir`), timeouts, and auto-refresh interval. Empty path values show and fall back to the resolved host platform defaults. Use **Test connection** to run a four-step preflight check against your draft or saved configuration without changing `adapter.json`, apply management when ready, or restore the backed-up command, built-in default, or abandon management at any time. Command Center shortcuts are also available to open settings or refresh the model catalog.

## Capabilities and data access

- Modifies `agents.providers.antigravity.command` only when you explicitly apply managed mode, or when updating its own materialized adapter path after a plugin upgrade. External edits to `antigravity.command` are detected and are not overwritten automatically.
- One-click restore reverts `antigravity.command` to the captured pre-plugin command (or removes the override so Paseo runs its default `agy acp`) while preserving other `antigravity` settings and metadata generation entries.
- Background refresh connects only to the local Paseo daemon identified by `PASEO_HOME/paseo.pid` and `local-credential`, verifying the daemon's `serverId`.
- Prompts and tool results from Antigravity sessions are sent to the configured Magpie gateway URL; the plugin sends nothing to other remote hosts.
- The gateway key is read from `keyFile` at request time and is never written into plugin settings, `state.json`, source files, or error messages.
- Generated adapter configuration (`adapter.json`) and management state (`state.json`) are stored under `plugin-data/agy-magpie/` with owner-only (`0600`) permissions.

## Limitations

- Removing the plugin does not automatically revert `agents.providers.antigravity.command` because daemon restarts and plugin reloads share the same cleanup lifecycle; use the Restore action before removing the plugin.
- Availability, quota, and billing depend on your Magpie gateway operator.
- Verified against Paseo 0.18.2 and a current Antigravity CLI; future CLI updates may change streaming error formats or heartbeat behavior.

Development commands and manual deployment instructions are documented in the README.
