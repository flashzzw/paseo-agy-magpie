import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ResolvedPaths } from "../shared/rpc";
import type { AgyMagpieSettings } from "../shared/settings";
import { validateAppDataDir, validateGatewayUrl } from "../shared/validation";

type PathSettings = Pick<AgyMagpieSettings, "keyFile" | "settingsFile" | "agyBinary" | "pythonBinary" | "profileDir">;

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
  return describeResolvedPaths({ keyFile: "", settingsFile: "", agyBinary: "", pythonBinary: "", profileDir: "" });
}

export function describeResolvedPaths(values: PathSettings): ResolvedPaths {
  const home = homedir();
  const windows = process.platform === "win32";
  const agyDefault = windows
    ? join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "agy", "bin", "agy.exe")
    : join(home, ".local", "bin", "agy");
  const profileDefault = windows ? "" : join(home, ".local", "share", "paseo", "antigravity-acp", "profile");

  return {
    platform: process.platform,
    keyFile: expand(values.keyFile, home) || join(home, ".config", "paseo", "agy-magpie.key"),
    settingsFile: expand(values.settingsFile, home) || join(home, ".gemini", "antigravity-cli", "magpie-settings.json"),
    agyBinary: expand(values.agyBinary, home) || agyDefault,
    pythonBinary: expand(values.pythonBinary, home) || (windows ? "python.exe" : "/usr/bin/python3"),
    profileDir: expand(values.profileDir, home) || profileDefault,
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
    pythonBinary: paths.pythonBinary,
    profileDir: paths.profileDir,
    appDataDir: appDataDir.value,
    upstreamTimeoutSeconds: values.upstreamTimeoutSeconds,
    heartbeatSeconds: values.heartbeatSeconds,
  };
}

/** Atomically writes the Python adapter configuration with owner-only permissions. */
export function writeAdapterConfig(target: string, config: AdapterConfig): void {
  const payload = {
    gatewayUrl: config.gatewayUrl,
    keyFile: config.keyFile,
    settingsFile: config.settingsFile,
    agyBinary: config.agyBinary,
    appDataDir: config.appDataDir,
    upstreamTimeoutSeconds: config.upstreamTimeoutSeconds,
    heartbeatSeconds: config.heartbeatSeconds,
    ...(config.profileDir ? { profileDir: config.profileDir } : {}),
  };

  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}
