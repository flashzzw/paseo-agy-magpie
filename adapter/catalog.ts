/**
 * Local-only Magpie model catalog reader for `agy acp` startup (D1),
 * plus an on-demand `/v1/models` gateway health probe for Settings Preflight.
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { normalizeGatewayUrl, stripBom } from "./config.ts";

const SETTINGS_PAYLOAD = "settings_invalid_payload";
const GATEWAY_PAYLOAD = "gateway_invalid_payload";
const MAX_GATEWAY_BYTES = 4 * 1024 * 1024;
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface CatalogErrorOptions {
  statusCode?: number;
  field?: string;
}

export class CatalogError extends Error {
  readonly code: string;
  readonly statusCode: number | null;
  readonly field: string | null;

  constructor(code: string, options: CatalogErrorOptions = {}) {
    const parts = [code];
    if (options.statusCode !== undefined) {
      parts.push(`status=${options.statusCode}`);
    }
    if (options.field !== undefined) {
      parts.push(`field=${options.field}`);
    }
    super(parts.join(": "));
    this.name = "CatalogError";
    this.code = code;
    this.statusCode = options.statusCode ?? null;
    this.field = options.field ?? null;
  }
}

export interface CatalogModel {
  readonly id: string;
  readonly name: string;
  readonly levels: readonly string[];
}

export interface Catalog {
  readonly models: readonly CatalogModel[];
  readonly defaultModel: string;
  readonly defaultLevel: string;
}

export interface GatewayProbeResult {
  readonly remoteModelCount: number;
  readonly remoteModelIds: readonly string[];
}

export interface GatewayCheckReport {
  readonly localModelCount: number;
  readonly remoteModelCount: number;
  readonly matchedModelCount: number;
  readonly defaultModel: string;
  readonly defaultLevel: string;
}

interface MagpieEntry {
  readonly modelId: string;
  readonly thinkingLevel: string | null;
  readonly label: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, field: string, code: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new CatalogError(code, { field });
  }
  return value;
}

function optionalObject(value: unknown, field: string, code: string): Record<string, unknown> | null {
  if (value === undefined || value === null) return null;
  return requireObject(value, field, code);
}

function requireString(value: unknown, field: string, code: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CatalogError(code, { field });
  }
  return value;
}

function optionalString(value: unknown, field: string, code: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new CatalogError(code, { field });
  }
  return value;
}

function orderLevels(levels: readonly string[]): readonly string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const level of levels) {
    if (!seen.has(level)) {
      seen.add(level);
      unique.push(level);
    }
  }
  const ordered = [
    ...EFFORT_ORDER.filter((level) => seen.has(level)),
    ...unique.filter((level) => !(EFFORT_ORDER as readonly string[]).includes(level)),
  ];
  return Object.freeze(ordered);
}

export function createCatalog(models: readonly CatalogModel[], defaultModel: string, defaultLevel: string): Catalog {
  const sorted = [...models].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  if (sorted.length === 0) {
    throw new Error("a catalog must contain at least one model");
  }
  const byId = new Map(sorted.map((model) => [model.id, model]));
  const selected = byId.get(defaultModel);
  if (!selected) {
    throw new Error("defaultModel must name a catalog model");
  }
  if (defaultLevel !== "auto" && !selected.levels.includes(defaultLevel)) {
    throw new Error("defaultLevel must be auto or a selected model level");
  }
  return Object.freeze({
    models: Object.freeze(sorted),
    defaultModel,
    defaultLevel,
  });
}

/**
 * Loads the model list and reasoning presets exclusively from local `magpie-settings.json`.
 * Makes zero network requests so transient gateway outages never block `agy acp` startup.
 */
