import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { TARGET_PROVIDER_ID } from "../shared/rpc";
import { commandsEqual } from "./paths";

type PaseoApi = PluginHandlerContext["paseo"];

export interface PaseoControl {
  config: {
    get(): Promise<{ config: Record<string, unknown> }>;
    patch(patch: Parameters<PaseoApi["config"]["patch"]>[0]): Promise<{ config: Record<string, unknown> }>;
  };
  providers: Pick<PaseoApi["providers"], "refresh">;
}

export interface ProviderConfigSnapshot {
  rawConfig: Record<string, unknown>;
  entry: Record<string, unknown> | undefined;
  command: string[] | null;
  staticModelsOverride: boolean;
}

export interface AntigravityProviderControl {
  read(): Promise<ProviderConfigSnapshot>;
  setCommand(command: string[]): Promise<string[] | null>;
  clearCommandPreservingExtras(snapshot?: ProviderConfigSnapshot): Promise<string[] | null>;
  refreshCatalog(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractCommand(raw: unknown): string[] | null {
  return Array.isArray(raw) && raw.length > 0 && raw.every((arg) => typeof arg === "string" && arg.length > 0)
    ? [...raw]
    : null;
}

function hasStaticModelsOverride(entry: Record<string, unknown> | undefined): boolean {
  const models = entry?.models;
  if (Array.isArray(models)) return models.length > 0;
  if (isRecord(models)) return Object.keys(models).length > 0;
  return false;
}

function providerSnapshot(rawConfig: Record<string, unknown>): ProviderConfigSnapshot {
  const rawEntry = isRecord(rawConfig.providers) ? rawConfig.providers[TARGET_PROVIDER_ID] : undefined;
  const entry = isRecord(rawEntry) ? rawEntry : undefined;
  return {
    rawConfig,
    entry,
    command: extractCommand(entry?.command),
    staticModelsOverride: hasStaticModelsOverride(entry),
  };
}

export function createProviderControl(paseo: PaseoControl): AntigravityProviderControl {
  const read = async () => providerSnapshot((await paseo.config.get()).config);

  return {
    read,
    async setCommand(command) {
      const { config } = await paseo.config.patch({ providers: { [TARGET_PROVIDER_ID]: { command } } });
      const verified = providerSnapshot(config).command;
      if (!commandsEqual(verified, command)) {
        throw new Error("写入 antigravity.command 后校验未生效，请检查 Paseo 配置。");
      }
      return verified;
    },
    async clearCommandPreservingExtras(snapshot) {
      const { rawConfig, entry } = snapshot ?? (await read());
      if (!entry || !Object.hasOwn(entry, "command")) return null;

      const extras = { ...entry };
      delete extras.command;
      const metadata = rawConfig.metadataGeneration;
      const preserveMetadata =
        isRecord(metadata) &&
        Array.isArray(metadata.providers) &&
        metadata.providers.some((item) => isRecord(item) && item.provider === TARGET_PROVIDER_ID);
      const followUp = {
        ...(Object.keys(extras).length > 0 ? { providers: { [TARGET_PROVIDER_ID]: extras } } : {}),
        ...(preserveMetadata ? { metadataGeneration: metadata } : {}),
      };

      // Paseo applies removals after provider merges, so restore these fields in a separate patch.
      const removed = await paseo.config.patch({ removeProviders: [TARGET_PROVIDER_ID] });
      let updated = removed;
      if (Object.keys(followUp).length > 0) {
        try {
          updated = await paseo.config.patch(followUp);
        } catch (error) {
          // Restore the snapshot on failure so a retry still has the original fields to preserve.
          try {
            await paseo.config.patch({ ...followUp, providers: { [TARGET_PROVIDER_ID]: entry } });
          } catch {
            throw new Error("已尝试清除 antigravity.command，但无法恢复原有 provider 字段，请检查 Paseo 配置。", {
              cause: error,
            });
          }
          throw error;
        }
      }

      const verified = providerSnapshot(updated.config).entry;
      if (verified && Object.hasOwn(verified, "command")) {
        throw new Error("清除 antigravity.command 覆盖失败，请检查 Paseo 配置。");
      }
      return null;
    },
    async refreshCatalog() {
      await paseo.providers.refresh({ providers: [TARGET_PROVIDER_ID] });
    },
  };
}
