import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { migrateSettings, settingsSchema } from "../shared/settings";
import { validateAppDataDir, validateGatewayUrl } from "../shared/validation";
import {
  describeDefaultPaths,
  describeResolvedPaths,
  findStandaloneNode,
  isElectronRuntime,
  resolveAdapterConfig,
  resolveDefaultNodeBinary,
  writeAdapterConfig,
} from "./config";
import { sanitizeErrorMessage } from "./error-utils";

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

const validSettings = settingsSchema.parse({ gatewayUrl: "https://gateway.test:8790/models///" });

describe("settings migration v1 -> v2", () => {
  it("strips legacy pythonBinary and auto-refresh keys while preserving shared fields", () => {
    const legacy = {
      gatewayUrl: "http://127.0.0.1:8790",
      keyFile: "~/.config/paseo/agy-magpie.key",
      settingsFile: "~/.gemini/antigravity-cli/magpie-settings.json",
      agyBinary: "~/.local/bin/agy",
      pythonBinary: "/usr/bin/python3",
      profileDir: "/custom/profile",
      appDataDir: "custom-acp",
      upstreamTimeoutSeconds: 180,
      heartbeatSeconds: 5,
      autoRefreshEnabled: true,
      refreshIntervalSeconds: 60,
    };
    const migrated = settingsSchema.parse(migrateSettings(legacy, 1));
    expect(migrated).toEqual({
      gatewayUrl: "http://127.0.0.1:8790",
      keyFile: "~/.config/paseo/agy-magpie.key",
      settingsFile: "~/.gemini/antigravity-cli/magpie-settings.json",
      agyBinary: "~/.local/bin/agy",
      nodeBinary: "",
      profileDir: "/custom/profile",
      appDataDir: "custom-acp",
      upstreamTimeoutSeconds: 180,
      heartbeatSeconds: 5,
    });
  });

  it("leaves v2 objects untouched", () => {
    const current = { gatewayUrl: "https://gateway.test", nodeBinary: "/usr/local/bin/node" };
    expect(migrateSettings(current, 2)).toBe(current);
  });
});

describe("gateway and app data validation", () => {
  it.each([
    ["", "gateway_empty"],
    ["ftp://gateway.test", "gateway_scheme"],
    ["https://gateway.test:0/api", "gateway_host_or_port"],
    ["https://gateway.test:65536", "gateway_host_or_port"],
    ["https://gateway.test/api\\bad", "gateway_host_or_port"],
    ["https://user:pass@gateway.test", "gateway_credentials"],
    ["https://gateway.test?", "gateway_query_or_fragment"],
    ["https://gateway.test/api#fragment", "gateway_query_or_fragment"],
  ])("rejects %s with the same diagnostic used by the server", (gatewayUrl, code) => {
    const result = validateGatewayUrl(gatewayUrl);
    expect(result).toMatchObject({ ok: false, code });
    if (result.ok) throw new Error("Expected invalid gateway");
    expect(() => resolveAdapterConfig({ ...validSettings, gatewayUrl })).toThrow(result.message);
  });

  it("keeps the base path and removes trailing slashes", () => {
    expect(validateGatewayUrl(" HTTPS://[::1]:8790/api/v1///  ")).toEqual({
      ok: true,
      value: "https://[::1]:8790/api/v1",
    });
    expect(resolveAdapterConfig(validSettings).gatewayUrl).toBe("https://gateway.test:8790/models");
  });

  it.each(["../escape", "nested\\path", ".", ".."])("rejects appDataDir %s", (appDataDir) => {
    const result = validateAppDataDir(appDataDir);
    expect(result).toMatchObject({ ok: false, code: "app_data_dir_invalid" });
    if (result.ok) throw new Error("Expected invalid appDataDir");
    expect(() => resolveAdapterConfig({ ...validSettings, appDataDir })).toThrow(result.message);
  });

  it("defaults a blank directory and keeps custom names", () => {
    expect(validateAppDataDir("  ")).toEqual({ ok: true, value: "antigravity-acp" });
    expect(resolveAdapterConfig({ ...validSettings, appDataDir: " other-profile " }).appDataDir).toBe("other-profile");
  });
});