export function loadLocalCatalog(settingsFile: string): Catalog {
  let rawBytes: Buffer;
  try {
    rawBytes = readFileSync(settingsFile);
  } catch {
    throw new CatalogError("settings_unreadable");
  }

  let rawText: string;
  try {
    rawText = stripBom(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes));
  } catch {
    throw new CatalogError("settings_invalid_json");
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(rawText);
  } catch {
    throw new CatalogError("settings_invalid_json");
  }

  const settings = requireObject(decoded, "settings", SETTINGS_PAYLOAD);
  const customConfig = optionalObject(settings.customModelsConfig, "customModelsConfig", SETTINGS_PAYLOAD);
  const customModels = requireObject(
    customConfig?.customModels ?? {},
    "customModelsConfig.customModels",
    SETTINGS_PAYLOAD,
  );

  const entries = new Map<string, MagpieEntry>();
  const baseModelIds = new Set<string>();
  const levelsByModel = new Map<string, string[]>();
  const baseLabels = new Map<string, string>();
  const anyLabels = new Map<string, string>();

  for (const [alias, rawEntry] of Object.entries(customModels)) {
    if (!alias.startsWith("magpie/")) continue;
    const field = `customModelsConfig.customModels.${alias}`;
    const entryObj = requireObject(rawEntry, field, SETTINGS_PAYLOAD);
    const modelId = requireString(entryObj.modelName, `${field}.modelName`, SETTINGS_PAYLOAD);

    const thinkingField = `${field}.thinkingLevel`;
    const thinkingLevel = optionalString(entryObj.thinkingLevel, thinkingField, SETTINGS_PAYLOAD);
    if (thinkingLevel !== null && !thinkingLevel.trim()) {
      throw new CatalogError(SETTINGS_PAYLOAD, { field: thinkingField });
    }

    const labelRaw = optionalString(entryObj.label, `${field}.label`, SETTINGS_PAYLOAD);
    const label = labelRaw !== null && labelRaw.trim() ? labelRaw.trim() : null;

    entries.set(alias, { modelId, thinkingLevel, label });
    if (thinkingLevel === null && alias === `magpie/${modelId}`) {
      baseModelIds.add(modelId);
      if (label !== null && !baseLabels.has(modelId)) {
        baseLabels.set(modelId, label);
      }
    }
    if (label !== null && !anyLabels.has(modelId)) {
      anyLabels.set(modelId, label);
    }
    if (thinkingLevel !== null) {
      let bucket = levelsByModel.get(modelId);
      if (!bucket) {
        bucket = [];
        levelsByModel.set(modelId, bucket);
      }
      bucket.push(thinkingLevel);
    }
  }

  const selectedAlias = optionalString(settings.model, "model", SETTINGS_PAYLOAD);
  if (baseModelIds.size === 0) {
    throw new CatalogError("settings_no_models");
  }

  const models: CatalogModel[] = [...baseModelIds]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((modelId) =>
      Object.freeze({
        id: modelId,
        name: baseLabels.get(modelId) ?? anyLabels.get(modelId) ?? modelId,
        levels: orderLevels(levelsByModel.get(modelId) ?? []),
      }),
    );

  const byId = new Map(models.map((model) => [model.id, model]));
  const selectedEntry = selectedAlias ? entries.get(selectedAlias) : undefined;
  let defaultModel: string;
  let defaultLevel: string;
  if (selectedEntry && byId.has(selectedEntry.modelId)) {
    defaultModel = selectedEntry.modelId;
    defaultLevel = selectedEntry.thinkingLevel ?? "auto";
  } else {
    defaultModel = models[0]!.id;
    defaultLevel = "auto";
  }

  const selectedModel = byId.get(defaultModel)!;
  if (defaultLevel !== "auto" && !selectedModel.levels.includes(defaultLevel)) {
    defaultLevel = "auto";
  }

  return createCatalog(models, defaultModel, defaultLevel);
}

/**
 * On-demand health and authentication probe against `<gatewayUrl>/v1/models`.
 * Never follows redirects (preventing credential leaks) and never uses system proxies.
 */
export async function probeGateway(
  gatewayUrl: string,
  token: string,
  timeoutMs: number = 5_000,
): Promise<GatewayProbeResult> {
  let endpoint: URL;
  try {
    endpoint = new URL(`${normalizeGatewayUrl(gatewayUrl)}/v1/models`);
  } catch {
    throw new CatalogError("gateway_invalid_url");
  }

  const client = endpoint.protocol === "https:" ? https : http;
  const payload = await new Promise<Buffer>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const req = client.request(
      endpoint.href,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          "Accept-Encoding": "identity",
          Authorization: `Bearer ${token}`,
          "User-Agent": "agy-magpie-probe/1",
        },
        agent: false,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          finish(() => rejectPromise(new CatalogError("gateway_http_error", { statusCode })));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          total += buf.length;
          if (total > MAX_GATEWAY_BYTES) {
            res.destroy();
            req.destroy();
            finish(() => rejectPromise(new CatalogError("gateway_catalog_too_large")));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          finish(() => resolvePromise(Buffer.concat(chunks, total)));
        });
        res.on("error", () => {
          finish(() => rejectPromise(new CatalogError("gateway_unreachable")));
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish(() => rejectPromise(new CatalogError("gateway_unreachable")));
    }, Math.max(1, timeoutMs));
    timer.unref?.();

    req.on("error", () => {
      finish(() => rejectPromise(new CatalogError("gateway_unreachable")));
    });
    req.end();
  });

  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
  } catch {
    throw new CatalogError("gateway_invalid_json");
  }

  if (!isPlainObject(decoded) || !Array.isArray(decoded.data)) {
    throw new CatalogError(GATEWAY_PAYLOAD, { field: "data" });
  }

  const seen = new Set<string>();
  const remoteModelIds: string[] = [];
  for (let index = 0; index < decoded.data.length; index += 1) {
    const item = decoded.data[index];
    if (!isPlainObject(item)) {
      throw new CatalogError(GATEWAY_PAYLOAD, { field: `data.${index}` });
    }
    const modelId = requireString(item.id, "id", GATEWAY_PAYLOAD);
    if (seen.has(modelId)) {
      throw new CatalogError(GATEWAY_PAYLOAD, { field: `duplicate id ${modelId}` });
    }
    seen.add(modelId);
    remoteModelIds.push(modelId);
  }

  return Object.freeze({
    remoteModelCount: remoteModelIds.length,
    remoteModelIds: Object.freeze(remoteModelIds.sort()),
  });
}

export async function checkGatewayHealth(
  gatewayUrl: string,
  token: string,
  settingsFile: string,
  timeoutMs: number = 5_000,
): Promise<GatewayCheckReport> {
  const local = loadLocalCatalog(settingsFile);
  const remote = await probeGateway(gatewayUrl, token, timeoutMs);
  const remoteSet = new Set(remote.remoteModelIds);
  const matchedModelCount = local.models.filter((model) => remoteSet.has(model.id)).length;
  return Object.freeze({
    localModelCount: local.models.length,
    remoteModelCount: remote.remoteModelCount,
    matchedModelCount,
    defaultModel: local.defaultModel,
    defaultLevel: local.defaultLevel,
  });
}
