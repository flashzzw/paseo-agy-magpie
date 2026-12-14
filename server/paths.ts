import { basename, dirname, join, resolve } from "node:path";
import { PLUGIN_ID } from "../shared/rpc";

export function createPluginPaths(home: string) {
  const root = join(home, "plugin-data", PLUGIN_ID);
  const runtimeDir = join(root, "runtime");
  const runtimeEntryDir = (digest: string) => join(runtimeDir, digest);

  return Object.freeze({
    home,
    root,
    runtimeDir,
    packageJsonPath: join(root, "package.json"),
    launcherPath: join(root, "launch.ts"),
    searchPolicyPath: join(root, "search-policy.ts"),
    adapterConfigPath: join(root, "adapter.json"),
    modelLabelsCachePath: join(root, "model-labels.json"),
    statePath: join(root, "state.json"),
    runtimeEntryDir,
    runtimeLauncherFor: (digest: string) => join(runtimeEntryDir(digest), "launch.ts"),
    preflightConfigPath: (id: string) => join(root, `preflight.${id}.json`),
  });
}

export type PluginPaths = ReturnType<typeof createPluginPaths>;

export function buildManagedCommand(nodeBinary: string, launcher: string, adapterConfigPath: string): string[] {
  return [nodeBinary, launcher, "--config", adapterConfigPath, "acp"];
}

export function commandsEqual(left: readonly string[] | null, right: readonly string[] | null): boolean {
  if (left === right) return true;
  return (
    left !== null &&
    right !== null &&
    left.length === right.length &&
    left.every((argument, index) => argument === right[index])
  );
}

function normalizedPath(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

/**
 * Recognizes commands managed by this plugin, including:
 * - v0.3.0+ stable Node 24 shim (`<root>/launch.ts`)
 * - versioned Node 24 runtime paths (`<root>/runtime/<digest>/launch.ts`)
 * - legacy v0.2.0 Python runtime paths (`<root>/runtime/<digest>/launch.py`)
 */
export function isOwnManagedCommand(command: readonly string[] | null, paths: PluginPaths): boolean {
  if (command?.length !== 5) return false;
  const [binary, launcher, configFlag, configPath, mode] = command;
  if (!binary || !launcher || configFlag !== "--config" || !configPath || mode !== "acp") return false;
  if (normalizedPath(configPath) !== normalizedPath(paths.adapterConfigPath)) return false;

  const normLauncher = normalizedPath(launcher);
  if (normLauncher === normalizedPath(paths.launcherPath)) {
    return true;
  }

  const fileName = basename(normLauncher);
  return (
    (fileName === "launch.ts" || fileName === "launch.py") &&
    dirname(dirname(normLauncher)) === normalizedPath(paths.runtimeDir)
  );
}
