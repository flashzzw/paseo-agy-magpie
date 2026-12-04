import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { settingsSchema } from "../shared/settings";
import { resolveAdapterConfig, writeAdapterConfig } from "./config";
import { sanitizeErrorMessage } from "./probe";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-magpie-config-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveAdapterConfig", () => {
  it("rejects empty, non-http, or credential-bearing gatewayUrl", () => {
    const base = settingsSchema.parse({});
    expect(() => resolveAdapterConfig(base)).toThrow("gatewayUrl is not configured");
    expect(() => resolveAdapterConfig({ ...base, gatewayUrl: "ftp://example.com" })).toThrow("http or https");
    expect(() => resolveAdapterConfig({ ...base, gatewayUrl: "http://user:pass@localhost:8790" })).toThrow("credentials");
    expect(() => resolveAdapterConfig({ ...base, gatewayUrl: "http://localhost:8790?x=1" })).toThrow("query or fragment");
  });

  it("normalizes trailing slashes and rejects path traversal in appDataDir", () => {
    const base = settingsSchema.parse({ gatewayUrl: "http://127.0.0.1:8790///" });
    const resolved = resolveAdapterConfig(base);
    expect(resolved.gatewayUrl).toBe("http://127.0.0.1:8790");
    expect(resolved.appDataDir).toBe("antigravity-acp");

    expect(() =>
      resolveAdapterConfig({ ...base, appDataDir: "../escape" }),
    ).toThrow("one directory name");
  });

  it("writes adapter.json atomically with 0600 permissions", () => {
    const dir = makeTempDir();
    const target = join(dir, "plugin-data", "adapter.json");
    const resolved = resolveAdapterConfig(
      settingsSchema.parse({
        gatewayUrl: "http://127.0.0.1:8790",
        keyFile: "/tmp/fake-key.key",
        settingsFile: "/tmp/fake-settings.json",
        agyBinary: "/tmp/fake-agy",
        pythonBinary: "/usr/bin/python3",
        profileDir: "/tmp/fake-profile",
      }),
    );

    writeAdapterConfig(target, resolved);
    const written = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>;
    expect(written.gatewayUrl).toBe("http://127.0.0.1:8790");
    expect(written.keyFile).toBe("/tmp/fake-key.key");
    expect(written.upstreamTimeoutSeconds).toBe(300);
    expect(written.heartbeatSeconds).toBe(10);
    if (process.platform !== "win32") {
      expect(statSync(target).mode & 0o777).toBe(0o600);
    }
  });
});

describe("sanitizeErrorMessage", () => {
  it("redacts bearer tokens and api keys and keeps only the last meaningful line", () => {
    const err = Object.assign(new Error("command failed"), {
      stderr: "line one\nAuthorization: Bearer super-secret-jwt-12345 api_key=sk-abcdefghijklmnop",
    });
    const message = sanitizeErrorMessage(err);
    expect(message).not.toContain("super-secret-jwt-12345");
    expect(message).not.toContain("sk-abcdefghijklmnop");
    expect(message).toContain("[REDACTED]");
  });
});
