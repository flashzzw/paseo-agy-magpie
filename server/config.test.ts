import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { migrateSettings, settingsSchema } from "../shared/settings";
import { validateAppDataDir, validateGatewayUrl } from "../shared/validation";
import { describeDefaultPaths, describeResolvedPaths, resolveAdapterConfig, writeAdapterConfig } from "./config";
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
