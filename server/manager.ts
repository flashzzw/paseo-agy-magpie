import type { PaseoApi } from "@getpaseo/client";
import { join, resolve, sep } from "node:path";
import {
  TARGET_PROVIDER_ID,
  type BackupSummary,
  type ManagementMode,
  type ManagerStatus,
} from "../shared/rpc";
import type { AgyMagpieSettings } from "../shared/settings";
import { resolveAdapterConfig, writeAdapterConfig, type AdapterConfig } from "./config";
import { sanitizeErrorMessage, type AdapterProbe } from "./probe";
import { emptyState, type ManagerState, type StateStore } from "./state";

export interface PaseoControl {
  config: Pick<PaseoApi["config"], "get" | "patch">;
  providers: Pick<PaseoApi["providers"], "refresh">;
}

export interface SettingsReader {
  read(): Promise<
    | { status: "ready"; revision: string; values: AgyMagpieSettings }
    | { status: "invalid"; revision: string; error: string }
  >;
}

export interface ManagerOptions {
  /** Plugin private data directory, e.g. `~/.paseo/plugin-data/agy-magpie`. */
  root: string;
  /** Absolute path to the materialized `launch.py`. */
  launcher: string;
  /** Absolute path to the generated `adapter.json`. */
  adapterConfigPath: string;
  store: StateStore;
  probe: AdapterProbe;
  settings: SettingsReader;
  now?: () => string;
}

export interface ApplyOptions {
  force?: boolean;
  skipVersionCheck?: boolean;
}

export interface RestoreOptions {
  target?: "backup" | "default";
}

