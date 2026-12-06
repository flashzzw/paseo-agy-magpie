import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import {
  applyRpc,
  preflightRpc,
  refreshRpc,
  restoreRpc,
  statusRpc,
  statusSubscription,
  type ManagerStatus,
} from "./shared/rpc";
import { agyMagpieSettings, settingsSchema } from "./shared/settings";
import { adapterFiles } from "./server/adapter-source";
import { withLocalPaseo } from "./server/connection";
import { sanitizeErrorMessage } from "./server/error-utils";
import { AntigravityManager } from "./server/manager";
import { materializeAdapter } from "./server/materialize";
import { createPluginPaths } from "./server/paths";
import { createAdapterProbe, type AdapterProbe } from "./server/probe";
import type { PaseoControl } from "./server/provider-control";
import { FileStateStore } from "./server/state";
import { CatalogWatcher, type WatcherPolicy } from "./server/watcher";

const SETTINGS_SYNC_DELAY_MS = 250;
const DEFAULT_SETTINGS = settingsSchema.parse({});

type HostSettings = PluginSettingsState<typeof settingsSchema>;

type PluginServerDeps = {
  home?: string;
  probe?: AdapterProbe;
  connectLocal?: (
    home: string,
    work: (paseo: PaseoControl) => ReturnType<AntigravityManager["backgroundTick"]>,
  ) => ReturnType<AntigravityManager["backgroundTick"]>;
};

export function createPluginServer(server: PluginServerContext, deps: PluginServerDeps = {}) {
  const home = deps.home ?? (process.env.PASEO_HOME || join(homedir(), ".paseo"));
  const paths = createPluginPaths(home);
  const { launcher } = materializeAdapter(paths, adapterFiles);
  const settings = server.registerSettings(agyMagpieSettings);
  const store = new FileStateStore(paths.statePath);
  const manager = new AntigravityManager({ paths, launcher, store, settings, probe: deps.probe ?? createAdapterProbe() });
  const connectLocal = deps.connectLocal ?? withLocalPaseo;

  let stopped = false;
  let watcherSynced = false;
  let mutationsInFlight = 0;
  let mutationGeneration = 0;
  let pendingSettings: HostSettings | undefined;
  let settingsTimer: ReturnType<typeof setTimeout> | undefined;

  const watcher = new CatalogWatcher({
    runTick: async (forceRefresh) => {
      const generation = mutationGeneration;
      const skipped = { ran: false, refreshed: false, error: null };
      if (stopped || mutationsInFlight > 0) return skipped;

      return connectLocal(home, async (paseo) => {
        if (stopped || generation !== mutationGeneration) return skipped;
        return manager.backgroundTick(paseo, { forceRefresh });
      });
    },
    onError: (error) => console.error("[agy-magpie] background catalog check failed:", sanitizeErrorMessage(error)),
  });

  function syncWatcher(source: { status: ManagerStatus } | { settings: HostSettings }): void {
    if (stopped) return;
    let policy: WatcherPolicy;
    if ("status" in source) {
      const { managed, mode, autoRefreshEnabled, refreshIntervalSeconds } = source.status;
      policy = { managed, externallyOverridden: mode === "external_override", autoRefreshEnabled, refreshIntervalSeconds };
    } else {
      const { status, state } = store.read();
      const managed = status === "ok" && state.managed;
      const { autoRefreshEnabled, refreshIntervalSeconds } = source.settings.status === "ready"
        ? source.settings.values : DEFAULT_SETTINGS;
      // The first tick checks the live command before touching config and suspends on external edits.
      policy = { managed, externallyOverridden: false, autoRefreshEnabled, refreshIntervalSeconds };
    }

    const syncNow = "settings" in source;
    watcher.sync(policy, { immediate: syncNow, syncOnceWhenDisabled: syncNow });
    watcherSynced = true;
  }

  function cancelSettingsTimer(): void {
    if (settingsTimer !== undefined) clearTimeout(settingsTimer);
    settingsTimer = undefined;
  }

  function isHandledRevision(revision: string): boolean {
    return revision === manager.appliedSettingsRevision || revision === manager.rejectedSettingsRevision;
  }

  function scheduleSettingsSync(): void {
    cancelSettingsTimer();
    if (stopped || mutationsInFlight > 0 || !pendingSettings) return;
    settingsTimer = setTimeout(() => {
      settingsTimer = undefined;
      const next = pendingSettings;
      pendingSettings = undefined;
      if (!next || isHandledRevision(next.revision)) return;
      try {
        syncWatcher({ settings: next });
      } catch (error) {
        console.error("[agy-magpie] watcher settings sync failed:", sanitizeErrorMessage(error));
      }
    }, SETTINGS_SYNC_DELAY_MS);
  }

  const initWatcher = async () => {
    try {
      const saved = await settings.read();
      if (!watcherSynced && !pendingSettings && mutationsInFlight === 0) syncWatcher({ settings: saved });
    } catch (error) {
      console.error("[agy-magpie] initial watcher setup failed:", sanitizeErrorMessage(error));
    }
  };

  // Save and Apply uses two separate requests. Coalesce nearby notifications and
  // keep any newer revision that arrived while Apply was probing.
  const mutateWatcher = async (run: () => Promise<ManagerStatus>) => {
    mutationGeneration += 1;
    mutationsInFlight += 1;
    cancelSettingsTimer();
    try {
      const status = await run();
      syncWatcher({ status });
      return status;
    } finally {
      mutationsInFlight -= 1;
      scheduleSettingsSync();
      if (!stopped && !watcherSynced && !pendingSettings && mutationsInFlight === 0) void initWatcher();
    }
  };

  server.handle(statusRpc, (_input, { paseo }) => manager.status(paseo));
  server.handle(applyRpc, (input, { paseo }) => mutateWatcher(() => manager.apply(paseo, input)));
  server.handle(restoreRpc, (input, { paseo }) => mutateWatcher(() => manager.restore(paseo, input)));
  server.handle(refreshRpc, (_input, { paseo }) => mutateWatcher(() => manager.refresh(paseo)));
  server.handle(preflightRpc, (input) => manager.preflight(input));
  server.handle(statusSubscription, (_input, { push, signal }) => {
    if (signal.aborted) return;
    const unsubscribe = manager.subscribeStatus((status) => { void push(status).catch(() => undefined); });
    signal.addEventListener("abort", unsubscribe, { once: true });
  });

  const unsubscribeSettings = settings.subscribe((next) => {
    if (stopped || isHandledRevision(next.revision)) return;
    pendingSettings = next;
    scheduleSettingsSync();
  });
  void initWatcher();

  return async () => {
    stopped = true;
    cancelSettingsTimer();
    await Promise.all([watcher.stop(), manager.close(), unsubscribeSettings()]);
  };
}

export default function contribute(server: PluginServerContext) {
  return createPluginServer(server);
}
