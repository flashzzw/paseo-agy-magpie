import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, posix, win32 } from "node:path";
import type { ResolvedPaths } from "../shared/rpc";
import type { AgyMagpieSettings } from "../shared/settings";
import { validateAppDataDir, validateGatewayUrl } from "../shared/validation";
import { defaultMcpRoot } from "./adapter-source";

type PathSettings = Pick<AgyMagpieSettings, "keyFile" | "settingsFile" | "agyBinary" | "nodeBinary" | "profileDir">;

/** Resolved settings used to run the adapter and generate its configuration file. */
export interface AdapterConfig extends PathSettings {
  gatewayUrl: string;
  appDataDir: string;
  upstreamTimeoutSeconds: number;
  heartbeatSeconds: number;
}

export interface NodeDiscoveryContext {
  platform?: NodeJS.Platform;
  execPath?: string;
  versions?: Record<string, string | undefined>;
  env?: NodeJS.ProcessEnv;
  home?: string;
  isExecutableFile?: (filePath: string) => boolean;
  listDirNames?: (dirPath: string) => string[];
}

const STANDALONE_NODE_BASENAME = /^node(?:js|\d+(?:\.\d+)*)?(?:\.exe)?$/i;
const SEMVER_DIR_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

function expand(value: string, home: string, pathApi: typeof posix | typeof win32): string {
  const trimmed = value.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return pathApi.join(home, trimmed.slice(2));
  return trimmed;
}

function executableBaseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

function normalizeComparePath(filePath: string, windows: boolean): string {
  const trimmed = filePath.trim();
  return windows ? trimmed.replaceAll("/", "\\").toLowerCase() : trimmed;
}

function readEnv(env: NodeJS.ProcessEnv, name: string, windows: boolean): string | undefined {
  if (!windows) return env[name];
  const direct = env[name];
  if (direct !== undefined) return direct;
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target) return value;
  }
  return undefined;
}

function defaultIsExecutableFile(filePath: string, windows: boolean): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (!windows) accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultListDirNames(dirPath: string): string[] {
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function compareSemverDirDesc(left: string, right: string): number {
  const leftMatch = SEMVER_DIR_PATTERN.exec(left);
  const rightMatch = SEMVER_DIR_PATTERN.exec(right);
  if (!leftMatch && !rightMatch) return right.localeCompare(left);
  if (!leftMatch) return 1;
  if (!rightMatch) return -1;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(rightMatch[i]) - Number(leftMatch[i]);
    if (diff !== 0) return diff;
  }
  return right.localeCompare(left);
}

/**
 * Returns `true` when the current host process is an Electron binary (such as
 * desktop Paseo running with `ELECTRON_RUN_AS_NODE=1`) rather than a standalone
 * Node.js runtime.
 */
export function isElectronRuntime(
  execPath: string = process.execPath,
  versions: Record<string, string | undefined> = process.versions,
): boolean {
  if (Boolean(versions.electron)) return true;
  const base = executableBaseName(execPath);
  return base.length === 0 || !STANDALONE_NODE_BASENAME.test(base);
}

/**
 * Probes the host filesystem for a standalone `node` / `node.exe` executable,
 * avoiding Electron host binaries such as `Paseo.exe`.
 */
