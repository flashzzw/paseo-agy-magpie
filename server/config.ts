import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { URL } from "node:url";
import type { AgyMagpieSettings } from "../shared/settings";

/** Absolute, resolved adapter configuration handed to `adapter/launch.py`. */
export interface AdapterConfig {
  gatewayUrl: string;
  keyFile: string;
  settingsFile: string;
  agyBinary: string;
  pythonBinary: string;
  profileDir: string;
  appDataDir: string;
  timeout: number;
  heartbeat: number;
}

function expand(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function localAppData(): string {
  return process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
}

function platformDefault(python: boolean): string {
  if (process.platform === "win32") {
    return python ? "python.exe" : join(localAppData(), "agy", "bin", "agy.exe");
  }
  return python ? "/usr/bin/python3" : join(homedir(), ".local", "bin", "agy");
}

function validateGateway(url: string): string {
  if (!url) {
    throw new Error("gatewayUrl is not configured");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("gatewayUrl must be an absolute http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("gatewayUrl must use http or https");
  }
  if (parsed.username || parsed.password) {
    throw new Error("gatewayUrl must not embed credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("gatewayUrl must not contain a query or fragment");
  }
  return url.replace(/\/+$/, "");
}

/** Turns stored settings into a complete, validated adapter configuration. */
export function resolveAdapterConfig(values: AgyMagpieSettings): AdapterConfig {
  const gatewayUrl = validateGateway(values.gatewayUrl.trim());
  if (!gatewayUrl) throw new Error("gatewayUrl is not configured");

  const appDataDir = values.appDataDir.trim() || "antigravity-acp";
  if (appDataDir.includes("/") || appDataDir.includes("\\") || appDataDir === "." || appDataDir === "..") {
    throw new Error("appDataDir must be one directory name");
  }

  const windows = process.platform === "win32";
  return {
    gatewayUrl,
    keyFile: expand(values.keyFile) || join(homedir(), ".config", "paseo", "agy-magpie.key"),
    settingsFile: expand(values.settingsFile) || join(homedir(), ".gemini", "antigravity-cli", "magpie-settings.json"),
    agyBinary: expand(values.agyBinary) || platformDefault(false),
    pythonBinary: expand(values.pythonBinary) || platformDefault(true),
    profileDir: expand(values.profileDir) || (windows ? "" : join(homedir(), ".local", "share", "paseo", "antigravity-acp", "profile")),
    appDataDir,
    timeout: values.upstreamTimeoutSeconds,
    heartbeat: values.heartbeatSeconds,
  };
}

/** Atomically writes the adapter configuration with owner-only permissions. */
export function writeAdapterConfig(target: string, config: AdapterConfig): void {
  const payload: Record<string, unknown> = {
    gatewayUrl: config.gatewayUrl,
    keyFile: config.keyFile,
    settingsFile: config.settingsFile,
    agyBinary: config.agyBinary,
    appDataDir: config.appDataDir,
    upstreamTimeoutSeconds: config.timeout,
    heartbeatSeconds: config.heartbeat,
  };
  if (config.profileDir) payload.profileDir = config.profileDir;

  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, target);
}
