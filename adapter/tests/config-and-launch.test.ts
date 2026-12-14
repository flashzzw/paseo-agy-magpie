import { execFile } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultMcpRoot, loadAdapterConfig, normalizeGatewayUrl, readGatewayToken } from "../config.ts";
import { CliUsageError, main, parseArgs } from "../launch.ts";
import { adapterFiles } from "../../server/adapter-source";
import { materializeAdapter } from "../../server/materialize";
import { createPluginPaths } from "../../server/paths";

let dir: string;
const runFile = promisify(execFile);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agy-magpie-adapter-cfg-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("adapter/config", () => {
  it("normalizes gateway URLs and rejects invalid schemes, credentials, ports or queries", () => {
    expect(normalizeGatewayUrl(" HTTPS://[::1]:8790/v1/// ")).toBe("https://[::1]:8790/v1");
    expect(normalizeGatewayUrl("http://127.0.0.1:8790")).toBe("http://127.0.0.1:8790");
    for (const bad of [
      "",
      "ftp://gateway.test",
      "https://user:pass@gateway.test",
      "https://gateway.test:0",
      "https://gateway.test:65536",
      "https://gateway.test?a=1",
      "https://gateway.test#frag",
      "https://gateway.test/bad\\path",
    ]) {
      expect(() => normalizeGatewayUrl(bad)).toThrow();
    }
  });

  it("loads UTF-8 BOM adapter.json, resolves relative paths, and validates fields", () => {
    const cfgPath = join(dir, "adapter.json");
    writeFileSync(
      cfgPath,
      `﻿${JSON.stringify({
        gatewayUrl: "http://127.0.0.1:8790/",
        keyFile: "gateway.key",
        settingsFile: "magpie-settings.json",
        agyBinary: "./bin/agy",
        profileDir: "./profile",
        labelsCacheFile: "./model-labels.json",
        appDataDir: "custom-dir",
        upstreamTimeoutSeconds: 45,
        heartbeatSeconds: 0.5,
      })}`,
    );
    const loaded = loadAdapterConfig(cfgPath);
    expect(loaded).toEqual({
      gatewayUrl: "http://127.0.0.1:8790",
      keyFile: join(dir, "gateway.key"),
      settingsFile: join(dir, "magpie-settings.json"),
      agyBinary: join(dir, "bin", "agy"),
      profileDir: join(dir, "profile"),
      labelsCacheFile: join(dir, "model-labels.json"),
      appDataDir: "custom-dir",
      timeoutSeconds: 45,
      heartbeatSeconds: 0.5,
    });
  });

  it("rejects traversal appDataDir, boolean timeouts, and invalid tokens", () => {
    const cfgPath = join(dir, "bad.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        gatewayUrl: "http://127.0.0.1:8790",
        keyFile: "k",
        settingsFile: "s",
        agyBinary: "agy",
        appDataDir: "../escape",
      }),
    );
    expect(() => loadAdapterConfig(cfgPath)).toThrow("appDataDir");

    writeFileSync(
      cfgPath,
      JSON.stringify({
        gatewayUrl: "http://127.0.0.1:8790",
        keyFile: "k",
        settingsFile: "s",
        agyBinary: "agy",
        upstreamTimeoutSeconds: true,
      }),
    );
    expect(() => loadAdapterConfig(cfgPath)).toThrow("upstreamTimeoutSeconds");

    const keyPath = join(dir, "token.key");
    writeFileSync(keyPath, "﻿  valid-token-123  \n");
    expect(readGatewayToken(keyPath)).toBe("valid-token-123");

    writeFileSync(keyPath, "has space\n");
    expect(() => readGatewayToken(keyPath)).toThrow("must contain one printable token");

    writeFileSync(keyPath, "   \n");
    expect(() => readGatewayToken(keyPath)).toThrow("must contain one printable token");
  });
});

