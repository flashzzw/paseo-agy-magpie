import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import type {
  applyInputSchema,
  CatalogSummary,
  ManagerStatus,
  preflightInputSchema,
  PreflightResult,
  PreflightStep,
  restoreInputSchema,
} from "../shared/rpc";
import { settingsSchema, type AgyMagpieSettings } from "../shared/settings";
import { describeDefaultPaths, describeResolvedPaths, resolveAdapterConfig, writeAdapterConfig, type AdapterConfig } from "./config";
import { sanitizeErrorMessage } from "./error-utils";
import { buildManagedCommand, commandsEqual, isOwnManagedCommand, type PluginPaths } from "./paths";
import { checkAdapterFiles, type AdapterProbe } from "./probe";
import { createProviderControl, type AntigravityProviderControl, type PaseoControl } from "./provider-control";
import { emptyState, type ManagerState, type StateReadResult, type StateStore } from "./state";
import { deriveManagementMode, deriveManagerStatus } from "./status";

export interface SettingsReader {
  read(): Promise<
    | { status: "ready"; revision: string; values: AgyMagpieSettings }
    | { status: "invalid"; revision: string; error: string }
  >;
}

export interface ManagerOptions {
  paths: PluginPaths;
  launcher: string;
  store: StateStore;
  probe: AdapterProbe;
  settings: SettingsReader;
  checkFiles?: typeof checkAdapterFiles;
  now?: () => string;
}

type ApplyOptions = z.input<typeof applyInputSchema>;
type RestoreOptions = z.input<typeof restoreInputSchema>;
type PreflightInput = z.input<typeof preflightInputSchema>;
type SettingsSnapshot = {
  values: AgyMagpieSettings;
  config: AdapterConfig | null;
  error: string | null;
  revision: string;
};

const DEFAULT_SETTINGS = settingsSchema.parse({});
const EXTERNAL_OVERRIDE = "内置 antigravity.command 已被外部修改，请先选择「重新接管」或「放弃托管」。";
const PREFLIGHT_STEPS = ["config", "files", "runtime", "catalog"] as const;

type CatalogUpdate = { state: ManagerState; refreshed: boolean };

export class AntigravityManager {
  private pending: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<(status: ManagerStatus) => void>();
  private refreshedSinceStart = false;
  private appliedRevision: string | undefined;
  private rejectedRevision: string | undefined;
  private readonly now: () => string;

  constructor(private readonly options: ManagerOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  get appliedSettingsRevision(): string | undefined {
    return this.appliedRevision;
  }

  get rejectedSettingsRevision(): string | undefined {
    return this.rejectedRevision;
  }

  close(): Promise<unknown> {
    this.lifetime.abort();
    this.listeners.clear();
    return this.pending;
  }

  subscribeStatus(listener: (status: ManagerStatus) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emitStatus(status: ManagerStatus): ManagerStatus {
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch {
        // A disconnected or faulty subscriber must not affect the write or other subscribers.
      }
    }
    return status;
  }

  private queue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const next = this.pending.then(() => {
      this.lifetime.signal.throwIfAborted();
      return operation();
    });
    this.pending = next.catch(() => undefined);
    return next;
  }

  private async readSettings(): Promise<SettingsSnapshot> {
    const settings = await this.options.settings.read();
    const { revision } = settings;
    if (settings.status === "invalid") {
      return { values: DEFAULT_SETTINGS, config: null, error: sanitizeErrorMessage(settings.error, "插件设置无效"), revision };
    }
    const { values } = settings;
    try {
      return { values, config: resolveAdapterConfig(values), error: null, revision };
    } catch (error) {
      return { values, config: null, error: sanitizeErrorMessage(error, "插件设置无效"), revision };
    }
  }

  private commandFor(config: AdapterConfig): string[] {
    const { launcher, paths } = this.options;
    return buildManagedCommand(config.pythonBinary, launcher, paths.adapterConfigPath);
  }