export function findStandaloneNode(context: NodeDiscoveryContext = {}): string | null {
  const platform = context.platform ?? process.platform;
  const windows = platform === "win32";
  const pathApi = windows ? win32 : posix;
  const env = context.env ?? process.env;
  const home = context.home ?? homedir();
  const execPath = context.execPath ?? process.execPath;
  const isExecutable = context.isExecutableFile ?? ((filePath: string) => defaultIsExecutableFile(filePath, windows));
  const listDirNames = context.listDirNames ?? defaultListDirNames;
  const binaryName = windows ? "node.exe" : "node";
  const excluded = normalizeComparePath(execPath, windows);

  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (candidate: string | undefined) => {
    if (!candidate) return;
    const key = normalizeComparePath(candidate, windows);
    if (!key || key === excluded || seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  // 1. Search host PATH entries first (preferring stable active symlinks / shims).
  const rawPath = readEnv(env, "PATH", windows) ?? "";
  for (const segment of rawPath.split(windows ? ";" : ":")) {
    const dir = segment.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    pushCandidate(pathApi.join(dir, binaryName));
  }

  // 2. Common stable installation paths (desktop apps often start with a minimal PATH).
  if (windows) {
    const nvmSymlink = readEnv(env, "NVM_SYMLINK", true);
    const fnmMultishell = readEnv(env, "FNM_MULTISHELL_PATH", true);
    const voltaHome = readEnv(env, "VOLTA_HOME", true);
    const localAppData = readEnv(env, "LOCALAPPDATA", true) || pathApi.join(home, "AppData", "Local");
    const programFiles = readEnv(env, "ProgramFiles", true) || "C:\\Program Files";
    const programFilesX86 = readEnv(env, "ProgramFiles(x86)", true);
    const userProfile = readEnv(env, "USERPROFILE", true) || home;

    if (nvmSymlink) pushCandidate(pathApi.join(nvmSymlink, binaryName));
    if (fnmMultishell) pushCandidate(pathApi.join(fnmMultishell, binaryName));
    if (voltaHome) pushCandidate(pathApi.join(voltaHome, "bin", binaryName));
    pushCandidate(pathApi.join(localAppData, "Volta", "bin", binaryName));
    pushCandidate(pathApi.join(programFiles, "nodejs", binaryName));
    if (programFilesX86) pushCandidate(pathApi.join(programFilesX86, "nodejs", binaryName));
    pushCandidate(pathApi.join(localAppData, "Programs", "nodejs", binaryName));
    pushCandidate(pathApi.join(userProfile, "scoop", "shims", binaryName));
  } else {
    const voltaHome = readEnv(env, "VOLTA_HOME", false) || pathApi.join(home, ".volta");
    if (platform === "darwin") {
      pushCandidate("/opt/homebrew/bin/node");
      pushCandidate("/usr/local/bin/node");
      pushCandidate("/opt/local/bin/node");
    } else {
      pushCandidate("/usr/local/bin/node");
      pushCandidate("/usr/bin/node");
    }
    pushCandidate(pathApi.join(voltaHome, "bin", binaryName));
    pushCandidate(pathApi.join(home, ".asdf", "shims", binaryName));
    pushCandidate(pathApi.join(home, ".mise", "shims", binaryName));
    pushCandidate(pathApi.join(home, ".local", "bin", binaryName));
  }

  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }

  // 3. Fall back to version-manager directories (nvm / fnm), preferring the highest Node version.
  const versionedRoots: Array<{ dir: string; suffix: string[] }> = [];
  if (windows) {
    const nvmHome = readEnv(env, "NVM_HOME", true);
    const appData = readEnv(env, "APPDATA", true) || pathApi.join(home, "AppData", "Roaming");
    const localAppData = readEnv(env, "LOCALAPPDATA", true) || pathApi.join(home, "AppData", "Local");
    if (nvmHome) versionedRoots.push({ dir: nvmHome, suffix: [binaryName] });
    versionedRoots.push({ dir: pathApi.join(appData, "nvm"), suffix: [binaryName] });
    versionedRoots.push({ dir: pathApi.join(appData, "fnm", "node-versions"), suffix: ["installation", binaryName] });
    versionedRoots.push({
      dir: pathApi.join(localAppData, "fnm", "node-versions"),
      suffix: ["installation", binaryName],
    });
  } else {
    const nvmDir = readEnv(env, "NVM_DIR", false) || pathApi.join(home, ".nvm");
    const fnmDir = readEnv(env, "FNM_DIR", false);
    versionedRoots.push({ dir: pathApi.join(nvmDir, "versions", "node"), suffix: ["bin", binaryName] });
    if (fnmDir) {
      versionedRoots.push({ dir: pathApi.join(fnmDir, "node-versions"), suffix: ["installation", "bin", binaryName] });
    }
    versionedRoots.push({
      dir: pathApi.join(home, ".local", "share", "fnm", "node-versions"),
      suffix: ["installation", "bin", binaryName],
    });
    versionedRoots.push({
      dir: pathApi.join(home, ".fnm", "node-versions"),
      suffix: ["installation", "bin", binaryName],
    });
  }

  const versionedCandidates: Array<{ dirName: string; filePath: string }> = [];
  for (const root of versionedRoots) {
    for (const dirName of listDirNames(root.dir)) {
      if (!SEMVER_DIR_PATTERN.test(dirName)) continue;
      const filePath = pathApi.join(root.dir, dirName, ...root.suffix);
      const key = normalizeComparePath(filePath, windows);
      if (!key || key === excluded || seen.has(key)) continue;
      seen.add(key);
      versionedCandidates.push({ dirName, filePath });
    }
  }
  versionedCandidates.sort((left, right) => compareSemverDirDesc(left.dirName, right.dirName));
  for (const candidate of versionedCandidates) {
    if (isExecutable(candidate.filePath)) return candidate.filePath;
  }

  return null;
}

/**
 * Resolves the default Node.js binary when `nodeBinary` is left blank.
 * Non-Electron daemons reuse `process.execPath`; Electron desktop hosts probe
 * for a standalone Node executable and return `""` when none is found so callers
 * never fall back to `Paseo.exe`.
 */
export function resolveDefaultNodeBinary(context: NodeDiscoveryContext = {}): string {
  const execPath = context.execPath ?? process.execPath;
  const versions = context.versions ?? process.versions;
  if (!isElectronRuntime(execPath, versions)) {
    return execPath;
  }
  return findStandaloneNode(context) ?? "";
}

export function describeDefaultPaths(context?: NodeDiscoveryContext): ResolvedPaths {
  return describeResolvedPaths(
    { keyFile: "", settingsFile: "", agyBinary: "", nodeBinary: "", profileDir: "" },
    context,
  );
}

export function describeResolvedPaths(values: PathSettings, context?: NodeDiscoveryContext): ResolvedPaths {
  const home = context?.home ?? homedir();
  const platform = context?.platform ?? process.platform;
  const windows = platform === "win32";
  const pathApi = windows ? win32 : posix;
  const env = context?.env ?? process.env;
  const localAppData = readEnv(env, "LOCALAPPDATA", windows) || pathApi.join(home, "AppData", "Local");
  const agyDefault = windows
    ? pathApi.join(localAppData, "agy", "bin", "agy.exe")
    : pathApi.join(home, ".local", "bin", "agy");
  const profileDefault = windows ? "" : pathApi.join(home, ".local", "share", "paseo", "antigravity-acp", "profile");
  const profileDir = expand(values.profileDir, home, pathApi) || profileDefault;

  return {
    platform,
    keyFile: expand(values.keyFile, home, pathApi) || pathApi.join(home, ".config", "paseo", "agy-magpie.key"),
    settingsFile:
      expand(values.settingsFile, home, pathApi) ||
      pathApi.join(home, ".gemini", "antigravity-cli", "magpie-settings.json"),
    agyBinary: expand(values.agyBinary, home, pathApi) || agyDefault,
    nodeBinary: expand(values.nodeBinary, home, pathApi) || resolveDefaultNodeBinary(context),
    profileDir,
    hooksFile: pathApi.join(profileDir || defaultMcpRoot(), "config", "hooks.json"),
  };
}

export function resolveAdapterConfig(values: AgyMagpieSettings, context?: NodeDiscoveryContext): AdapterConfig {
  const gatewayUrl = validateGatewayUrl(values.gatewayUrl);
  if (!gatewayUrl.ok) throw new Error(gatewayUrl.message);
  const appDataDir = validateAppDataDir(values.appDataDir);
  if (!appDataDir.ok) throw new Error(appDataDir.message);

  const paths = describeResolvedPaths(values, context);
  if (!paths.nodeBinary) {
    throw new Error(
      "未在宿主机检测到独立的 Node.js 24+ 可执行文件（桌面版 Paseo 不能回退到 Paseo 主程序）。请安装 Node.js 24+ 或在高级设置中手动填写 nodeBinary 路径。",
    );
  }
  return {
    gatewayUrl: gatewayUrl.value,
    keyFile: paths.keyFile,
    settingsFile: paths.settingsFile,
    agyBinary: paths.agyBinary,
    nodeBinary: paths.nodeBinary,
    profileDir: paths.profileDir,
    appDataDir: appDataDir.value,
    upstreamTimeoutSeconds: values.upstreamTimeoutSeconds,
    heartbeatSeconds: values.heartbeatSeconds,
  };
}

export interface WriteAdapterConfigOptions {
  labelsCacheFile?: string;
}

/**
 * Atomically writes the Node 24 adapter configuration with owner-only permissions
 * when its content differs from disk. Returns `true` when written.
 */
export function writeAdapterConfig(
  target: string,
  config: AdapterConfig,
  options: WriteAdapterConfigOptions = {},
): boolean {
  const payload = {
    gatewayUrl: config.gatewayUrl,
    keyFile: config.keyFile,
    settingsFile: config.settingsFile,
    agyBinary: config.agyBinary,
    appDataDir: config.appDataDir,
    upstreamTimeoutSeconds: config.upstreamTimeoutSeconds,
    heartbeatSeconds: config.heartbeatSeconds,
    ...(config.profileDir ? { profileDir: config.profileDir } : {}),
    ...(options.labelsCacheFile ? { labelsCacheFile: options.labelsCacheFile } : {}),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;

  try {
    if (readFileSync(target, "utf8") === serialized) return false;
  } catch {
    // Missing or unreadable target: write fresh below.
  }

  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, serialized, { mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
  return true;
}
