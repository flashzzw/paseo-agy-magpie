import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { settingsSchema, type AgyMagpieSettings } from "../shared/settings";
import {
  AntigravityManager,
  buildManagedCommand,
  isOwnManagedCommand,
  type PaseoControl,
  type SettingsReader,
} from "./manager";
import type { AdapterProbe, CatalogProbeResult } from "./probe";
import { FileStateStore } from "./state";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-magpie-manager-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Mirrors Paseo DaemonConfigStore's patch semantics, including the subtle memory
 * ordering where `removeProviders` strips any provider patched in the same call.
 */
function createFakePaseo(initial: Record<string, unknown> = {}) {
  let config: Record<string, unknown> = structuredClone({
    providers: {},
    ...initial,
  });
  const refreshCalls: unknown[] = [];
  const patchCalls: Record<string, unknown>[] = [];

  const paseo: PaseoControl = {
    config: {
      async get() {
        return { requestId: "req-get", config: structuredClone(config) as never };
      },
      async patch(rawPatch) {
        const patch = structuredClone(rawPatch as Record<string, unknown>);
        patchCalls.push(patch);
        const removeProviders = Array.isArray(patch.removeProviders)
          ? (patch.removeProviders as string[])
          : [];

        const providers = structuredClone((config.providers as Record<string, Record<string, unknown>>) ?? {});
        if (patch.providers && typeof patch.providers === "object") {
          for (const [id, entry] of Object.entries(patch.providers as Record<string, Record<string, unknown>>)) {
            providers[id] = { ...(providers[id] ?? {}), ...entry };
          }
        }
        // Mirror Paseo's applySupportedPatch: removeProviders runs after merging providers.
        for (const id of removeProviders) {
          delete providers[id];
        }
        config = { ...config, providers };

        if (patch.metadataGeneration !== undefined) {
          config.metadataGeneration = patch.metadataGeneration;
        } else if (removeProviders.length > 0 && config.metadataGeneration && typeof config.metadataGeneration === "object") {
          const mg = config.metadataGeneration as { providers?: Array<{ provider: string }>; instructions?: string };
          if (Array.isArray(mg.providers)) {
            config.metadataGeneration = {
              ...mg,
              providers: mg.providers.filter((item) => !removeProviders.includes(item.provider)),
            };
          }
        }

        return { requestId: "req-patch", config: structuredClone(config) as never };
      },
    },
    providers: {
      async refresh(options) {
        refreshCalls.push(options);
        return {} as never;
      },
    },
  };

  return {
    paseo,
    getConfig: () => structuredClone(config),
    refreshCalls,
    patchCalls,
  };
}

function makeSettings(overrides: Partial<AgyMagpieSettings> = {}): SettingsReader & { set(next: Partial<AgyMagpieSettings>): void } {
  let current = settingsSchema.parse({
    gatewayUrl: "http://127.0.0.1:8790",
    keyFile: "/tmp/test-key.key",
    settingsFile: "/tmp/test-settings.json",
    agyBinary: "/tmp/test-agy",
    pythonBinary: "/usr/bin/python3",
    profileDir: "/tmp/test-profile",
    ...overrides,
  });
  return {
    async read() {
      return { status: "ready", revision: "rev-1", values: current };
    },
    set(next) {
      current = settingsSchema.parse({ ...current, ...next });
    },
  };
}

function makeProbe(initialCatalog: CatalogProbeResult): AdapterProbe & {
  catalog: CatalogProbeResult;
  versionError: Error | null;
  catalogError: Error | null;
  versionChecks: number;
  catalogChecks: number;
} {
  const state = {
    catalog: initialCatalog,
    versionError: null as Error | null,
    catalogError: null as Error | null,
    versionChecks: 0,
    catalogChecks: 0,
    async checkVersion() {
      state.versionChecks += 1;
      if (state.versionError) throw state.versionError;
      return "1.6.0";
    },
    async readCatalog() {
      state.catalogChecks += 1;
      if (state.catalogError) throw state.catalogError;
      return state.catalog;
    },
  };
  return state;
}

