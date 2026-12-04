import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { adapterFiles } from "./server/adapter-source";
import { createAdapterConnector } from "./server/connector";
import { materializeAdapter } from "./server/materialize";
import { agyMagpieSettings, type AgyMagpieSettings } from "./shared/settings";

const PROVIDER_ID = "agy-magpie";

function paseoHome(): string {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(agyMagpieSettings);
  const root = join(paseoHome(), "plugin-data", PROVIDER_ID);
  const configPath = join(root, "adapter.json");
  const materialized = materializeAdapter(root, adapterFiles);

  async function currentSettings(): Promise<AgyMagpieSettings> {
    const state = await settings.read();
    if (state.status !== "ready") {
      throw new Error(`agy-magpie settings are invalid: ${state.error}`);
    }
    return state.values;
  }

  const connector = createAdapterConnector({
    launcher: materialized.launcher,
    configPath,
    getSettings: currentSettings,
  });

  const provider = runAcpProvider({
    id: PROVIDER_ID,
    label: "Antigravity · Magpie",
    description: "Antigravity ACP driven by a Magpie model gateway",
    catalogRefresh: "on_demand",
    acpOptions: {
      perModelThinkingOptions: true,
      waitForInitialCommands: true,
      loadReplayQuietPeriodMs: 200,
    },
    connector,
  });

  server.registerProvider({
    ...provider,
    async getCatalogCacheKey() {
      // Include settings so a configuration change invalidates the cached catalog.
      try {
        const values = await currentSettings();
        const hash = createHash("sha256");
        hash.update(materialized.digest);
        hash.update("\0");
        hash.update(JSON.stringify(values));
        return hash.digest("hex");
      } catch {
        return undefined;
      }
    },
  });

  return () => {};
}
