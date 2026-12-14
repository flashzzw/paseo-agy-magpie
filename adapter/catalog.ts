/**
 * Local-first Magpie model catalog reader for `agy acp` startup, with a bounded
 * gateway label cache (`magpie_label` > `display_name` > `name`) and an on-demand
 * `/v1/models` gateway health probe for Settings Preflight.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname } from "node:path";
import { normalizeGatewayUrl, stripBom } from "./config.ts";

const SETTINGS_PAYLOAD = "settings_invalid_payload";
const GATEWAY_PAYLOAD = "gateway_invalid_payload";
const MAX_GATEWAY_BYTES = 4 * 1024 * 1024;
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const LABEL_CACHE_VERSION = 1;
export const DEFAULT_LABEL_MISS_TIMEOUT_MS = 800;
export const DEFAULT_LABEL_STALE_TTL_MS = 10 * 60 * 1000;
const BACKGROUND_REFRESH_TIMEOUT_MS = 3_000;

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

export interface RemoteModelLabel {
  readonly magpieLabel: string | null;
  readonly displayName: string | null;
  readonly name: string | null;
}

export interface LabelCache {
  readonly version: 1;
  readonly gatewayUrl: string;
  readonly updatedAt: string;
  readonly models: Readonly<Record<string, RemoteModelLabel>>;
}

export interface GatewayProbeResult {
  readonly remoteModelCount: number;
  readonly remoteModelIds: readonly string[];
  readonly remoteLabels: Readonly<Record<string, RemoteModelLabel>>;
}

export interface ProbeGatewayOptions {
  readonly signal?: AbortSignal;
  readonly unrefSocket?: boolean;
}

export interface GatewayCheckReport {
  readonly localModelCount: number;
  readonly remoteModelCount: number;
  readonly matchedModelCount: number;
  readonly defaultModel: string;
  readonly defaultLevel: string;
}

export interface LoadCatalogWithLabelsOptions {
  readonly settingsFile: string;
  readonly gatewayUrl: string;
  readonly token: string;
  readonly labelsCacheFile: string | null;
  readonly missTimeoutMs?: number;
  readonly staleTtlMs?: number;
  readonly probe?: typeof probeGateway;
  readonly now?: () => number;
}

export interface LoadedCatalogResult {
  readonly catalog: Catalog;
  readonly backgroundRefresh: Promise<void> | null;
  readonly cancelBackgroundRefresh: () => void;
}

interface MagpieEntry {
  readonly modelId: string;
  readonly thinkingLevel: string | null;
  readonly label: string | null;
}

interface ParsedLocalSettings {
  readonly sortedIds: readonly string[];
  readonly explicitLabels: ReadonlyMap<string, string>;
  readonly levelsByModel: ReadonlyMap<string, readonly string[]>;
  readonly defaultModel: string;
  readonly defaultLevel: string;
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

function optionalTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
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

/**
 * Selects the best display name from a cached remote gateway model entry.
 * Priority: `magpie_label` > `display_name` > `name`.
 */
