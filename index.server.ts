import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { applyRpc, preflightRpc, restoreRpc, statusRpc, statusSubscription } from "./shared/rpc";
import { agyMagpieSettings } from "./shared/settings";
import { adapterFiles } from "./server/adapter-source";
import { sanitizeErrorMessage } from "./server/error-utils";
import { AntigravityManager } from "./server/manager";
import { materializeAdapter } from "./server/materialize";
import { createPluginPaths } from "./server/paths";
import { createAdapterProbe, type AdapterProbe } from "./server/probe";
import { FileStateStore } from "./server/state";

const SETTINGS_SYNC_DELAY_MS = 250;

type PluginServerDeps = {
  home?: string;
  probe?: AdapterProbe;
};

export function createPluginServer(server: PluginServerContext, deps: PluginServerDeps = {}) {
  const home = deps.home ?? (process.env.PASEO_HOME || join(homedir(), ".paseo"));
  const paths = createPluginPaths(home);
  const { launcher } = materializeAdapter(paths, adapterFiles);
  const settings = server.registerSettings(agyMagpieSettings);
  const store = new FileStateStore(paths.statePath);
  const manager = new AntigravityManager({
    paths,
    launcher,
    store,
    settings,
    probe: deps.probe ?? createAdapterProbe(),
  });

  let stopped = false;
  let settingsTimer: ReturnType<typeof setTimeout> | undefined;

  function cancelSettingsTimer(): void {
    if (settingsTimer !== undefined) clearTimeout(settingsTimer);
    settingsTimer = undefined;
  }

  function isHandledRevision(revision: string): boolean {
    return revision === manager.appliedSettingsRevision || revision === manager.rejectedSettingsRevision;
  }

  function scheduleAdapterConfigSync(): void {
    cancelSettingsTimer();
    if (stopped) return;
    settingsTimer = setTimeout(() => {
      settingsTimer = undefined;
      if (stopped) return;
      void manager.syncManagedAdapterConfig().catch((error) => {
        console.error("[agy-magpie] adapter.json sync failed:", sanitizeErrorMessage(error));
      });
    }, SETTINGS_SYNC_DELAY_MS);
  }

  server.handle(statusRpc, (_input, { paseo }) => manager.status(paseo));
  server.handle(applyRpc, (input, { paseo }) => manager.apply(paseo, input));
  server.handle(restoreRpc, (input, { paseo }) => manager.restore(paseo, input));
  server.handle(preflightRpc, (input) => manager.preflight(input));
  server.handle(statusSubscription, (_input, { push, signal }) => {
    if (signal.aborted) return;
    const unsubscribe = manager.subscribeStatus((status) => {
      void push(status).catch(() => undefined);
    });
    signal.addEventListener("abort", unsubscribe, { once: true });
  });

  const unsubscribeSettings = settings.subscribe((next) => {
    if (stopped || isHandledRevision(next.revision)) return;
    scheduleAdapterConfigSync();
  });

  // Ensure existing managed adapter.json picks up newly added fields (e.g. labelsCacheFile) after plugin upgrades.
  scheduleAdapterConfigSync();

  return async () => {
    stopped = true;
    cancelSettingsTimer();
    await Promise.all([manager.close(), unsubscribeSettings()]);
  };
}

export default function contribute(server: PluginServerContext) {
  return createPluginServer(server);
}
