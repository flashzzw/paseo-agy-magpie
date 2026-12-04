# Antigravity · Magpie

Adds a Paseo provider, "Antigravity · Magpie", that runs the Antigravity CLI in ACP mode and serves its models through a Magpie gateway. It is a separate provider, so it does not modify Paseo's built-in Antigravity entry.

## How it works

The plugin bundles a small Python adapter. On each session or model-catalog request it writes the current settings into a private file and starts `agy acp` behind a local HTTP bridge. The bridge rewrites Gemini requests to the configured Magpie gateway, injects the selected reasoning level, keeps the client connection alive with SSE heartbeats while the gateway is slow, and forwards upstream errors unchanged. On session open it can merge a `magpie-web-search` MCP server into the MCP servers Paseo supplies.

The model catalog is the intersection of the gateway's `/v1/models` list and the models selected for AGY in `magpie-settings.json`. Each model keeps its full routed ID and exposes the gateway's reasoning levels.

## Setup

- Paseo 0.18.2 or newer.
- The Antigravity CLI, able to run `agy acp`.
- Python 3.10 or newer on the host.
- A reachable Magpie gateway and its `/v1/models` endpoint.
- A Magpie gateway key stored in a file; the plugin records only the file path.
- An AGY `magpie-settings.json` listing the models to expose.

Settings cover the gateway URL, the key file path, the AGY settings file, the AGY and Python executables, the AGY profile and app-data directories, the upstream timeout, and the heartbeat interval. Absolute paths and home-relative paths are both accepted; empty values fall back to platform defaults for Linux and Windows.

## Capabilities and data access

- The plugin registers one ACP provider. Model and reasoning selection, sessions, prompts, permissions, cancellation, and persistence are handled by Paseo's ACP integration.
- Prompts and tool results requested through a session are sent to the configured Magpie gateway. The plugin sends nothing to other destinations.
- The gateway key is read from the configured file at request time and is not stored in plugin settings, source, logs, or conversation text.
- The generated adapter configuration is written to the plugin's private data directory with owner-only permissions.
- The adapter writes operational logs to the daemon's standard error stream without recording keys, prompts, or response bodies.

## Limitations

- The provider starts its own adapter process and does not support ACP launch wraps.
- The plugin relies on the gateway's availability, quota, and billing; it is not affiliated with the gateway operator.
- Behavior is verified against Paseo 0.18.2 and a current Antigravity CLI; later versions of the CLI may change the streaming error format or heartbeat behavior.

Setup steps and commands are documented in the README.