export function preferredCachedLabel(entry: RemoteModelLabel | undefined): string | null {
  if (!entry) return null;
  return entry.magpieLabel ?? entry.displayName ?? entry.name ?? null;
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

function parseLocalSettings(settingsFile: string): ParsedLocalSettings {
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

  const sortedIds = [...baseModelIds].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const explicitLabels = new Map<string, string>();
  const orderedLevels = new Map<string, readonly string[]>();
  for (const modelId of sortedIds) {
    const label = baseLabels.get(modelId) ?? anyLabels.get(modelId);
    if (label !== undefined) {
      explicitLabels.set(modelId, label);
    }
    orderedLevels.set(modelId, orderLevels(levelsByModel.get(modelId) ?? []));
  }

  const selectedEntry = selectedAlias ? entries.get(selectedAlias) : undefined;
  let defaultModel: string;
  let defaultLevel: string;
  if (selectedEntry && baseModelIds.has(selectedEntry.modelId)) {
    defaultModel = selectedEntry.modelId;
    defaultLevel = selectedEntry.thinkingLevel ?? "auto";
  } else {
    defaultModel = sortedIds[0]!;
    defaultLevel = "auto";
  }

  const selectedLevels = orderedLevels.get(defaultModel) ?? [];
  if (defaultLevel !== "auto" && !selectedLevels.includes(defaultLevel)) {
    defaultLevel = "auto";
  }

  return {
    sortedIds,
    explicitLabels,
    levelsByModel: orderedLevels,
    defaultModel,
    defaultLevel,
  };
}

function buildCatalogFromParsed(
  parsed: ParsedLocalSettings,
  cachedLabels?: Readonly<Record<string, RemoteModelLabel>> | null,
): Catalog {
  const models: CatalogModel[] = parsed.sortedIds.map((modelId) => {
    const explicit = parsed.explicitLabels.get(modelId);
    const cached = cachedLabels ? preferredCachedLabel(cachedLabels[modelId]) : null;
    return Object.freeze({
      id: modelId,
      name: explicit ?? cached ?? modelId,
      levels: parsed.levelsByModel.get(modelId) ?? Object.freeze([]),
    });
  });
  return createCatalog(models, parsed.defaultModel, parsed.defaultLevel);
}

/**
 * Loads the model list and reasoning presets from local `magpie-settings.json`,
 * optionally filling missing display names from a cached gateway label map.
 * Priority per model: explicit `magpie-settings.json` label > cached gateway label > modelId.
 */
export function loadLocalCatalog(
  settingsFile: string,
  cachedLabels?: Readonly<Record<string, RemoteModelLabel>> | null,
): Catalog {
  return buildCatalogFromParsed(parseLocalSettings(settingsFile), cachedLabels);
}

/**
 * Reads a gateway-scoped model label cache file.
 * Returns `null` silently on missing, unreadable, corrupt, outdated, or mismatched-gateway files.
 */
export function readLabelCache(cacheFile: string | null, expectedGatewayUrl: string): LabelCache | null {
  if (!cacheFile) return null;
  let normalizedExpected: string;
  try {
    normalizedExpected = normalizeGatewayUrl(expectedGatewayUrl);
  } catch {
    return null;
  }

  let decoded: unknown;
  try {
    const rawBytes = readFileSync(cacheFile);
    const rawText = stripBom(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes));
    decoded = JSON.parse(rawText);
  } catch {
    return null;
  }

  if (!isPlainObject(decoded) || decoded.version !== LABEL_CACHE_VERSION) {
    return null;
  }
  if (typeof decoded.gatewayUrl !== "string") {
    return null;
  }
  let cachedGatewayUrl: string;
  try {
    cachedGatewayUrl = normalizeGatewayUrl(decoded.gatewayUrl);
  } catch {
    return null;
  }
  if (cachedGatewayUrl !== normalizedExpected) {
    return null;
  }
  if (!isPlainObject(decoded.models)) {
    return null;
  }

  const models: Record<string, RemoteModelLabel> = Object.create(null) as Record<string, RemoteModelLabel>;
  for (const [modelId, rawEntry] of Object.entries(decoded.models)) {
    if (!modelId || !isPlainObject(rawEntry)) continue;
    models[modelId] = Object.freeze({
      magpieLabel: optionalTrimmedString(rawEntry.magpieLabel),
      displayName: optionalTrimmedString(rawEntry.displayName),
      name: optionalTrimmedString(rawEntry.name),
    });
  }

  const updatedAt = typeof decoded.updatedAt === "string" ? decoded.updatedAt : "";
  return Object.freeze({
    version: LABEL_CACHE_VERSION,
    gatewayUrl: cachedGatewayUrl,
    updatedAt,
    models: Object.freeze(models),
  });
}

/**
 * Atomically writes the gateway-scoped model label cache with owner-only permissions.
 * Best-effort: swallows I/O errors and returns `false` rather than disrupting adapter execution.
 */
