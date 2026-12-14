import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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

function expand(value: string, home: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(home, trimmed.slice(2));
  return trimmed;
}

export function describeDefaultPaths(): ResolvedPaths {
  return describeResolvedPaths({ keyFile: "", settingsFile: "", agyBinary: "", nodeBinary: "", profileDir: "" });
}

export function describeResolvedPaths(values: PathSettings): ResolvedPaths {
  const home = homedir();
  const windows = process.platform === "win32";
  const agyDefault = windows
    ? join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "agy", "bin", "agy.exe")
    : join(home, ".local", "bin", "agy");
  const profileDefault = windows ? "" : join(home, ".local", "share", "paseo", "antigravity-acp", "profile");
  const profileDir = expand(values.profileDir, home) || profileDefault;

  return {
    platform: process.platform,
    keyFile: expand(values.keyFile, home) || join(home, ".config", "paseo", "agy-magpie.key"),
    settingsFile: expand(values.settingsFile, home) || join(home, ".gemini", "antigravity-cli", "magpie-settings.json"),
    agyBinary: expand(values.agyBinary, home) || agyDefault,
    nodeBinary: expand(values.nodeBinary, home) || process.execPath,
    profileDir,
    hooksFile: join(profileDir || defaultMcpRoot(), "config", "hooks.json"),
  };
}

export function resolveAdapterConfig(values: AgyMagpieSettings): AdapterConfig {
  const gatewayUrl = validateGatewayUrl(values.gatewayUrl);
  if (!gatewayUrl.ok) throw new Error(gatewayUrl.message);
  const appDataDir = validateAppDataDir(values.appDataDir);
  if (!appDataDir.ok) throw new Error(appDataDir.message);

  const paths = describeResolvedPaths(values);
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
