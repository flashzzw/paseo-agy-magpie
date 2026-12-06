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
    adapterConfigPath: join(root, "adapter.json"),
    statePath: join(root, "state.json"),
    runtimeEntryDir,
    launcherFor: (digest: string) => join(runtimeEntryDir(digest), "launch.py"),
    preflightConfigPath: (id: string) => join(root, `preflight.${id}.json`),
  });
}

export type PluginPaths = ReturnType<typeof createPluginPaths>;

export function buildManagedCommand(pythonBinary: string, launcher: string, adapterConfigPath: string): string[] {
  return [pythonBinary, launcher, "--config", adapterConfigPath, "acp"];
}

export function commandsEqual(left: readonly string[] | null, right: readonly string[] | null): boolean {
  if (left === right) return true;
  return left !== null && right !== null && left.length === right.length &&
    left.every((argument, index) => argument === right[index]);
}

function normalizedPath(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

export function isOwnManagedCommand(command: readonly string[] | null, paths: PluginPaths): boolean {
  if (command?.length !== 5) return false;
  const [python, launcher, configFlag, configPath, mode] = command;
  if (!python || !launcher || configFlag !== "--config" || !configPath || mode !== "acp") return false;

  const normLauncher = normalizedPath(launcher);
  return basename(normLauncher) === "launch.py" &&
    dirname(dirname(normLauncher)) === normalizedPath(paths.runtimeDir) &&
    normalizedPath(configPath) === normalizedPath(paths.adapterConfigPath);
}