it("describes expanded paths and platform defaults with process.execPath as nodeBinary default", () => {
  const resolved = describeResolvedPaths(
    settingsSchema.parse({ keyFile: "~/gateway.key", nodeBinary: " /custom/node " }),
  );
  expect(resolved).toMatchObject({
    platform: process.platform,
    keyFile: join(homedir(), "gateway.key"),
    nodeBinary: "/custom/node",
    settingsFile: join(homedir(), ".gemini", "antigravity-cli", "magpie-settings.json"),
  });
  const defaults = describeDefaultPaths();
  expect(defaults).toEqual(describeResolvedPaths(settingsSchema.parse({})));
  expect(defaults.keyFile).toBe(join(homedir(), ".config", "paseo", "agy-magpie.key"));
  expect(defaults.nodeBinary).toBe(process.execPath);
  if (process.platform === "win32") {
    expect(defaults.agyBinary).toBe(
      join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "agy", "bin", "agy.exe"),
    );
    expect(defaults.profileDir).toBe("");
  } else {
    expect(defaults.agyBinary).toBe(join(homedir(), ".local", "bin", "agy"));
    expect(defaults.profileDir).toBe(join(homedir(), ".local", "share", "paseo", "antigravity-acp", "profile"));
  }
});

it("writes the adapter's field names with 0600 permissions, skips unchanged rewrites, and cleans failed renames", () => {
  directory = mkdtempSync(join(tmpdir(), "agy-magpie-config-"));
  const target = join(directory, "adapter.json");
  const config = resolveAdapterConfig({ ...validSettings, upstreamTimeoutSeconds: 42, heartbeatSeconds: 0.5 });

  expect(writeAdapterConfig(target, config)).toBe(true);
  expect(writeAdapterConfig(target, config)).toBe(false);
  expect(JSON.parse(readFileSync(target, "utf8"))).toMatchObject({
    gatewayUrl: "https://gateway.test:8790/models",
    upstreamTimeoutSeconds: 42,
    heartbeatSeconds: 0.5,
  });
  expect(JSON.parse(readFileSync(target, "utf8"))).not.toHaveProperty("nodeBinary");
  expect(JSON.parse(readFileSync(target, "utf8"))).not.toHaveProperty("labelsCacheFile");
  if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o600);

  const labelsCacheFile = join(directory, "model-labels.json");
  expect(writeAdapterConfig(target, config, { labelsCacheFile })).toBe(true);
  expect(writeAdapterConfig(target, config, { labelsCacheFile })).toBe(false);
  expect(JSON.parse(readFileSync(target, "utf8"))).toMatchObject({ labelsCacheFile });

  rmSync(target);
  mkdirSync(target);
  expect(() => writeAdapterConfig(target, config)).toThrow();
  expect(readdirSync(directory)).toEqual(["adapter.json"]);
});

it("prefers the last stderr line and redacts bearer headers, secret fields and standalone keys", () => {
  const error = Object.assign(new Error("command failed"), {
    stderr:
      "first line\nAuthorization: Bearer super-secret-jwt api_key='fake key' token=example secret=example sk-abcdefghijklmnop\n\n",
  });
  expect(sanitizeErrorMessage(error)).toBe(
    "Authorization: [REDACTED] api_key=[REDACTED] token=[REDACTED] secret=[REDACTED] [REDACTED]",
  );
  expect(sanitizeErrorMessage(" Bearer a.bc-def\n")).toBe("Bearer [REDACTED]");
  expect(sanitizeErrorMessage({})).toBe("操作失败");
  expect(sanitizeErrorMessage("a".repeat(300))).toBe(`${"a".repeat(240)}…`);
});