function normalizeForCompare(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathUnder(candidate: string, parentDir: string): boolean {
  const normalizedCandidate = normalizeForCompare(candidate);
  const normalizedParent = normalizeForCompare(parentDir);
  const prefix = normalizedParent.endsWith(sep) ? normalizedParent : `${normalizedParent}${sep}`;
  return normalizedCandidate.startsWith(prefix);
}

/** Builds the `agents.providers.antigravity.command` array managed by this plugin. */
export function buildManagedCommand(
  pythonBinary: string,
  launcher: string,
  adapterConfigPath: string,
): string[] {
  return [pythonBinary, launcher, "--config", adapterConfigPath, "acp"];
}

/** Returns true when `command` points to this plugin's materialized runtime and config. */
export function isOwnManagedCommand(command: readonly string[] | null, root: string): boolean {
  if (!command || command.length !== 5) return false;
  if (command[2] !== "--config" || command[4] !== "acp") return false;
  const launcher = command[1];
  const configPath = command[3];
  if (!launcher || !configPath) return false;
  const runtimeDir = join(root, "runtime");
  const expectedConfig = join(root, "adapter.json");
  return (
    isPathUnder(launcher, runtimeDir) &&
    normalizeForCompare(configPath) === normalizeForCompare(expectedConfig)
  );
}

export function commandsEqual(
  left: readonly string[] | null,
  right: readonly string[] | null,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function extractCommand(provider: unknown): string[] | null {
  if (!provider || typeof provider !== "object" || Array.isArray(provider)) return null;
  const raw = (provider as Record<string, unknown>).command;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  if (!raw.every((item): item is string => typeof item === "string" && item.length > 0)) {
    return null;
  }
  return [...raw];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneWithoutCommand(provider: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(provider)) {
    if (key !== "command") next[key] = value;
  }
  return next;
}

function hasAntigravityMetadata(config: Record<string, unknown>): boolean {
  const metadata = config.metadataGeneration;
  if (!isRecord(metadata) || !Array.isArray(metadata.providers)) return false;
  return metadata.providers.some(
    (entry) => isRecord(entry) && entry.provider === TARGET_PROVIDER_ID,
  );
}

/**
 * Coordinates Paseo's built-in `antigravity.command` override, restore backup,
 * and Magpie catalog refresh behind one serialized queue.
 */
export class AntigravityManager {
  private pending: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private refreshedSinceStart = false;
  private readonly now: () => string;

  constructor(private readonly options: ManagerOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  close(): Promise<unknown> {
    this.lifetime.abort();
    return this.pending;
  }

  private queue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const next = this.pending.then(operation);
    this.pending = next.catch(() => undefined);
    return next;
  }

  private async readSettingsSafe(): Promise<
    | { ok: true; values: AgyMagpieSettings; config: AdapterConfig | null; configError: string | null }
    | { ok: false; error: string }
  > {
    const state = await this.options.settings.read();
    if (state.status !== "ready") {
      return { ok: false, error: state.error };
    }
    try {
      const config = resolveAdapterConfig(state.values);
      return { ok: true, values: state.values, config, configError: null };
    } catch (error) {
      return {
        ok: true,
        values: state.values,
        config: null,
        configError: sanitizeErrorMessage(error, "插件配置无效"),
      };
    }
  }

  private async readCurrentConfig(paseo: PaseoControl) {
    const { config } = await paseo.config.get();
    const rawConfig = config as unknown as Record<string, unknown>;
    const providers = isRecord(rawConfig.providers) ? rawConfig.providers : {};
    const entry = isRecord(providers[TARGET_PROVIDER_ID]) ? providers[TARGET_PROVIDER_ID] : undefined;
    return {
      rawConfig,
      entry,
      command: extractCommand(entry),
    };
  }

  private buildStatus(
    state: ManagerState,
    currentCommand: string[] | null,
    settingsResult: Awaited<ReturnType<AntigravityManager["readSettingsSafe"]>>,
  ): ManagerStatus {
    const desiredCommand =
      settingsResult.ok && settingsResult.config
        ? buildManagedCommand(
            settingsResult.config.pythonBinary,
            this.options.launcher,
            this.options.adapterConfigPath,
          )
        : null;

    const ownCurrent = isOwnManagedCommand(currentCommand, this.options.root);
    let mode: ManagementMode;
    if (!state.managed) {
      mode = ownCurrent ? "outdated" : "unmanaged";
    } else if (currentCommand && desiredCommand && commandsEqual(currentCommand, desiredCommand)) {
      mode = "active";
    } else if (ownCurrent) {
      mode = "outdated";
    } else {
      mode = "external_override";
    }

    const canRestore = Boolean(state.managed || state.backup !== null || ownCurrent);
    const settingsError = !settingsResult.ok
      ? settingsResult.error
      : settingsResult.configError;

    return {
      targetProvider: TARGET_PROVIDER_ID,
      mode,
      managed: state.managed,
      canRestore,
      currentCommand,
      desiredCommand,
      adapterConfigPath: this.options.adapterConfigPath,
      backup: state.backup,
      autoRefreshEnabled: settingsResult.ok ? settingsResult.values.autoRefreshEnabled : true,
      refreshIntervalSeconds: settingsResult.ok ? settingsResult.values.refreshIntervalSeconds : 60,
      catalog: state.lastCatalogSummary,
      lastRefreshedAt: state.lastRefreshedAt,
      lastError: state.lastError,
      settingsError,
    };
  }

  status(paseo: PaseoControl): Promise<ManagerStatus> {
    return this.queue(async () => {
      const [settingsResult, current] = await Promise.all([
        this.readSettingsSafe(),
        this.readCurrentConfig(paseo),
      ]);
      const state = this.options.store.read();
      return this.buildStatus(state, current.command, settingsResult);
    });
  }

  apply(paseo: PaseoControl, input: ApplyOptions = {}): Promise<ManagerStatus> {
    return this.queue(async () => {
      const settingsResult = await this.readSettingsSafe();
      if (!settingsResult.ok) {
        throw new Error(`插件设置无效：${settingsResult.error}`);
      }
      if (!settingsResult.config) {
        throw new Error(`请先完善必填配置：${settingsResult.configError ?? "配置无效"}`);
      }

      const config = settingsResult.config;
      writeAdapterConfig(this.options.adapterConfigPath, config);

      if (!input.skipVersionCheck) {
        await this.options.probe.checkVersion(
          config,
          this.options.launcher,
          this.options.adapterConfigPath,
          this.lifetime.signal,
        );
      }

      const current = await this.readCurrentConfig(paseo);
      const state = this.options.store.read();
      const ownCurrent = isOwnManagedCommand(current.command, this.options.root);

      if (state.managed && current.command && !ownCurrent && !input.force) {
        throw new Error(
          "内置 antigravity.command 已被外部修改。如确认覆盖，请选择「重新接管」；如需放弃托管，请选择「一键还原」。",
        );
      }

      // Preserve the first pre-plugin command so repeated apply or plugin upgrades never clobber the backup.
      let backup: BackupSummary | null = state.backup;
      if (backup === null && !ownCurrent) {
        backup = {
          capturedAt: this.now(),
          hadEntry: current.entry !== undefined,
          previousCommand: current.command,
        };
      }

      const desiredCommand = buildManagedCommand(
        config.pythonBinary,
        this.options.launcher,
        this.options.adapterConfigPath,
      );

      if (!commandsEqual(current.command, desiredCommand)) {
        await paseo.config.patch({
          providers: {
            [TARGET_PROVIDER_ID]: { command: desiredCommand } as Record<string, unknown>,
          },
        });
        const verify = await this.readCurrentConfig(paseo);
        if (!commandsEqual(verify.command, desiredCommand)) {
          throw new Error("写入 antigravity.command 后校验未生效，请检查 Paseo 配置。");
        }
      }

      let nextState: ManagerState = {
        ...state,
        version: 1,
        managed: true,
        managedCommand: desiredCommand,
        backup,
        lastError: null,
      };
      this.options.store.write(nextState);

      nextState = await this.probeAndRefreshLocked(paseo, config, nextState, true);
      const after = await this.readCurrentConfig(paseo);
      return this.buildStatus(nextState, after.command, settingsResult);
    });
  }

  restore(paseo: PaseoControl, input: RestoreOptions = {}): Promise<ManagerStatus> {
    return this.queue(async () => {
      const target = input.target ?? "backup";
      const [settingsResult, current] = await Promise.all([
        this.readSettingsSafe(),
        this.readCurrentConfig(paseo),
      ]);
      const state = this.options.store.read();
      const ownCurrent = isOwnManagedCommand(current.command, this.options.root);

      if (!state.managed && state.backup === null && !ownCurrent) {
        return this.buildStatus(state, current.command, settingsResult);
      }

      const targetCommand =
        target === "default" ? null : (state.backup?.previousCommand ?? null);

      if (targetCommand !== null) {
        await paseo.config.patch({
          providers: {
            [TARGET_PROVIDER_ID]: { command: targetCommand } as Record<string, unknown>,
          },
        });
        const verify = await this.readCurrentConfig(paseo);
        if (!commandsEqual(verify.command, targetCommand)) {
          throw new Error("还原 antigravity.command 后校验失败，请检查 Paseo 配置。");
        }
      } else if (current.entry !== undefined && current.command !== null) {
        // Two-step patch avoids a Paseo daemon-config-store quirk where sending
        // `removeProviders` and `providers` in one patch omits the provider in memory.
        const remaining = cloneWithoutCommand(current.entry);
        const keepMetadata = hasAntigravityMetadata(current.rawConfig)
          ? current.rawConfig.metadataGeneration
          : undefined;

        await paseo.config.patch({ removeProviders: [TARGET_PROVIDER_ID] });

        const followUp: Record<string, unknown> = {};
        if (Object.keys(remaining).length > 0) {
          followUp.providers = { [TARGET_PROVIDER_ID]: remaining };
        }
        if (keepMetadata !== undefined) {
          followUp.metadataGeneration = keepMetadata;
        }
        if (Object.keys(followUp).length > 0) {
          await paseo.config.patch(followUp);
        }

        const verify = await this.readCurrentConfig(paseo);
        if (verify.command !== null) {
          throw new Error("清除 antigravity.command 覆盖失败，请检查 Paseo 配置。");
        }
      }

      let lastError: string | null = null;
      try {
        await paseo.providers.refresh({ providers: [TARGET_PROVIDER_ID] });
      } catch (error) {
        lastError = `已还原配置，但刷新内置 Antigravity 目录失败：${sanitizeErrorMessage(error, "请手动刷新")}`;
      }

      this.refreshedSinceStart = false;
      const cleared: ManagerState = {
        ...emptyState(),
        lastError,
      };
      this.options.store.write(cleared);

      const after = await this.readCurrentConfig(paseo);
      return this.buildStatus(cleared, after.command, settingsResult);
    });
  }

  refresh(paseo: PaseoControl): Promise<ManagerStatus> {
    return this.queue(async () => {
      const settingsResult = await this.readSettingsSafe();
      if (!settingsResult.ok) {
        throw new Error(`插件设置无效：${settingsResult.error}`);
      }
      if (!settingsResult.config) {
        throw new Error(`请先完善必填配置：${settingsResult.configError ?? "配置无效"}`);
      }

      const config = settingsResult.config;
      writeAdapterConfig(this.options.adapterConfigPath, config);

      let state = this.options.store.read();
      state = await this.syncManagedCommandLocked(paseo, config, state);
      state = await this.probeAndRefreshLocked(paseo, config, state, true);
      const after = await this.readCurrentConfig(paseo);
      return this.buildStatus(state, after.command, settingsResult);
    });
  }

  /**
   * Called by the background watcher and settings subscriber.
   * Never hijacks an unmanaged or externally overridden `antigravity.command`.
   */
  backgroundTick(paseo: PaseoControl, options: { forceRefresh?: boolean } = {}): Promise<{
    ran: boolean;
    refreshed: boolean;
    error: string | null;
  }> {
    return this.queue(async () => {
      const state = this.options.store.read();
      if (!state.managed) {
        return { ran: false, refreshed: false, error: null };
      }

      const settingsResult = await this.readSettingsSafe();
      if (!settingsResult.ok || !settingsResult.config) {
        return { ran: false, refreshed: false, error: null };
      }

      const current = await this.readCurrentConfig(paseo);
      if (!isOwnManagedCommand(current.command, this.options.root)) {
        // Respect external edits; do not overwrite or refresh behind the user's back.
        return { ran: false, refreshed: false, error: null };
      }

      const config = settingsResult.config;
      writeAdapterConfig(this.options.adapterConfigPath, config);
      const synced = await this.syncManagedCommandLocked(paseo, config, state);

      const previousHash = synced.lastCatalogHash;
      const hadError = synced.lastError !== null;
      const shouldForce = Boolean(options.forceRefresh || !this.refreshedSinceStart || hadError);
      const updated = await this.probeAndRefreshLocked(paseo, config, synced, shouldForce);
      const refreshed =
        updated.lastError === null &&
        (shouldForce || updated.lastCatalogHash !== previousHash);
      return { ran: true, refreshed, error: updated.lastError };
    });
  }

  /** Updates `antigravity.command` in place if it still points to this plugin (e.g. plugin upgrade or python path change). */
  private async syncManagedCommandLocked(
    paseo: PaseoControl,
    config: AdapterConfig,
    state: ManagerState,
  ): Promise<ManagerState> {
    if (!state.managed) return state;
    const current = await this.readCurrentConfig(paseo);
    if (!isOwnManagedCommand(current.command, this.options.root)) {
      return state;
    }
    const desiredCommand = buildManagedCommand(
      config.pythonBinary,
      this.options.launcher,
      this.options.adapterConfigPath,
    );
    if (commandsEqual(current.command, desiredCommand)) {
      return state;
    }
    await paseo.config.patch({
      providers: {
        [TARGET_PROVIDER_ID]: { command: desiredCommand } as Record<string, unknown>,
      },
    });
    const nextState: ManagerState = {
      ...state,
      managedCommand: desiredCommand,
    };
    this.options.store.write(nextState);
    return nextState;
  }

  private async probeAndRefreshLocked(
    paseo: PaseoControl,
    config: AdapterConfig,
    state: ManagerState,
    forceRefresh: boolean,
  ): Promise<ManagerState> {
    let probe;
    try {
      probe = await this.options.probe.readCatalog(
        config,
        this.options.launcher,
        this.options.adapterConfigPath,
        this.lifetime.signal,
      );
    } catch (error) {
      const failed: ManagerState = {
        ...state,
        lastError: sanitizeErrorMessage(error, "读取 Magpie 模型目录失败"),
      };
      this.options.store.write(failed);
      return failed;
    }

    const changed = state.lastCatalogHash !== probe.hash;
    if (!forceRefresh && !changed) {
      const unchanged: ManagerState = {
        ...state,
        lastCatalogSummary: probe.summary,
        lastError: null,
      };
      this.options.store.write(unchanged);
      return unchanged;
    }

    try {
      await paseo.providers.refresh({ providers: [TARGET_PROVIDER_ID] });
    } catch (error) {
      const failed: ManagerState = {
        ...state,
        lastCatalogSummary: probe.summary,
        lastError: `刷新内置 Antigravity 目录失败：${sanitizeErrorMessage(error, "请重试")}`,
      };
      this.options.store.write(failed);
      return failed;
    }

    this.refreshedSinceStart = true;
    const succeeded: ManagerState = {
      ...state,
      lastCatalogHash: probe.hash,
      lastCatalogSummary: probe.summary,
      lastRefreshedAt: this.now(),
      lastError: null,
    };
    this.options.store.write(succeeded);
    return succeeded;
  }
}
