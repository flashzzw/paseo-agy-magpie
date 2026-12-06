import { TARGET_PROVIDER_ID, type ManagementMode, type ManagerStatus, type ResolvedPaths } from "../shared/rpc";
import type { AgyMagpieSettings } from "../shared/settings";
import { commandsEqual, isOwnManagedCommand, type PluginPaths } from "./paths";
import type { ManagerState, StateReadResult } from "./state";

export function deriveManagementMode(
  state: ManagerState,
  currentCommand: readonly string[] | null,
  desiredCommand: readonly string[] | null,
  paths: PluginPaths,
): ManagementMode {
  const ownCurrent = isOwnManagedCommand(currentCommand, paths);
  if (!state.managed) return ownCurrent ? "stale_unmanaged" : "unmanaged";
  if (currentCommand && desiredCommand && commandsEqual(currentCommand, desiredCommand)) return "active";
  return currentCommand === null || ownCurrent ? "outdated" : "external_override";
}

export function deriveManagerStatus(input: {
  stateRead: StateReadResult;
  currentCommand: string[] | null;
  desiredCommand: string[] | null;
  paths: PluginPaths;
  resolvedPaths: ResolvedPaths;
  defaultPaths: ResolvedPaths;
  settings: Pick<AgyMagpieSettings, "autoRefreshEnabled" | "refreshIntervalSeconds">;
  settingsError: string | null;
}): ManagerStatus {
  const { stateRead, currentCommand, desiredCommand, paths, resolvedPaths, defaultPaths, settings, settingsError } = input;
  const { state } = stateRead;
  const mode = deriveManagementMode(state, currentCommand, desiredCommand, paths);

  return {
    targetProvider: TARGET_PROVIDER_ID,
    mode,
    managed: state.managed,
    canRestore: state.managed || state.backup !== null || mode === "stale_unmanaged",
    stateCorrupt: stateRead.status === "corrupt",
    watcherActive: state.managed && mode !== "external_override" && settings.autoRefreshEnabled,
    agyVersion: state.agyVersion,
    currentCommand,
    desiredCommand,
    adapterConfigPath: paths.adapterConfigPath,
    resolvedPaths,
    defaultPaths,
    backup: state.backup,
    autoRefreshEnabled: settings.autoRefreshEnabled,
    refreshIntervalSeconds: settings.refreshIntervalSeconds,
    catalog: state.lastCatalogSummary,
    lastRefreshedAt: state.lastRefreshedAt,
    lastError: state.lastError,
    settingsError,
  };
}