describe("standalone nodeBinary discovery on Electron desktop hosts", () => {
  it("distinguishes Electron host binaries from standalone Node executables", () => {
    expect(isElectronRuntime("/usr/bin/node", { node: "24.13.0" })).toBe(false);
    expect(isElectronRuntime("C:\\nvm4w\\nodejs\\node.exe", { node: "24.13.0" })).toBe(false);
    expect(isElectronRuntime("/usr/bin/nodejs", { node: "24.13.0" })).toBe(false);
    expect(isElectronRuntime("/usr/bin/node24", { node: "24.13.0" })).toBe(false);
    expect(isElectronRuntime("/usr/bin/node", { node: "24.13.0", electron: "35.0.0" })).toBe(true);
    expect(isElectronRuntime("C:\\Program Files\\Paseo\\Paseo.exe", { node: "24.13.0" })).toBe(true);
    expect(isElectronRuntime("/Applications/Paseo.app/Contents/MacOS/Paseo", { node: "24.13.0" })).toBe(true);
  });

  it("finds standalone node.exe on Windows Electron hosts via Path, NVM_SYMLINK, and NVM_HOME", () => {
    const winExecPath = "C:\\Program Files\\Paseo\\Paseo.exe";
    const electronVersions = { node: "24.0.0", electron: "35.0.0" };

    // 1. Prefers quoted Path entry (case-insensitive env key on Windows)
    const fromPath = resolveDefaultNodeBinary({
      platform: "win32",
      execPath: winExecPath,
      versions: electronVersions,
      home: "C:\\Users\\admin",
      env: { Path: '"C:\\nvm4w\\nodejs";C:\\Windows\\System32' },
      isExecutableFile: (p) => p === "C:\\nvm4w\\nodejs\\node.exe",
    });
    expect(fromPath).toBe("C:\\nvm4w\\nodejs\\node.exe");

    // 2. Falls back to NVM_SYMLINK / ProgramFiles when PATH is empty
    const fromSymlink = findStandaloneNode({
      platform: "win32",
      execPath: winExecPath,
      versions: electronVersions,
      home: "C:\\Users\\admin",
      env: { PATH: "", NVM_SYMLINK: "C:\\nvm4w\\nodejs" },
      isExecutableFile: (p) => p === "C:\\nvm4w\\nodejs\\node.exe",
    });
    expect(fromSymlink).toBe("C:\\nvm4w\\nodejs\\node.exe");

    // 3. Falls back to highest semver directory in NVM_HOME
    const fromNvmHome = findStandaloneNode({
      platform: "win32",
      execPath: winExecPath,
      versions: electronVersions,
      home: "C:\\Users\\admin",
      env: { PATH: "", NVM_HOME: "C:\\nvm4w" },
      listDirNames: (dir) => (dir === "C:\\nvm4w" ? ["v20.18.0", "v24.13.0", "v22.12.0", "misc"] : []),
      isExecutableFile: (p) => p === "C:\\nvm4w\\v24.13.0\\node.exe" || p === "C:\\nvm4w\\v20.18.0\\node.exe",
    });
    expect(fromNvmHome).toBe("C:\\nvm4w\\v24.13.0\\node.exe");
  });

  it("finds standalone node on macOS Electron hosts via Homebrew or ~/.nvm", () => {
    const macExecPath = "/Applications/Paseo.app/Contents/MacOS/Paseo";
    const electronVersions = { node: "24.0.0", electron: "35.0.0" };

    expect(
      resolveDefaultNodeBinary({
        platform: "darwin",
        execPath: macExecPath,
        versions: electronVersions,
        home: "/Users/dev",
        env: { PATH: "/usr/bin:/bin" },
        isExecutableFile: (p) => p === "/opt/homebrew/bin/node",
      }),
    ).toBe("/opt/homebrew/bin/node");

    expect(
      resolveDefaultNodeBinary({
        platform: "darwin",
        execPath: macExecPath,
        versions: electronVersions,
        home: "/Users/dev",
        env: { PATH: "" },
        listDirNames: (dir) => (dir === "/Users/dev/.nvm/versions/node" ? ["v20.18.0", "v24.2.0"] : []),
        isExecutableFile: (p) => p === "/Users/dev/.nvm/versions/node/v24.2.0/bin/node",
      }),
    ).toBe("/Users/dev/.nvm/versions/node/v24.2.0/bin/node");
  });

  it("never falls back to Paseo.exe when no standalone Node is found and fails fast in resolveAdapterConfig", () => {
    const context = {
      platform: "win32" as const,
      execPath: "C:\\Program Files\\Paseo\\Paseo.exe",
      versions: { node: "24.0.0", electron: "35.0.0" },
      home: "C:\\Users\\admin",
      env: { PATH: "C:\\Program Files\\Paseo" },
      isExecutableFile: () => false,
      listDirNames: () => [],
    };

    const defaults = describeDefaultPaths(context);
    expect(defaults.nodeBinary).toBe("");
    expect(() => resolveAdapterConfig(validSettings, context)).toThrow("未在宿主机检测到独立的 Node.js 24+ 可执行文件");

    const explicit = resolveAdapterConfig({ ...validSettings, nodeBinary: "C:\\nvm4w\\nodejs\\node.exe" }, context);
    expect(explicit.nodeBinary).toBe("C:\\nvm4w\\nodejs\\node.exe");
  });
});