const CATALOG_V1: CatalogProbeResult = {
  hash: "hash-v1",
  summary: {
    checkedAt: "2026-12-04T09:00:00.000Z",
    defaultModel: "magpie/gemini-4-neon",
    defaultLevel: "high",
    modelCount: 2,
    models: ["magpie/gemini-4-neon", "magpie/gemini-4-carbon"],
  },
};

const CATALOG_V2: CatalogProbeResult = {
  hash: "hash-v2",
  summary: {
    checkedAt: "2026-12-04T09:05:00.000Z",
    defaultModel: "magpie/gemini-4-neon",
    defaultLevel: "xhigh",
    modelCount: 3,
    models: ["magpie/gemini-4-neon", "magpie/gemini-4-carbon", "magpie/claude-opus-5-5"],
  },
};

describe("AntigravityManager", () => {
  it("takes over built-in antigravity, preserves unrelated fields, and restores cleanly to default", async () => {
    const root = makeTempDir();
    const launcher = join(root, "runtime", "digest-a", "launch.py");
    const adapterConfigPath = join(root, "adapter.json");
    const store = new FileStateStore(join(root, "state.json"));
    const settings = makeSettings();
    const probe = makeProbe(CATALOG_V1);

    const fake = createFakePaseo({
      providers: {
        antigravity: {
          enabled: true,
          additionalModels: [{ id: "keep-me", label: "Keep Me" }],
          paseoTools: { enabled: true },
        },
        claude: { enabled: true },
      },
      metadataGeneration: {
        providers: [{ provider: "antigravity", model: "magpie/gemini-4-neon" }],
        instructions: "concise",
      },
    });

    const manager = new AntigravityManager({
      root,
      launcher,
      adapterConfigPath,
      store,
      probe,
      settings,
      now: () => "2026-12-04T10:00:00.000Z",
    });

    const before = await manager.status(fake.paseo);
    expect(before.mode).toBe("unmanaged");
    expect(before.canRestore).toBe(false);

    const applied = await manager.apply(fake.paseo);
    expect(applied.mode).toBe("active");
    expect(applied.managed).toBe(true);
    expect(applied.canRestore).toBe(true);
    expect(applied.backup).toEqual({
      capturedAt: "2026-12-04T10:00:00.000Z",
      hadEntry: true,
      previousCommand: null,
    });
    expect(applied.currentCommand).toEqual(buildManagedCommand("/usr/bin/python3", launcher, adapterConfigPath));
    expect(isOwnManagedCommand(applied.currentCommand, root)).toBe(true);
    expect(applied.catalog?.modelCount).toBe(2);
    expect(fake.refreshCalls).toEqual([{ providers: ["antigravity"] }]);

    // Verify adapter.json was written and unrelated antigravity fields survived.
    const writtenAdapter = JSON.parse(readFileSync(adapterConfigPath, "utf8")) as Record<string, unknown>;
    expect(writtenAdapter.gatewayUrl).toBe("http://127.0.0.1:8790");
    const cfgAfterApply = fake.getConfig();
    const agAfterApply = (cfgAfterApply.providers as Record<string, Record<string, unknown>>).antigravity;
    expect(agAfterApply?.additionalModels).toEqual([{ id: "keep-me", label: "Keep Me" }]);

    // One-click restore removes `command` while preserving additionalModels, paseoTools, and metadataGeneration.
    const restored = await manager.restore(fake.paseo);
    expect(restored.mode).toBe("unmanaged");
    expect(restored.managed).toBe(false);
    expect(restored.canRestore).toBe(false);
    expect(restored.currentCommand).toBeNull();
    expect(restored.backup).toBeNull();

    const cfgAfterRestore = fake.getConfig();
    const agAfterRestore = (cfgAfterRestore.providers as Record<string, Record<string, unknown>>).antigravity;
    expect(agAfterRestore).toEqual({
      enabled: true,
      additionalModels: [{ id: "keep-me", label: "Keep Me" }],
      paseoTools: { enabled: true },
    });
    expect(cfgAfterRestore.metadataGeneration).toEqual({
      providers: [{ provider: "antigravity", model: "magpie/gemini-4-neon" }],
      instructions: "concise",
    });
    expect((cfgAfterRestore.providers as Record<string, unknown>).claude).toEqual({ enabled: true });
    expect(fake.refreshCalls).toHaveLength(2);
  });

  it("backs up an existing manual command, never clobbers the backup, and supports backup vs default restore", async () => {
    const root = makeTempDir();
    const launcherV1 = join(root, "runtime", "digest-1", "launch.py");
    const launcherV2 = join(root, "runtime", "digest-2", "launch.py");
    const adapterConfigPath = join(root, "adapter.json");
    const store = new FileStateStore(join(root, "state.json"));
    const settings = makeSettings();
    const probe = makeProbe(CATALOG_V1);

    const legacyCommand = ["/usr/bin/python3", "/opt/legacy/launch.py", "--config", "/opt/legacy/config.json", "acp"];
    const fake = createFakePaseo({
      providers: {
        antigravity: { command: legacyCommand },
      },
    });

    const managerV1 = new AntigravityManager({
      root,
      launcher: launcherV1,
      adapterConfigPath,
      store,
      probe,
      settings,
      now: () => "2026-12-04T10:00:00.000Z",
    });
    const first = await managerV1.apply(fake.paseo);
    expect(first.backup?.previousCommand).toEqual(legacyCommand);

    // Simulate plugin upgrade (new launcher digest): backgroundTick auto-updates command without touching backup.
    const managerV2 = new AntigravityManager({
      root,
      launcher: launcherV2,
      adapterConfigPath,
      store,
      probe,
      settings,
      now: () => "2026-12-04T10:10:00.000Z",
    });
    expect((await managerV2.status(fake.paseo)).mode).toBe("outdated");

    const tick = await managerV2.backgroundTick(fake.paseo);
    expect(tick.ran).toBe(true);
    expect(tick.error).toBeNull();
    const upgraded = await managerV2.status(fake.paseo);
    expect(upgraded.mode).toBe("active");
    expect(upgraded.currentCommand).toEqual(buildManagedCommand("/usr/bin/python3", launcherV2, adapterConfigPath));
    expect(upgraded.backup?.previousCommand).toEqual(legacyCommand);

    // Restore to backup brings back the exact legacy command.
    const restoredBackup = await managerV2.restore(fake.paseo, { target: "backup" });
    expect(restoredBackup.currentCommand).toEqual(legacyCommand);
    expect(restoredBackup.managed).toBe(false);

    // Re-apply and restore with target="default" clears command completely.
    await managerV2.apply(fake.paseo);
    const restoredDefault = await managerV2.restore(fake.paseo, { target: "default" });
    expect(restoredDefault.currentCommand).toBeNull();
    expect(restoredDefault.managed).toBe(false);
  });

  it("protects external command overrides unless force=true is passed", async () => {
    const root = makeTempDir();
    const launcher = join(root, "runtime", "digest-a", "launch.py");
    const adapterConfigPath = join(root, "adapter.json");
    const store = new FileStateStore(join(root, "state.json"));
    const settings = makeSettings();
    const probe = makeProbe(CATALOG_V1);
    const fake = createFakePaseo();

    const manager = new AntigravityManager({
      root,
      launcher,
      adapterConfigPath,
      store,
      probe,
      settings,
    });

    await manager.apply(fake.paseo);

    // Someone manually overrides antigravity.command outside the plugin.
    const customCmd = ["/usr/bin/custom-agy", "acp"];
    await fake.paseo.config.patch({ providers: { antigravity: { command: customCmd } as never } });

    expect((await manager.status(fake.paseo)).mode).toBe("external_override");
    expect((await manager.backgroundTick(fake.paseo)).ran).toBe(false);
    await expect(manager.apply(fake.paseo)).rejects.toThrow("已被外部修改");

    // Re-taking over with force=true succeeds and keeps the original backup.
    const forced = await manager.apply(fake.paseo, { force: true });
    expect(forced.mode).toBe("active");
    expect(forced.backup?.previousCommand).toBeNull();
  });

  it("refreshes Paseo only when the catalog changes (or on first tick / retry / manual refresh)", async () => {
    const root = makeTempDir();
    const launcher = join(root, "runtime", "digest-a", "launch.py");
    const adapterConfigPath = join(root, "adapter.json");
    const store = new FileStateStore(join(root, "state.json"));
    const settings = makeSettings();
    const probe = makeProbe(CATALOG_V1);
    const fake = createFakePaseo();

    const manager = new AntigravityManager({
      root,
      launcher,
      adapterConfigPath,
      store,
      probe,
      settings,
    });

    await manager.apply(fake.paseo);
    expect(fake.refreshCalls).toHaveLength(1);

    // Same catalog hash on subsequent tick: no redundant Paseo refresh.
    const unchanged = await manager.backgroundTick(fake.paseo);
    expect(unchanged.ran).toBe(true);
    expect(unchanged.refreshed).toBe(false);
    expect(fake.refreshCalls).toHaveLength(1);

    // Catalog changes: triggers refresh.
    probe.catalog = CATALOG_V2;
    const changed = await manager.backgroundTick(fake.paseo);
    expect(changed.refreshed).toBe(true);
    expect(fake.refreshCalls).toHaveLength(2);
    expect((await manager.status(fake.paseo)).catalog?.modelCount).toBe(3);

    // Manual refresh always calls providers.refresh even when hash is unchanged.
    await manager.refresh(fake.paseo);
    expect(fake.refreshCalls).toHaveLength(3);
  });

  it("refuses to write antigravity.command when version preflight fails", async () => {
    const root = makeTempDir();
    const launcher = join(root, "runtime", "digest-a", "launch.py");
    const adapterConfigPath = join(root, "adapter.json");
    const store = new FileStateStore(join(root, "state.json"));
    const settings = makeSettings();
    const probe = makeProbe(CATALOG_V1);
    probe.versionError = new Error("AGY 启动检查失败：ENOENT");
    const fake = createFakePaseo();

    const manager = new AntigravityManager({
      root,
      launcher,
      adapterConfigPath,
      store,
      probe,
      settings,
    });

    await expect(manager.apply(fake.paseo)).rejects.toThrow("ENOENT");
    expect(fake.patchCalls).toHaveLength(0);
    expect((await manager.status(fake.paseo)).managed).toBe(false);
  });

  it("keeps command applied when catalog probe temporarily fails and retries later", async () => {
    const root = makeTempDir();
    const launcher = join(root, "runtime", "digest-a", "launch.py");
    const adapterConfigPath = join(root, "adapter.json");
    const store = new FileStateStore(join(root, "state.json"));
    const settings = makeSettings();
    const probe = makeProbe(CATALOG_V1);
    probe.catalogError = new Error("gateway offline Bearer secret-token-xyz");
    const fake = createFakePaseo();

    const manager = new AntigravityManager({
      root,
      launcher,
      adapterConfigPath,
      store,
      probe,
      settings,
    });

    const applied = await manager.apply(fake.paseo);
    expect(applied.mode).toBe("active");
    expect(applied.lastError).toContain("[REDACTED]");
    expect(applied.lastError).not.toContain("secret-token-xyz");
    expect(fake.refreshCalls).toHaveLength(0);

    // Gateway comes back online -> background tick retries and succeeds.
    probe.catalogError = null;
    const retry = await manager.backgroundTick(fake.paseo);
    expect(retry.refreshed).toBe(true);
    expect(retry.error).toBeNull();
    expect(fake.refreshCalls).toHaveLength(1);
  });

  it("does nothing on restore when never managed and command is unrelated", async () => {
    const root = makeTempDir();
    const launcher = join(root, "runtime", "digest-a", "launch.py");
    const adapterConfigPath = join(root, "adapter.json");
    const store = new FileStateStore(join(root, "state.json"));
    const settings = makeSettings();
    const probe = makeProbe(CATALOG_V1);
    const userCmd = ["/usr/local/bin/my-agy", "acp"];
    const fake = createFakePaseo({ providers: { antigravity: { command: userCmd } } });

    const manager = new AntigravityManager({
      root,
      launcher,
      adapterConfigPath,
      store,
      probe,
      settings,
    });

    const spy = vi.spyOn(fake.paseo.config, "patch");
    const status = await manager.restore(fake.paseo);
    expect(spy).not.toHaveBeenCalled();
    expect(status.currentCommand).toEqual(userCmd);
  });
});
