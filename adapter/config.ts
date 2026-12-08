/**
 * Load the host adapter configuration (`adapter.json`) and its Magpie gateway key file.
 * Pure Node 24 TypeScript with zero third-party dependencies.
 */
import { readFileSync, statSync } from "node:fs";
import { isIPv6 } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const HTTP_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const FORBIDDEN_URL_CHAR_RE = /[\s\u0000-\u001f\u007f\\]/;
const IPV6_AUTHORITY_RE = /^\[([0-9a-fA-F:.]+)\](?::(\d*))?$/;
const HOST_AUTHORITY_RE = /^([^:/?#[\]<>"{}|^`',;()\\~!$&=*+%]+)(?::(\d*))?$/;

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function defaultMcpRoot(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  if (platform === "win32") {
    const userProfile = env.USERPROFILE;
    const localAppData = env.LOCALAPPDATA;
    const gemini = userProfile ? join(userProfile, ".gemini") : null;
    const agy = localAppData ? join(localAppData, "agy") : null;
    if (gemini && isFile(join(gemini, "config", "mcp_config.json"))) return gemini;
    if (agy && isFile(join(agy, "config", "mcp_config.json"))) return agy;
    if (gemini && isDirectory(gemini)) return gemini;
    if (agy && isDirectory(agy)) return agy;
    if (gemini) return gemini;
  }
  return join(home, ".gemini");
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function parsePort(portText: string | undefined): boolean {
  if (portText === undefined) return true;
  if (portText.length === 0 || !/^\d+$/.test(portText)) return false;
  const port = Number(portText);
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

function isValidHostname(host: string): boolean {
  return Boolean(host) && host !== "." && !host.startsWith(".") && !host.includes("..");
}

/**
 * Validates and normalizes the Magpie gateway base URL.
 * Rejects non-HTTP(S) schemes, embedded credentials, query strings, fragments,
 * port 0, malformed hostnames, and invalid IPv6 literals.
 */
export function normalizeGatewayUrl(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("gatewayUrl must be an HTTP(S) base URL");
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("gatewayUrl must be an HTTP(S) base URL");
  }
  if (FORBIDDEN_URL_CHAR_RE.test(trimmed)) {
    throw new Error("gatewayUrl has an invalid hostname or port");
  }
  const schemeMatch = HTTP_SCHEME_RE.exec(trimmed);
  if (!schemeMatch) {
    throw new Error("gatewayUrl must be an HTTP(S) base URL without credentials, query or fragment");
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    throw new Error("gatewayUrl must be an HTTP(S) base URL without credentials, query or fragment");
  }

  const afterScheme = trimmed.slice(schemeMatch[0].length);
  if (afterScheme.includes("?") || afterScheme.includes("#")) {
    throw new Error("gatewayUrl must be an HTTP(S) base URL without credentials, query or fragment");
  }

  const slashIndex = afterScheme.indexOf("/");
  const authority = slashIndex === -1 ? afterScheme : afterScheme.slice(0, slashIndex);
  const pathPart = slashIndex === -1 ? "" : afterScheme.slice(slashIndex);

  if (!authority || authority.includes("@")) {
    throw new Error("gatewayUrl must be an HTTP(S) base URL without credentials, query or fragment");
  }

  let validAuthority = false;
  if (authority.startsWith("[")) {
    const match = IPV6_AUTHORITY_RE.exec(authority);
    validAuthority = Boolean(match && isIPv6(match[1]!) && parsePort(match[2]));
  } else {
    const match = HOST_AUTHORITY_RE.exec(authority);
    validAuthority = Boolean(match && isValidHostname(match[1]!) && parsePort(match[2]));
  }
  if (!validAuthority) {
    throw new Error("gatewayUrl has an invalid hostname or port");
  }

  const normalizedPath = pathPart.replace(/\/+$/, "");
  return `${scheme}://${authority}${normalizedPath}`;
}

function expandHome(rawPath: string, home: string): string {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(home, rawPath.slice(2));
  }
  return rawPath;
}

function resolveConfigPath(raw: unknown, key: string, baseDir: string, required: boolean, home: string): string | null {
  if ((raw === undefined || raw === null) && !required) {
    return null;
  }
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`${key} must be a path`);
  }
  const expanded = expandHome(raw, home);
  return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
}

function parsePositiveSeconds(raw: unknown, key: string, defaultValue: number): number {
  const value = raw === undefined ? defaultValue : raw;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  throw new Error(`${key} must be positive and finite`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface AdapterRuntimeConfig {
  readonly gatewayUrl: string;
  readonly keyFile: string;
  readonly settingsFile: string;
  readonly agyBinary: string;
  readonly profileDir: string | null;
  readonly appDataDir: string;
  readonly timeoutSeconds: number;
  readonly heartbeatSeconds: number;
}

export function loadAdapterConfig(configPath: string, home: string = homedir()): AdapterRuntimeConfig {
  let raw: string;
  let parsed: unknown;
  try {
    raw = stripBom(readFileSync(configPath, "utf8"));
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("cannot read adapter configuration");
  }
  if (!isPlainObject(parsed)) {
    throw new Error("adapter configuration must be a JSON object");
  }

  const baseDir = dirname(resolve(configPath));
  const gatewayUrl = normalizeGatewayUrl(parsed.gatewayUrl);
  const keyFile = resolveConfigPath(parsed.keyFile, "keyFile", baseDir, true, home)!;
  const settingsFile = resolveConfigPath(parsed.settingsFile, "settingsFile", baseDir, true, home)!;
  const agyBinary = resolveConfigPath(parsed.agyBinary, "agyBinary", baseDir, true, home)!;
  const profileDir = resolveConfigPath(parsed.profileDir, "profileDir", baseDir, false, home);

  const appDataRaw = parsed.appDataDir === undefined ? "antigravity-acp" : parsed.appDataDir;
  if (
    typeof appDataRaw !== "string" ||
    appDataRaw === "" ||
    appDataRaw === "." ||
    appDataRaw === ".." ||
    appDataRaw.includes("/") ||
    appDataRaw.includes("\\")
  ) {
    throw new Error("appDataDir must be one directory name");
  }

  const timeoutSeconds = parsePositiveSeconds(parsed.upstreamTimeoutSeconds, "upstreamTimeoutSeconds", 300);
  const heartbeatSeconds = parsePositiveSeconds(parsed.heartbeatSeconds, "heartbeatSeconds", 10);

  return Object.freeze({
    gatewayUrl,
    keyFile,
    settingsFile,
    agyBinary,
    profileDir,
    appDataDir: appDataRaw,
    timeoutSeconds,
    heartbeatSeconds,
  });
}

/**
 * Reads a single-line printable ASCII token from `keyFile`.
 * Never includes file contents in error diagnostics.
 */
export function readGatewayToken(keyFile: string): string {
  let raw: string;
  try {
    raw = stripBom(readFileSync(keyFile, "utf8"));
  } catch {
    throw new Error("cannot read the Magpie gateway key file");
  }
  const token = raw.trim();
  if (!token) {
    throw new Error("the Magpie gateway key file must contain one printable token");
  }
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) {
      throw new Error("the Magpie gateway key file must contain one printable token");
    }
  }
  return token;
}