describe("adapter/launch", () => {
  it("parses CLI arguments and forwards extra flags after acp", () => {
    expect(parseArgs(["--config", "/tmp/a.json", "--version"])).toEqual({
      configPath: "/tmp/a.json",
      mode: "version",
      agyArgs: [],
    });
    expect(parseArgs(["--config=/tmp/a.json", "--check-gateway"])).toEqual({
      configPath: "/tmp/a.json",
      mode: "check-gateway",
      agyArgs: [],
    });
    expect(parseArgs(["--config", "/tmp/a.json", "acp", "--verbose", "--foo=bar"])).toEqual({
      configPath: "/tmp/a.json",
      mode: "acp",
      agyArgs: ["--verbose", "--foo=bar"],
    });
    expect(() => parseArgs(["--version"])).toThrow(CliUsageError);
    expect(() => parseArgs(["--config", "/tmp/a.json", "--version", "acp"])).toThrow(CliUsageError);
    expect(() => parseArgs(["--config", "/tmp/a.json", "--unknown"])).toThrow(CliUsageError);
  });

  it("resolves defaultMcpRoot across POSIX and Windows layouts", () => {
    expect(defaultMcpRoot("linux", {}, "/home/tester")).toBe(join("/home/tester", ".gemini"));
    const userProfile = join(dir, "user");
    const localAppData = join(dir, "local");
    mkdirSync(join(localAppData, "agy", "config"), { recursive: true });
    writeFileSync(join(localAppData, "agy", "config", "mcp_config.json"), "{}");
    expect(defaultMcpRoot("win32", { USERPROFILE: userProfile, LOCALAPPDATA: localAppData }, userProfile)).toBe(
      join(localAppData, "agy"),
    );
  });

  it("executes materialized stable launch.ts shim via native Node 24 for --version and --check-gateway", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/v1/models" && req.headers.authorization === "Bearer demo-token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gemini/pro" }, { id: "remote/extra" }] }));
        return;
      }
      res.writeHead(401);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const paths = createPluginPaths(dir);
      const materialized = materializeAdapter(paths, adapterFiles);
      const fakeAgy = join(dir, "fake-agy.sh");
      writeFileSync(fakeAgy, "#!/bin/sh\necho 'agy 2.0.0-test'\n", { mode: 0o755 });
      const keyFile = join(dir, "gateway.key");
      writeFileSync(keyFile, "demo-token\n", { mode: 0o600 });
      const settingsFile = join(dir, "magpie-settings.json");
      writeFileSync(
        settingsFile,
        JSON.stringify({
          model: "magpie/gemini/pro:high",
          customModelsConfig: {
            customModels: {
              "magpie/gemini/pro": { modelName: "gemini/pro", label: "Gemini Pro" },
              "magpie/gemini/pro:high": { modelName: "gemini/pro", thinkingLevel: "high" },
              "magpie/gemini/pro:low": { modelName: "gemini/pro", thinkingLevel: "low" },
              "magpie/local/only": { modelName: "local/only", label: "Local Only" },
            },
          },
        }),
      );
      const configPath = join(dir, "adapter.json");
      const labelsCacheFile = join(dir, "model-labels.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          gatewayUrl: `http://127.0.0.1:${port}`,
          keyFile,
          settingsFile,
          agyBinary: fakeAgy,
          labelsCacheFile,
        }),
      );

      if (process.platform !== "win32") {
        const { stdout: versionOut } = await runFile(process.execPath, [materialized.launcher, "--config", configPath, "--version"], {
          encoding: "utf8",
          timeout: 5_000,
        });
        expect(versionOut.trim()).toBe("agy 2.0.0-test");
      }

      const { stdout: checkOut } = await runFile(
        process.execPath,
        [materialized.launcher, "--config", configPath, "--check-gateway"],
        { encoding: "utf8", timeout: 5_000 },
      );
      expect(JSON.parse(checkOut)).toEqual({
        localModelCount: 2,
        remoteModelCount: 2,
        matchedModelCount: 1,
        defaultModel: "gemini/pro",
        defaultLevel: "high",
      });
      expect(JSON.parse(readFileSync(labelsCacheFile, "utf8"))).toMatchObject({
        version: 1,
        gatewayUrl: `http://127.0.0.1:${port}`,
        models: {
          "gemini/pro": { magpieLabel: null, displayName: null, name: null },
          "remote/extra": { magpieLabel: null, displayName: null, name: null },
        },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("loads local catalog in acp mode without any gateway network request (D1)", async () => {
    const keyFile = join(dir, "gateway.key");
    writeFileSync(keyFile, "demo-token\n");
    const settingsFile = join(dir, "magpie-settings.json");
    writeFileSync(
      settingsFile,
      JSON.stringify({
        model: "magpie/offline/model:medium",
        customModelsConfig: {
          customModels: {
            "magpie/offline/model": { modelName: "offline/model", label: "Offline Model" },
            "magpie/offline/model:medium": { modelName: "offline/model", thinkingLevel: "medium" },
          },
        },
      }),
    );
    const configPath = join(dir, "adapter.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        // Unreachable port — proves D1 makes zero startup network calls.
        gatewayUrl: "http://127.0.0.1:1",
        keyFile,
        settingsFile,
        agyBinary: "agy",
      }),
    );

    let capturedModels: string[] = [];
    const exitCode = await main(["--config", configPath, "acp"], {
      runServe: async (_cfg, _tok, catalog) => {
        capturedModels = catalog.models.map((m) => m.id);
        return 0;
      },
    });
    expect(exitCode).toBe(0);
    expect(capturedModels).toEqual(["offline/model"]);
  });

  it("backfills gateway magpie_label on cold acp start and serves offline from local label cache afterwards", async () => {
    let requestCount = 0;
    const server = http.createServer((req, res) => {
      requestCount += 1;
      if (req.url === "/v1/models" && req.headers.authorization === "Bearer demo-token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "anyrouter/gemini-4-neon",
                display_name: "Gemini 4 Neon",
                magpie_label: "Gemini 4 Neon · AnyRouter",
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(401);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const keyFile = join(dir, "gateway.key");
    writeFileSync(keyFile, "demo-token\n");
    const settingsFile = join(dir, "magpie-settings.json");
    writeFileSync(
      settingsFile,
      JSON.stringify({
        model: "magpie/anyrouter/gemini-4-neon",
        customModelsConfig: {
          customModels: {
            "magpie/anyrouter/gemini-4-neon": { modelName: "anyrouter/gemini-4-neon" },
          },
        },
      }),
    );
    const labelsCacheFile = join(dir, "model-labels.json");
    const configPath = join(dir, "adapter.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        gatewayUrl: `http://127.0.0.1:${port}`,
        keyFile,
        settingsFile,
        agyBinary: "agy",
        labelsCacheFile,
      }),
    );

    let firstNames: string[] = [];
    try {
      const code = await main(["--config", configPath, "acp"], {
        runServe: async (_cfg, _tok, catalog) => {
          firstNames = catalog.models.map((m) => m.name);
          return 0;
        },
      });
      expect(code).toBe(0);
      expect(firstNames).toEqual(["Gemini 4 Neon · AnyRouter"]);
      expect(requestCount).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // With the gateway shut down, the second acp launch still resolves the cached label with zero network requests.
    let secondNames: string[] = [];
    const secondCode = await main(["--config", configPath, "acp"], {
      runServe: async (_cfg, _tok, catalog) => {
        secondNames = catalog.models.map((m) => m.name);
        return 0;
      },
    });
    expect(secondCode).toBe(0);
    expect(secondNames).toEqual(["Gemini 4 Neon · AnyRouter"]);
    expect(requestCount).toBe(1);
  });
});
