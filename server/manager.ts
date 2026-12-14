import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { z } from "zod";
import type {
  applyInputSchema,
  ManagerStatus,
  preflightInputSchema,
  PreflightResult,
  PreflightStep,
  restoreInputSchema,
} from "../shared/rpc";
import { settingsSchema, type AgyMagpieSettings } from "../shared/settings";
import {
  describeDefaultPaths,
  describeResolvedPaths,
  resolveAdapterConfig,
  writeAdapterConfig,
  type AdapterConfig,
} from "./config";
import { sanitizeErrorMessage } from "./error-utils";
import { buildManagedCommand, commandsEqual, isOwnManagedCommand, type PluginPaths } from "./paths";
import { checkAdapterFiles, type AdapterProbe } from "./probe";
import { createProviderControl, type PaseoControl } from "./provider-control";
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
const PREFLIGHT_STEPS = ["config", "files", "runtime", "gateway"] as const;

export class AntigravityManager {
  private readonly options: ManagerOptions;
  private pending: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<(status: ManagerStatus) => void>();
  private appliedRevision: string | undefined;
  private rejectedRevision: string | undefined;
  private readonly now: () => string;

  constructor(options: ManagerOptions) {
    this.options = options;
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
    return () => {
      this.listeners.delete(listener);
    };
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
      if (this.lifetime.signal.aborted) {
        throw new Error("Manager closed");
      }
      return operation();
    });
    this.pending = next.catch(() => undefined);
    return next;
  }

  private async readSettings(): Promise<SettingsSnapshot> {
    const settings = await this.options.settings.read();
    const { revision } = settings;
    if (settings.status === "invalid") {
      return {
        values: DEFAULT_SETTINGS,
        config: null,
        error: sanitizeErrorMessage(settings.error, "插件设置无效"),
        revision,
      };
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
    return buildManagedCommand(config.nodeBinary, launcher, paths.adapterConfigPath);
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

  private buildStatus(
    stateRead: StateReadResult,
    currentCommand: string[] | null,
    staticModelsOverride: boolean,
    settings: SettingsSnapshot,
  ): ManagerStatus {
    return deriveManagerStatus({
      stateRead,
      currentCommand,
      desiredCommand: settings.config ? this.commandFor(settings.config) : null,
      staticModelsOverride,
      paths: this.options.paths,
      resolvedPaths: describeResolvedPaths(settings.values),
      defaultPaths: describeDefaultPaths(),
      settingsError: settings.error,
    });
  }

  async status(paseo: PaseoControl): Promise<ManagerStatus> {
    const [settings, current] = await Promise.all([this.readSettings(), createProviderControl(paseo).read()]);
    return this.buildStatus(this.options.store.read(), current.command, current.staticModelsOverride, settings);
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
      writeAdapterConfig(paths.adapterConfigPath, config, { labelsCacheFile: paths.modelLabelsCachePath });

      let { backup } = state;
      if (stateRead.status !== "corrupt" && backup === null && !isOwnManagedCommand(current.command, paths)) {
        backup = { capturedAt: this.now(), hadEntry: current.entry !== undefined, previousCommand: current.command };
      }

      const command = commandsEqual(current.command, desired) ? current.command : await provider.setCommand(desired);
      let nextState: ManagerState = { ...state, managed: true, agyVersion, backup, lastError: null };
      store.write(nextState);
      this.appliedRevision = settings.revision;
      this.rejectedRevision = undefined;

      // Trigger one Paseo discovery refresh so the built-in Antigravity provider picks up the new command.
      try {
        await provider.refreshCatalog();
      } catch (error) {
        nextState = {
          ...nextState,
          lastError: `已应用托管命令，但触发内置 Antigravity 目录刷新失败：${sanitizeErrorMessage(error, "请重试")}`,
        };
        store.write(nextState);
      }

      return this.emitStatus(
        this.buildStatus({ status: "ok", state: nextState }, command, current.staticModelsOverride, settings),
      );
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
      const canRestore =
        stateRead.status === "corrupt" || state.managed || state.backup !== null || isOwnManagedCommand(command, paths);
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
      }
      this.appliedRevision = undefined;
      this.rejectedRevision = undefined;
      return this.emitStatus(
        this.buildStatus(
          clearState ? { status: "ok", state: cleared } : stateRead,
          command,
          current.staticModelsOverride,
          settings,
        ),
      );
    });
  }

  /**
   * Locally syncs `adapter.json` when host settings change while managed.
   * Deliberately touches neither Paseo's `config.json` nor the network; external
   * catalog watchers (such as `paseo-model-sync`) observe `adapter.json` directly.
   */
  syncManagedAdapterConfig(): Promise<boolean> {
    return this.queue(async () => {
      const { paths, store } = this.options;
      const stateRead = store.read();
      if (stateRead.status !== "ok" || !stateRead.state.managed) return false;

      const settings = await this.readSettings();
      if (!settings.config || settings.revision === this.rejectedRevision) return false;
      return writeAdapterConfig(paths.adapterConfigPath, settings.config, {
        labelsCacheFile: paths.modelLabelsCachePath,
      });
    });
  }

  async preflight(input: PreflightInput = {}): Promise<PreflightResult> {
    const { paths, launcher, probe, checkFiles = checkAdapterFiles } = this.options;
    const result: PreflightResult = { ok: false, checkedAt: this.now(), agyVersion: null, gateway: null, steps: [] };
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
    if (!(await runStep("files", "密钥和设置文件检查", () => checkFiles(checkedConfig, paths.root)))) return result;

    const temporary = paths.preflightConfigPath(randomUUID());
    const preflightWriteOptions =
      input.settings === undefined ? { labelsCacheFile: paths.modelLabelsCachePath } : undefined;
    try {
      if (
        !(await runStep("runtime", "Node 与 AGY 启动检查", async () => {
          writeAdapterConfig(temporary, checkedConfig, preflightWriteOptions);
          result.agyVersion = await probe.checkVersion(checkedConfig, launcher, temporary, this.lifetime.signal);
          return result.agyVersion;
        }))
      ) {
        return result;
      }

      result.ok = await runStep("gateway", "Magpie 网关与本地模型检查", async () => {
        result.gateway = await probe.checkGateway(checkedConfig, launcher, temporary, this.lifetime.signal);
        return `本地 ${result.gateway.localModelCount} 个 / 网关 ${result.gateway.remoteModelCount} 个（匹配 ${result.gateway.matchedModelCount} 个），默认模型 ${result.gateway.defaultModel ?? "未指定"}，默认思考档位 ${result.gateway.defaultLevel ?? "未指定"}`;
      });
      return result;
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