  private async checkVersionWithTemporaryConfig(config: AdapterConfig): Promise<string> {
    const { paths, launcher, probe } = this.options;
    const temporary = paths.preflightConfigPath(randomUUID());
    try {
      writeAdapterConfig(temporary, config);
      return await probe.checkVersion(config, launcher, temporary, this.lifetime.signal);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private buildStatus(stateRead: StateReadResult, currentCommand: string[] | null, settings: SettingsSnapshot): ManagerStatus {
    return deriveManagerStatus({
      stateRead,
      currentCommand,
      desiredCommand: settings.config ? this.commandFor(settings.config) : null,
      paths: this.options.paths,
      resolvedPaths: describeResolvedPaths(settings.values),
      defaultPaths: describeDefaultPaths(),
      settings: settings.values,
      settingsError: settings.error,
    });
  }

  async status(paseo: PaseoControl): Promise<ManagerStatus> {
    const [settings, current] = await Promise.all([this.readSettings(), createProviderControl(paseo).read()]);
    return this.buildStatus(this.options.store.read(), current.command, settings);
  }

  apply(paseo: PaseoControl, input: ApplyOptions = {}): Promise<ManagerStatus> {
    return this.queue(async () => {
      const { paths, store } = this.options;
      const settings = await this.readSettings();
      const { config } = settings;
      if (!config) {
        this.rejectedRevision = settings.revision;
        throw new Error(`请先完善插件设置：${settings.error}`);
      }

      const stateRead = store.read();
      if (stateRead.status === "corrupt" && !input.acknowledgeCorruptState) {
        this.rejectedRevision = settings.revision;
        throw new Error("插件状态文件 state.json 已损坏，继续覆盖可能无法保留接管前的原始备份，请明确确认后再接管。");
      }
      const { state } = stateRead;
      const provider = createProviderControl(paseo);
      const current = await provider.read();
      const desired = this.commandFor(config);
      if (deriveManagementMode(state, current.command, desired, paths) === "external_override" && !input.force) {
        this.rejectedRevision = settings.revision;
        throw new Error(EXTERNAL_OVERRIDE);
      }

      let agyVersion = state.agyVersion;
      if (!input.skipVersionCheck) {
        try {
          agyVersion = await this.checkVersionWithTemporaryConfig(config);
        } catch (error) {
          this.rejectedRevision = settings.revision;
          throw error;
        }
      }
      writeAdapterConfig(paths.adapterConfigPath, config);

      let { backup } = state;
      if (stateRead.status !== "corrupt" && backup === null && !isOwnManagedCommand(current.command, paths)) {
        backup = { capturedAt: this.now(), hadEntry: current.entry !== undefined, previousCommand: current.command };
      }

      const command = commandsEqual(current.command, desired) ? current.command : await provider.setCommand(desired);
      const applied: ManagerState = { ...state, managed: true, agyVersion, backup, lastError: null };
      store.write(applied);
      this.appliedRevision = settings.revision;
      this.rejectedRevision = undefined;

      const update = await this.probeAndRefreshLocked(provider, config, applied, true);
      return this.emitStatus(this.buildStatus({ status: "ok", state: update.state }, command, settings));
    });
  }

  restore(paseo: PaseoControl, input: RestoreOptions = {}): Promise<ManagerStatus> {
    return this.queue(async () => {
      const target = input.target ?? "backup";
      const { store, paths } = this.options;
      const provider = createProviderControl(paseo);
      const stateRead = store.read();
      const { state } = stateRead;
      const [settings, current] = await Promise.all([this.readSettings(), provider.read()]);

      let command = current.command;
      const cleared = emptyState();
      if (stateRead.status === "corrupt" && target === "backup") {
        throw new Error("插件状态文件 state.json 已损坏，无法读取接管前的备份，请选择「恢复默认」或「放弃托管」。");
      }
      const canRestore = stateRead.status === "corrupt" || state.managed || state.backup !== null || isOwnManagedCommand(command, paths);
      if (target !== "abandon" && canRestore) {

        const targetCommand = target === "backup" ? (state.backup?.previousCommand ?? null) : null;
        if (targetCommand === null) {
          command = await provider.clearCommandPreservingExtras(current);
        } else if (!commandsEqual(command, targetCommand)) {
          command = await provider.setCommand(targetCommand);
        }
        try {
          await provider.refreshCatalog();
        } catch (error) {
          cleared.lastError = `已还原配置，但刷新内置 Antigravity 目录失败：${sanitizeErrorMessage(error, "请手动刷新")}`;
        }
      }

      const clearState = target === "abandon" || canRestore;
      if (clearState) {
        store.write(cleared);
        this.refreshedSinceStart = false;
      }
      this.appliedRevision = undefined;
      this.rejectedRevision = undefined;
      return this.emitStatus(this.buildStatus(clearState ? { status: "ok", state: cleared } : stateRead, command, settings));
    });
  }

  refresh(paseo: PaseoControl): Promise<ManagerStatus> {
    return this.queue(async () => {
      const { paths, store } = this.options;
      const { state } = store.read();
      if (!state.managed) throw new Error("请先接管内置 Antigravity，再刷新模型目录。");

      const provider = createProviderControl(paseo);
      const [settings, current] = await Promise.all([this.readSettings(), provider.read()]);
      const desired = settings.config ? this.commandFor(settings.config) : null;
      if (deriveManagementMode(state, current.command, desired, paths) === "external_override") {
        throw new Error(EXTERNAL_OVERRIDE);
      }
      if (!settings.config || !desired) throw new Error(`请先完善插件设置：${settings.error}`);

      const commandChanged = !commandsEqual(current.command, desired);
      if (commandChanged) await this.checkVersionWithTemporaryConfig(settings.config);
      writeAdapterConfig(paths.adapterConfigPath, settings.config);
      const command = commandChanged ? await provider.setCommand(desired) : current.command;
      this.appliedRevision = settings.revision;
      this.rejectedRevision = undefined;
      const update = await this.probeAndRefreshLocked(provider, settings.config, state, true);
      return this.emitStatus(this.buildStatus({ status: "ok", state: update.state }, command, settings));
    });
  }

  async preflight(input: PreflightInput = {}): Promise<PreflightResult> {
    const { paths, launcher, probe, checkFiles = checkAdapterFiles } = this.options;
    const result: PreflightResult = { ok: false, checkedAt: this.now(), agyVersion: null, catalog: null, steps: [] };
    const runStep = async (
      id: PreflightStep["id"],
      summary: string,
      run: () => string | void | Promise<string | void>,
    ) => {
      try {
        const detail = await run();
        result.steps.push({ id, status: "pass", summary, detail: detail ?? null });
        return true;
      } catch (error) {
        result.steps.push({ id, status: "fail", summary: `${summary}失败`, detail: sanitizeErrorMessage(error) });
        for (const skipped of PREFLIGHT_STEPS.slice(result.steps.length)) {
          result.steps.push({ id: skipped, status: "skip", summary: "前置检查未通过", detail: null });
        }
        return false;
      }
    };

    let config: AdapterConfig | undefined;
    const configPassed = await runStep("config", "插件配置校验", async () => {
      if (input.settings !== undefined) {
        config = resolveAdapterConfig(settingsSchema.parse(input.settings));
      } else {
        const saved = await this.readSettings();
        if (!saved.config) throw new Error(saved.error ?? "插件设置无效");
        config = saved.config;
      }
    });
    if (!configPassed || !config) return result;
    const checkedConfig = config;
    if (!await runStep("files", "密钥和设置文件检查", () => checkFiles(checkedConfig, paths.root))) return result;

    const temporary = paths.preflightConfigPath(randomUUID());
    try {
      if (!await runStep("runtime", "AGY 启动检查", async () => {
        writeAdapterConfig(temporary, checkedConfig);
        result.agyVersion = await probe.checkVersion(checkedConfig, launcher, temporary, this.lifetime.signal);
        return result.agyVersion;
      })) return result;

      result.ok = await runStep("catalog", "Magpie 模型目录检查", async () => {
        result.catalog = (await probe.readCatalog(checkedConfig, launcher, temporary, this.lifetime.signal)).summary;
        return `共 ${result.catalog.modelCount} 个模型，默认模型 ${result.catalog.defaultModel ?? "未指定"}，默认思考档位 ${result.catalog.defaultLevel ?? "未指定"}`;
      });
      return result;
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  backgroundTick(paseo: PaseoControl, options: { forceRefresh?: boolean } = {}): Promise<{
    ran: boolean;
    refreshed: boolean;
    error: string | null;
    suspend?: boolean;
  }> {
    return this.queue(async () => {
      const { paths, store } = this.options;
      const stateRead = store.read();
      const { state } = stateRead;
      const skipped = { ran: false, refreshed: false, error: null };
      if (stateRead.status === "corrupt" || !state.managed) return { ...skipped, suspend: true };

      const provider = createProviderControl(paseo);
      const [settings, current] = await Promise.all([this.readSettings(), provider.read()]);
      const desired = settings.config ? this.commandFor(settings.config) : null;
      if (deriveManagementMode(state, current.command, desired, paths) === "external_override") {
        this.emitStatus(this.buildStatus(stateRead, current.command, settings));
        return { ...skipped, suspend: true };
      }
      if (!settings.config || !desired) return skipped;

      let command = current.command;
      const commandChanged = !commandsEqual(command, desired);
      try {
        if (commandChanged) await this.checkVersionWithTemporaryConfig(settings.config);
        writeAdapterConfig(paths.adapterConfigPath, settings.config);
        if (commandChanged) command = await provider.setCommand(desired);
      } catch (error) {
        const failed = { ...state, lastError: sanitizeErrorMessage(error, "同步内置 Antigravity 失败") };
        if (failed.lastError !== state.lastError) store.write(failed);
        this.emitStatus(this.buildStatus({ status: "ok", state: failed }, command, settings));
        return { ran: true, refreshed: false, error: failed.lastError };
      }
      const force = Boolean(options.forceRefresh || commandChanged || !this.refreshedSinceStart || state.lastError !== null);
      const update = await this.probeAndRefreshLocked(provider, settings.config, state, force);
      if (update.state !== state || update.state.lastError !== null || commandChanged) {
        this.emitStatus(this.buildStatus({ status: "ok", state: update.state }, command, settings));
      }
      return { ran: true, refreshed: update.refreshed, error: update.state.lastError };
    });
  }

  private async probeAndRefreshLocked(
    provider: AntigravityProviderControl,
    config: AdapterConfig,
    state: ManagerState,
    forceRefresh: boolean,
  ): Promise<CatalogUpdate> {
    const { paths, store, launcher, probe } = this.options;
    let summary = state.lastCatalogSummary;
    let next = state;
    let refreshed = false;
    try {
      const catalog = await probe.readCatalog(config, launcher, paths.adapterConfigPath, this.lifetime.signal);
      summary = catalog.summary;
      const hashChanged = state.lastCatalogHash !== catalog.hash;
      if (forceRefresh || hashChanged) {
        try {
          await provider.refreshCatalog();
        } catch (error) {
          throw new Error(`刷新内置 Antigravity 目录失败：${sanitizeErrorMessage(error, "请重试")}`);
        }
        refreshed = true;
        next = {
          ...state,
          lastCatalogHash: catalog.hash,
          lastCatalogSummary: summary,
          lastRefreshedAt: this.now(),
          lastError: null,
        };
      } else if (state.lastError !== null || catalogSummaryChanged(state.lastCatalogSummary, summary)) {
        next = { ...state, lastCatalogSummary: summary, lastError: null };
      }
    } catch (error) {
      const lastError = sanitizeErrorMessage(error, "读取 Magpie 模型目录失败");
      if (state.lastError !== lastError || catalogSummaryChanged(state.lastCatalogSummary, summary)) {
        next = { ...state, lastCatalogSummary: summary, lastError };
      }
    }
    if (next !== state) store.write(next);
    if (refreshed) this.refreshedSinceStart = true;
    return { state: next, refreshed };
  }
}

function catalogSummaryChanged(previous: CatalogSummary | null, next: CatalogSummary | null): boolean {
  if (!previous || !next) return previous !== next;
  return !isDeepStrictEqual({ ...previous, checkedAt: undefined }, { ...next, checkedAt: undefined });
}
