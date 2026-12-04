import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { applyRpc, PLUGIN_ID, refreshRpc, restoreRpc, statusRpc } from "./shared/rpc";
import { agyMagpieSettings } from "./shared/settings";
import { adapterFiles } from "./server/adapter-source";
import { withLocalPaseo } from "./server/connection";
import { AntigravityManager } from "./server/manager";
import { materializeAdapter } from "./server/materialize";
import { createAdapterProbe } from "./server/probe";
import { FileStateStore } from "./server/state";
import { CatalogWatcher } from "./server/watcher";

function paseoHome(): string {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

export default function contribute(server: PluginServerContext) {
  const home = paseoHome();
  const root = join(home, "plugin-data", PLUGIN_ID);
  const adapterConfigPath = join(root, "adapter.json");
  const statePath = join(root, "state.json");
  const materialized = materializeAdapter(root, adapterFiles);

  const settings = server.registerSettings(agyMagpieSettings);
  const store = new FileStateStore(statePath);
  const manager = new AntigravityManager({
    root,
    launcher: materialized.launcher,
    adapterConfigPath,
    store,
    probe: createAdapterProbe(),
    settings,
  });

  const watcher = new CatalogWatcher({
    runTick: (forceRefresh) =>
      withLocalPaseo(home, (paseo) => manager.backgroundTick(paseo, { forceRefresh })),
    onError: (error) => {
      console.error("[agy-magpie] background catalog check failed:", error instanceof Error ? error.message : String(error));
    },
  });

  const syncWatcherFromSettings = async (immediate: boolean, forceRefresh = false) => {
    const state = await settings.read();
    if (state.status !== "ready") return;
    watcher.configure(state.values, { immediate, forceRefresh });
  };

  server.handle(statusRpc, async (_input, { paseo }) => manager.status(paseo));
  server.handle(applyRpc, async (input, { paseo }) => {
    const status = await manager.apply(paseo, input);
    await syncWatcherFromSettings(false);
    return status;
  });
  server.handle(restoreRpc, async (input, { paseo }) => {
    const status = await manager.restore(paseo, input);
    watcher.configure(
      { autoRefreshEnabled: false, refreshIntervalSeconds: status.refreshIntervalSeconds },
      { immediate: false },
    );
    return status;
  });
  server.handle(refreshRpc, async (_input, { paseo }) => manager.refresh(paseo));

  const unsubscribeSettings = settings.subscribe((next) => {
    if (next.status !== "ready") return;
    const managed = store.read().managed;
    watcher.configure(next.values, { immediate: managed, forceRefresh: false });
    if (managed && !next.values.autoRefreshEnabled) {
      // Still rewrite adapter.json and update antigravity.command if pythonBinary changed.
      watcher.nudge(false);
    }
  });

  // Start background catalog sync on daemon boot when already managed;
  // even when auto-refresh is off, run one startup tick to refresh the command path after plugin upgrades.
  void syncWatcherFromSettings(store.read().managed, false)
    .then(async () => {
      const state = await settings.read();
      if (store.read().managed && state.status === "ready" && !state.values.autoRefreshEnabled) {
        watcher.nudge(false);
      }
    })
    .catch((error) => {
      console.error("[agy-magpie] initial watcher setup failed:", error instanceof Error ? error.message : String(error));
    });

  return async () => {
    unsubscribeSettings();
    await watcher.stop();
    await manager.close();
  };
}
