import http from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CatalogError,
  checkGatewayHealth,
  loadCatalogWithLabelCache,
  loadLocalCatalog,
  probeGateway,
  readLabelCache,
  writeLabelCache,
} from "../catalog.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agy-magpie-catalog-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("adapter/catalog (local-first catalog, gateway label cache & probe)", () => {
  it("loads local magpie-settings.json with BOM, effort ordering, label fallback and default normalization", () => {
    const settingsFile = join(dir, "magpie-settings.json");
    writeFileSync(
      settingsFile,
      `﻿${JSON.stringify({
        model: "magpie/missing/default",
        customModelsConfig: {
          customModels: {
            "magpie/m/one": { modelName: "m/one", label: "Label One" },
            "magpie/m/one:xhigh": { modelName: "m/one", thinkingLevel: "xhigh" },
            "magpie/m/one:low": { modelName: "m/one", thinkingLevel: "low" },
            "magpie/m/one:custom": { modelName: "m/one", thinkingLevel: "custom" },
            "magpie/m/one:high": { modelName: "m/one", thinkingLevel: "high" },
            "magpie/m/one:low-again": { modelName: "m/one", thinkingLevel: "low" },
            "magpie/m/two": { modelName: "m/two" },
            "other/model": { modelName: "other/model" },
          },
        },
      })}`,
    );

    const catalog = loadLocalCatalog(settingsFile);
    expect(catalog.models).toEqual([
      { id: "m/one", name: "Label One", levels: ["low", "high", "xhigh", "custom"] },
      { id: "m/two", name: "m/two", levels: [] },
    ]);
    expect(catalog.defaultModel).toBe("m/one");
    expect(catalog.defaultLevel).toBe("auto");
  });

  it("applies label priority: explicit magpie-settings label > magpie_label > display_name > name > modelId", () => {
    const settingsFile = join(dir, "magpie-settings.json");
    writeFileSync(
      settingsFile,
      JSON.stringify({
        customModelsConfig: {
          customModels: {
            "magpie/m/explicit": { modelName: "m/explicit", label: "Explicit Local" },
            "magpie/m/magpie": { modelName: "m/magpie" },
            "magpie/m/display": { modelName: "m/display" },
            "magpie/m/name": { modelName: "m/name" },
            "magpie/m/fallback": { modelName: "m/fallback" },
          },
        },
      }),
    );

    const catalog = loadLocalCatalog(settingsFile, {
      "m/explicit": { magpieLabel: "Remote Magpie", displayName: "Remote Display", name: "Remote Name" },
      "m/magpie": { magpieLabel: "Gemini 4 Neon · AnyRouter", displayName: "Gemini 4 Neon", name: "neon" },
      "m/display": { magpieLabel: null, displayName: "Gemini 4 Carbon", name: "carbon" },
      "m/name": { magpieLabel: null, displayName: null, name: "Plain Name" },
      "m/fallback": { magpieLabel: null, displayName: null, name: null },
    });

    expect(catalog.models.map((m) => [m.id, m.name])).toEqual([
      ["m/display", "Gemini 4 Carbon"],
      ["m/explicit", "Explicit Local"],
      ["m/fallback", "m/fallback"],
      ["m/magpie", "Gemini 4 Neon · AnyRouter"],
      ["m/name", "Plain Name"],
    ]);
  });

  it("rejects empty or malformed local settings", () => {
    const settingsFile = join(dir, "bad.json");
    writeFileSync(settingsFile, JSON.stringify({ customModelsConfig: { customModels: {} } }));
    expect(() => loadLocalCatalog(settingsFile)).toThrow(CatalogError);

    writeFileSync(
      settingsFile,
      JSON.stringify({ customModelsConfig: { customModels: { "magpie/bad": { modelName: 42 } } } }),
    );
    expect(() => loadLocalCatalog(settingsFile)).toThrow("field=customModelsConfig.customModels.magpie/bad.modelName");

    writeFileSync(
      settingsFile,
      JSON.stringify({
        customModelsConfig: {
          customModels: {
            "magpie/m/one:high": { modelName: "m/one", thinkingLevel: "high" },
          },
        },
      }),
    );
    expect(() => loadLocalCatalog(settingsFile)).toThrow("settings_no_models");
  });

  it("reads and writes gateway-scoped label cache atomically with 0600 mode and silent degradation", () => {
    const cacheFile = join(dir, "nested", "model-labels.json");
    expect(readLabelCache(cacheFile, "http://127.0.0.1:8790")).toBeNull();
    expect(readLabelCache(null, "http://127.0.0.1:8790")).toBeNull();

    const written = writeLabelCache(
      cacheFile,
      "http://127.0.0.1:8790///",
      {
        "anyrouter/gemini-4-neon": {
          magpieLabel: " Gemini 4 Neon · AnyRouter ",
          displayName: "Gemini 4 Neon",
          name: null,
        },
      },
      () => "2026-12-14T06:30:00.000Z",
    );
    expect(written).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(cacheFile).mode & 0o777).toBe(0o600);
    }

    const raw = readFileSync(cacheFile, "utf8");
    expect(raw).not.toContain("Bearer");
    expect(readLabelCache(cacheFile, "HTTP://127.0.0.1:8790")).toEqual({
      version: 1,
      gatewayUrl: "http://127.0.0.1:8790",
      updatedAt: "2026-12-14T06:30:00.000Z",
      models: {
        "anyrouter/gemini-4-neon": {
          magpieLabel: "Gemini 4 Neon · AnyRouter",
          displayName: "Gemini 4 Neon",
          name: null,
        },
      },
    });
    // Gateway switch invalidates cached labels cleanly.
    expect(readLabelCache(cacheFile, "http://127.0.0.1:9999")).toBeNull();

    // Corrupt or unsupported version degrades silently to null.
    writeFileSync(cacheFile, "{not valid json");
    expect(readLabelCache(cacheFile, "http://127.0.0.1:8790")).toBeNull();
    writeFileSync(cacheFile, JSON.stringify({ version: 2, gatewayUrl: "http://127.0.0.1:8790", models: {} }));
    expect(readLabelCache(cacheFile, "http://127.0.0.1:8790")).toBeNull();
  });

  it("probes remote /v1/models, parses labels, refuses redirects, rejects duplicates, and updates cache on health check", async () => {
    let mode: "ok" | "redirect" | "dup" | "unauth" = "ok";
    const server = http.createServer((req, res) => {
      if (req.url !== "/base/v1/models") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (mode === "redirect") {
        res.writeHead(302, { Location: "http://127.0.0.1/elsewhere" });
        res.end();
        return;
      }
      if (mode === "unauth") {
        res.writeHead(401);
        res.end();
        return;
      }
      if (mode === "dup") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "a" }, { id: "a" }] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "m/one", display_name: "Model One", magpie_label: "Model One · AnyRouter" },
            { id: "m/remote", name: "Remote Name" },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/base`;

    const settingsFile = join(dir, "settings.json");
    writeFileSync(
      settingsFile,
      JSON.stringify({
        model: "magpie/m/one:high",
        customModelsConfig: {
          customModels: {
            "magpie/m/one": { modelName: "m/one", label: "One" },
            "magpie/m/one:high": { modelName: "m/one", thinkingLevel: "high" },
            "magpie/m/local-only": { modelName: "m/local-only", label: "Local" },
          },
        },
      }),
    );

    try {
      expect(await probeGateway(baseUrl, "tok")).toEqual({
        remoteModelCount: 2,
        remoteModelIds: ["m/one", "m/remote"],
        remoteLabels: {
          "m/one": { magpieLabel: "Model One · AnyRouter", displayName: "Model One", name: null },
          "m/remote": { magpieLabel: null, displayName: null, name: "Remote Name" },
        },
      });

      const cacheFile = join(dir, "model-labels.json");
      expect(await checkGatewayHealth(baseUrl, "tok", settingsFile)).toEqual({
        localModelCount: 2,
        remoteModelCount: 2,
        matchedModelCount: 1,
        defaultModel: "m/one",
        defaultLevel: "high",
      });
      expect(existsSync(cacheFile)).toBe(false);

      await checkGatewayHealth(baseUrl, "tok", settingsFile, 5_000, cacheFile);
      expect(readLabelCache(cacheFile, baseUrl)?.models).toEqual({
        "m/one": { magpieLabel: "Model One · AnyRouter", displayName: "Model One", name: null },
        "m/remote": { magpieLabel: null, displayName: null, name: "Remote Name" },
      });

      mode = "redirect";
      await expect(probeGateway(baseUrl, "tok")).rejects.toMatchObject({ statusCode: 302 });

      mode = "unauth";
      await expect(probeGateway(baseUrl, "tok")).rejects.toMatchObject({ statusCode: 401 });

      mode = "dup";
      await expect(probeGateway(baseUrl, "tok")).rejects.toMatchObject({ code: "gateway_invalid_payload" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("loads catalog with bounded miss backfill, zero network on cache hit, and background refresh when stale", async () => {
    const settingsFile = join(dir, "settings.json");
    const cacheFile = join(dir, "model-labels.json");
    const gatewayUrl = "http://127.0.0.1:8790";

    writeFileSync(
      settingsFile,
      JSON.stringify({
        model: "magpie/anyrouter/gemini-4-neon",
        customModelsConfig: {
          customModels: {
            "magpie/anyrouter/gemini-4-neon": { modelName: "anyrouter/gemini-4-neon" },
            "magpie/anyrouter/gemini-4-carbon": { modelName: "anyrouter/gemini-4-carbon" },
          },
        },
      }),
    );

    const probe = vi.fn<typeof probeGateway>().mockResolvedValue({
      remoteModelCount: 2,
      remoteModelIds: ["anyrouter/gemini-4-carbon", "anyrouter/gemini-4-neon"],
      remoteLabels: {
        "anyrouter/gemini-4-neon": {
          magpieLabel: "Gemini 4 Neon · AnyRouter",
          displayName: "Gemini 4 Neon",
          name: null,
        },
        "anyrouter/gemini-4-carbon": {
          magpieLabel: null,
          displayName: "Gemini 4 Carbon",
          name: null,
        },
      },
    });

    let clock = Date.parse("2026-12-14T06:00:00.000Z");

    // 1. Cold cache miss: backfills with 800ms timeout and persists cache.
    const cold = await loadCatalogWithLabelCache({
      settingsFile,
      gatewayUrl,
      token: "tok",
      labelsCacheFile: cacheFile,
      probe,
      now: () => clock,
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(gatewayUrl, "tok", 800);
    expect(cold.catalog.models.map((m) => [m.id, m.name])).toEqual([
      ["anyrouter/gemini-4-carbon", "Gemini 4 Carbon"],
      ["anyrouter/gemini-4-neon", "Gemini 4 Neon · AnyRouter"],
    ]);
    expect(cold.backgroundRefresh).toBeNull();
    expect(readLabelCache(cacheFile, gatewayUrl)?.updatedAt).toBe("2026-12-14T06:00:00.000Z");

    // 2. Warm cache hit within TTL: zero network calls.
    probe.mockClear();
    clock += 60_000;
    const warm = await loadCatalogWithLabelCache({
      settingsFile,
      gatewayUrl,
      token: "tok",
      labelsCacheFile: cacheFile,
      probe,
      now: () => clock,
    });
    expect(probe).not.toHaveBeenCalled();
    expect(warm.backgroundRefresh).toBeNull();
    expect(warm.catalog.models.map((m) => m.name)).toEqual(["Gemini 4 Carbon", "Gemini 4 Neon · AnyRouter"]);

    // 3. Stale cache hit past TTL: returns cached names immediately and refreshes in background.
    clock += 15 * 60_000;
    probe.mockResolvedValueOnce({
      remoteModelCount: 2,
      remoteModelIds: ["anyrouter/gemini-4-carbon", "anyrouter/gemini-4-neon"],
      remoteLabels: {
        "anyrouter/gemini-4-neon": {
          magpieLabel: "Gemini 4 Neon · Renamed",
          displayName: "Gemini 4 Neon",
          name: null,
        },
        "anyrouter/gemini-4-carbon": {
          magpieLabel: "Gemini 4 Carbon · AnyRouter",
          displayName: "Gemini 4 Carbon",
          name: null,
        },
      },
    });
    const stale = await loadCatalogWithLabelCache({
      settingsFile,
      gatewayUrl,
      token: "tok",
      labelsCacheFile: cacheFile,
      probe,
      now: () => clock,
    });
    expect(stale.catalog.models.map((m) => m.name)).toEqual(["Gemini 4 Carbon", "Gemini 4 Neon · AnyRouter"]);
    expect(stale.backgroundRefresh).not.toBeNull();
    await stale.backgroundRefresh;
    expect(readLabelCache(cacheFile, gatewayUrl)?.models["anyrouter/gemini-4-neon"]?.magpieLabel).toBe(
      "Gemini 4 Neon · Renamed",
    );

    // 4. New model added to magpie-settings.json misses cache; when probe fails, preserves cached models & falls back to ID.
    writeFileSync(
      settingsFile,
      JSON.stringify({
        model: "magpie/anyrouter/gemini-4-neon",
        customModelsConfig: {
          customModels: {
            "magpie/anyrouter/gemini-4-neon": { modelName: "anyrouter/gemini-4-neon" },
            "magpie/anyrouter/gemini-4-new": { modelName: "anyrouter/gemini-4-new" },
          },
        },
      }),
    );
    probe.mockRejectedValueOnce(new CatalogError("gateway_unreachable"));
    const partialFallback = await loadCatalogWithLabelCache({
      settingsFile,
      gatewayUrl,
      token: "tok",
      labelsCacheFile: cacheFile,
      probe,
      now: () => clock,
    });
    expect(partialFallback.catalog.models.map((m) => [m.id, m.name])).toEqual([
      ["anyrouter/gemini-4-neon", "Gemini 4 Neon · Renamed"],
      ["anyrouter/gemini-4-new", "anyrouter/gemini-4-new"],
    ]);
  });

  it("falls back silently when cache miss backfill hits the bounded timeout", async () => {
    const sockets: Set<import("node:net").Socket> = new Set();
    const slowServer = http.createServer((_req, _res) => {
      // Intentionally never respond to exercise bounded timeout fallback.
    });
    slowServer.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
    const port = (slowServer.address() as AddressInfo).port;

    const settingsFile = join(dir, "settings.json");
    const cacheFile = join(dir, "model-labels.json");
    writeFileSync(
      settingsFile,
      JSON.stringify({
        customModelsConfig: {
          customModels: {
            "magpie/slow/model": { modelName: "slow/model" },
          },
        },
      }),
    );

    try {
      const started = Date.now();
      const result = await loadCatalogWithLabelCache({
        settingsFile,
        gatewayUrl: `http://127.0.0.1:${port}`,
        token: "tok",
        labelsCacheFile: cacheFile,
        missTimeoutMs: 120,
      });
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(result.catalog.models).toEqual([{ id: "slow/model", name: "slow/model", levels: [] }]);
      expect(existsSync(cacheFile)).toBe(false);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }
  });
});
