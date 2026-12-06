import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { settingsSchema } from "../shared/settings";
import { validateAppDataDir, validateGatewayUrl } from "../shared/validation";
import { describeDefaultPaths, describeResolvedPaths, resolveAdapterConfig, writeAdapterConfig } from "./config";
import { sanitizeErrorMessage } from "./error-utils";

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

const validSettings = settingsSchema.parse({ gatewayUrl: "https://gateway.test:8790/models///" });

describe("gateway and app data validation", () => {
  it.each([
    ["", "gateway_empty"],
    ["ftp://gateway.test", "gateway_scheme"],
    ["https://gateway.test:0/api", "gateway_host_or_port"],
    ["https://gateway.test:65536", "gateway_host_or_port"],
    ["https://gateway.test/api\\bad", "gateway_host_or_port"],
    ["https://user:password@gateway.test", "gateway_credentials"],
    ["https://gateway.test?", "gateway_query_or_fragment"],
    ["https://gateway.test/api#fragment", "gateway_query_or_fragment"],
  ])("rejects %s with the same diagnostic used by the server", (gatewayUrl, code) => {
    const result = validateGatewayUrl(gatewayUrl);
    expect(result).toMatchObject({ ok: false, code });
    if (result.ok) throw new Error("Expected invalid gateway");
    expect(() => resolveAdapterConfig({ ...validSettings, gatewayUrl })).toThrow(result.message);
  });

  it("keeps the base path and removes trailing slashes", () => {
    expect(validateGatewayUrl(" HTTPS://[::1]:8790/api/v1///  ")).toEqual({ ok: true, value: "https://[::1]:8790/api/v1" });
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

it("describes expanded paths and platform defaults with an empty gateway", () => {
  const resolved = describeResolvedPaths(settingsSchema.parse({ keyFile: "~/gateway.key", pythonBinary: " custom-python " }));
  expect(resolved).toMatchObject({
    platform: process.platform,
    keyFile: join(homedir(), "gateway.key"),
    pythonBinary: "custom-python",
    settingsFile: join(homedir(), ".gemini", "antigravity-cli", "magpie-settings.json"),
  });
  const defaults = describeDefaultPaths();
  expect(defaults).toEqual(describeResolvedPaths(settingsSchema.parse({})));
  expect(defaults.keyFile).toBe(join(homedir(), ".config", "paseo", "agy-magpie.key"));
  if (process.platform === "win32") {
    expect(defaults.pythonBinary).toBe("python.exe");
    expect(defaults.agyBinary).toBe(join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "agy", "bin", "agy.exe"));
    expect(defaults.profileDir).toBe("");
  } else {
    expect(defaults.pythonBinary).toBe("/usr/bin/python3");
    expect(defaults.agyBinary).toBe(join(homedir(), ".local", "bin", "agy"));
    expect(defaults.profileDir).toBe(join(homedir(), ".local", "share", "paseo", "antigravity-acp", "profile"));
  }
});

it("writes the adapter's field names with 0600 permissions and cleans up failed renames", () => {
  directory = mkdtempSync(join(tmpdir(), "agy-magpie-config-"));
  const target = join(directory, "adapter.json");
  const config = resolveAdapterConfig({ ...validSettings, upstreamTimeoutSeconds: 42, heartbeatSeconds: 0.5 });

  writeAdapterConfig(target, config);
  expect(JSON.parse(readFileSync(target, "utf8"))).toMatchObject({
    gatewayUrl: "https://gateway.test:8790/models",
    upstreamTimeoutSeconds: 42,
    heartbeatSeconds: 0.5,
  });
  expect(JSON.parse(readFileSync(target, "utf8"))).not.toHaveProperty("pythonBinary");
  if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o600);

  rmSync(target);
  mkdirSync(target);
  expect(() => writeAdapterConfig(target, config)).toThrow();
  expect(readdirSync(directory)).toEqual(["adapter.json"]);
});

it("prefers the last stderr line and redacts bearer headers, secret fields and standalone keys", () => {
  const error = Object.assign(new Error("command failed"), {
    stderr: "first line\nAuthorization: Bearer super-secret-jwt api_key='fake key' token=example secret=example sk-abcdefghijklmnop\n\n",
  });
  expect(sanitizeErrorMessage(error)).toBe("Authorization: [REDACTED] api_key=[REDACTED] token=[REDACTED] secret=[REDACTED] [REDACTED]");
  expect(sanitizeErrorMessage(" Bearer a.bc-def\n")).toBe("Bearer [REDACTED]");
  expect(sanitizeErrorMessage({})).toBe("操作失败");
  expect(sanitizeErrorMessage("a".repeat(300))).toBe(`${"a".repeat(240)}…`);
});
