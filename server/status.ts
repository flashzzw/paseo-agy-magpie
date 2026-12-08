import { TARGET_PROVIDER_ID, type ManagementMode, type ManagerStatus, type ResolvedPaths } from "../shared/rpc";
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
  staticModelsOverride: boolean;
  paths: PluginPaths;
  resolvedPaths: ResolvedPaths;
  defaultPaths: ResolvedPaths;
  settingsError: string | null;
}): ManagerStatus {
  const {
    stateRead,
    currentCommand,
    desiredCommand,
    staticModelsOverride,
    paths,
    resolvedPaths,
    defaultPaths,
    settingsError,
  } = input;
  const { state } = stateRead;
  const mode = deriveManagementMode(state, currentCommand, desiredCommand, paths);

  return {
    targetProvider: TARGET_PROVIDER_ID,
    mode,
    managed: state.managed,
    canRestore: state.managed || state.backup !== null || mode === "stale_unmanaged",
    stateCorrupt: stateRead.status === "corrupt",
    staticModelsOverride,
    agyVersion: state.agyVersion,
    currentCommand,
    desiredCommand,
    adapterConfigPath: paths.adapterConfigPath,
    searchPolicyPath: paths.searchPolicyPath,
    resolvedPaths,
    defaultPaths,
    backup: state.backup,
    lastError: state.lastError,
    settingsError,
  };
}