export function writeLabelCache(
  cacheFile: string,
  gatewayUrl: string,
  remoteLabels: Readonly<Record<string, RemoteModelLabel>>,
  now: () => string = () => new Date().toISOString(),
): boolean {
  let normalizedGateway: string;
  try {
    normalizedGateway = normalizeGatewayUrl(gatewayUrl);
  } catch {
    return false;
  }

  const sortedModels: Record<string, RemoteModelLabel> = {};
  for (const modelId of Object.keys(remoteLabels).sort()) {
    const entry = remoteLabels[modelId];
    if (!entry) continue;
    sortedModels[modelId] = {
      magpieLabel: optionalTrimmedString(entry.magpieLabel),
      displayName: optionalTrimmedString(entry.displayName),
      name: optionalTrimmedString(entry.name),
    };
  }

  const payload = {
    version: LABEL_CACHE_VERSION,
    gatewayUrl: normalizedGateway,
    updatedAt: now(),
    models: sortedModels,
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const temporary = `${cacheFile}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(cacheFile), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, serialized, { mode: 0o600, flag: "wx" });
    renameSync(temporary, cacheFile);
    return true;
  } catch {
    return false;
  } finally {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

/**
 * On-demand health, authentication, and label metadata probe against `<gatewayUrl>/v1/models`.
 * Never follows redirects (preventing credential leaks) and never uses system proxies.
 */
export async function probeGateway(
  gatewayUrl: string,
  token: string,
  timeoutMs: number = 5_000,
  options: ProbeGatewayOptions = {},
): Promise<GatewayProbeResult> {
  let endpoint: URL;
  try {
    endpoint = new URL(`${normalizeGatewayUrl(gatewayUrl)}/v1/models`);
  } catch {
    throw new CatalogError("gateway_invalid_url");
  }

  if (options.signal?.aborted) {
    throw new CatalogError("gateway_unreachable");
  }

  const client = endpoint.protocol === "https:" ? https : http;
  const payload = await new Promise<Buffer>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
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

    const onAbort = () => {
      req.destroy();
      finish(() => rejectPromise(new CatalogError("gateway_unreachable")));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    if (options.unrefSocket) {
      req.on("socket", (socket) => {
        socket.unref();
      });
    }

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
  const remoteLabels: Record<string, RemoteModelLabel> = Object.create(null) as Record<string, RemoteModelLabel>;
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
    remoteLabels[modelId] = Object.freeze({
      magpieLabel: optionalTrimmedString(item.magpie_label),
      displayName: optionalTrimmedString(item.display_name),
      name: optionalTrimmedString(item.name),
    });
  }

  return Object.freeze({
    remoteModelCount: remoteModelIds.length,
    remoteModelIds: Object.freeze(remoteModelIds.sort()),
    remoteLabels: Object.freeze(remoteLabels),
  });
}

function isCacheStale(cache: LabelCache, nowMs: number, staleTtlMs: number): boolean {
  if (staleTtlMs <= 0) return true;
  const parsedMs = Date.parse(cache.updatedAt);
  if (!Number.isFinite(parsedMs)) return true;
  return nowMs - parsedMs >= staleTtlMs;
}

/**
 * Loads the startup catalog from local `magpie-settings.json` and resolves missing display names
 * through the local gateway label cache:
 * - If every model already has an explicit `label` in `magpie-settings.json`: zero cache/network I/O.
 * - If every unlabeled model hits `labelsCacheFile`: zero blocking network I/O (with optional
 *   non-blocking, abortable background refresh when the cache exceeds `staleTtlMs`).
 * - If the cache is missing or lacks any unlabeled model: performs a bounded `missTimeoutMs`
 *   (default 800ms) `/v1/models` fetch, persists the cache on success, and falls back silently on failure.
 */
export async function loadCatalogWithLabelCache(
  options: LoadCatalogWithLabelsOptions,
): Promise<LoadedCatalogResult> {
  const parsed = parseLocalSettings(options.settingsFile);
  const unlabeledIds = parsed.sortedIds.filter((modelId) => !parsed.explicitLabels.has(modelId));
  const noop = () => {};

  if (unlabeledIds.length === 0) {
    return {
      catalog: buildCatalogFromParsed(parsed, null),
      backgroundRefresh: null,
      cancelBackgroundRefresh: noop,
    };
  }

  const probe = options.probe ?? probeGateway;
  const now = options.now ?? (() => Date.now());
  const missTimeoutMs = options.missTimeoutMs ?? DEFAULT_LABEL_MISS_TIMEOUT_MS;
  const staleTtlMs = options.staleTtlMs ?? DEFAULT_LABEL_STALE_TTL_MS;

  const cached = readLabelCache(options.labelsCacheFile, options.gatewayUrl);
  const hasMiss =
    !cached || unlabeledIds.some((modelId) => !Object.prototype.hasOwnProperty.call(cached.models, modelId));

  if (hasMiss) {
    try {
      const remote = await probe(options.gatewayUrl, options.token, missTimeoutMs);
      if (options.labelsCacheFile) {
        writeLabelCache(options.labelsCacheFile, options.gatewayUrl, remote.remoteLabels, () =>
          new Date(now()).toISOString(),
        );
      }
      return {
        catalog: buildCatalogFromParsed(parsed, remote.remoteLabels),
        backgroundRefresh: null,
        cancelBackgroundRefresh: noop,
      };
    } catch {
      return {
        catalog: buildCatalogFromParsed(parsed, cached?.models ?? null),
        backgroundRefresh: null,
        cancelBackgroundRefresh: noop,
      };
    }
  }

  const catalog = buildCatalogFromParsed(parsed, cached.models);
  if (options.labelsCacheFile && isCacheStale(cached, now(), staleTtlMs)) {
    const controller = new AbortController();
    const cacheFile = options.labelsCacheFile;
    const backgroundRefresh = probe(options.gatewayUrl, options.token, BACKGROUND_REFRESH_TIMEOUT_MS, {
      signal: controller.signal,
      unrefSocket: true,
    })
      .then((remote) => {
        if (!controller.signal.aborted) {
          writeLabelCache(cacheFile, options.gatewayUrl, remote.remoteLabels, () =>
            new Date(now()).toISOString(),
          );
        }
      })
      .catch(() => {
        // Best-effort background refresh; never surface errors to ACP runtime.
      });
    return {
      catalog,
      backgroundRefresh,
      cancelBackgroundRefresh: () => controller.abort(),
    };
  }

  return {
    catalog,
    backgroundRefresh: null,
    cancelBackgroundRefresh: noop,
  };
}

export async function checkGatewayHealth(
  gatewayUrl: string,
  token: string,
  settingsFile: string,
  timeoutMs: number = 5_000,
  labelsCacheFile: string | null = null,
): Promise<GatewayCheckReport> {
  const local = loadLocalCatalog(settingsFile);
  const remote = await probeGateway(gatewayUrl, token, timeoutMs);
  if (labelsCacheFile) {
    writeLabelCache(labelsCacheFile, gatewayUrl, remote.remoteLabels);
  }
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
