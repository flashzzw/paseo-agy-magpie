import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CatalogError, checkGatewayHealth, loadLocalCatalog, probeGateway } from "../catalog.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agy-magpie-catalog-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("adapter/catalog (D1 local-only + on-demand probe)", () => {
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

  it("rejects empty or malformed local settings", () => {
    const settingsFile = join(dir, "bad.json");
    writeFileSync(settingsFile, JSON.stringify({ customModelsConfig: { customModels: {} } }));
    expect(() => loadLocalCatalog(settingsFile)).toThrow(CatalogError);

    writeFileSync(
      settingsFile,
      JSON.stringify({ customModelsConfig: { customModels: { "magpie/bad": { modelName: 42 } } } }),
    );
    expect(() => loadLocalCatalog(settingsFile)).toThrow("field=customModelsConfig.customModels.magpie/bad.modelName");

    writeFileSync(settingsFile, JSON.stringify({ customModelsConfig: { customModels: {
      "magpie/m/one:high": { modelName: "m/one", thinkingLevel: "high" },
    } } }));
    expect(() => loadLocalCatalog(settingsFile)).toThrow("settings_no_models");
  });

  it("probes remote /v1/models, refuses redirects, rejects duplicates, and computes gateway health", async () => {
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
      res.end(JSON.stringify({ data: [{ id: "m/one" }, { id: "m/remote" }] }));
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
      });
      expect(await checkGatewayHealth(baseUrl, "tok", settingsFile)).toEqual({
        localModelCount: 2,
        remoteModelCount: 2,
        matchedModelCount: 1,
        defaultModel: "m/one",
        defaultLevel: "high",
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
});
