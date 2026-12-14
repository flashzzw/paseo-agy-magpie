import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { preflightOutputSchema, statusSchema, type GatewayCheckSummary } from "../shared/rpc";
import { settingsSchema, type AgyMagpieSettings } from "../shared/settings";
import { describeDefaultPaths } from "./config";
import { AntigravityManager, type SettingsReader } from "./manager";
import { buildManagedCommand, createPluginPaths } from "./paths";
import type { AdapterProbe } from "./probe";
import type { PaseoControl } from "./provider-control";
import { emptyState, FileStateStore } from "./state";

const NOW = "2026-12-04T10:00:00.000Z";
const externalCommand = ["custom-agy", "acp"];
const gatewayReport: GatewayCheckSummary = {
  checkedAt: NOW,
  localModelCount: 2,
  remoteModelCount: 3,
  matchedModelCount: 2,
  defaultModel: "test/one",
  defaultLevel: "high",
};

type Patch = Parameters<PaseoControl["config"]["patch"]>[0];
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agy-magpie-manager-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function fixture(options: { command?: string[]; models?: unknown[]; settings?: Partial<AgyMagpieSettings> } = {}) {
  const paths = createPluginPaths(home);
  const launcher = paths.launcherPath;
  const store = new FileStateStore(paths.statePath);
  const write = vi.spyOn(store, "write");
  let entry: (NonNullable<Patch["providers"]>[string] & { models?: unknown[] }) | undefined = {
    enabled: true,
    command: options.command,
    ...(options.models ? { models: options.models } : {}),
  };
  const setLiveCommand = (command: string[] | null) => {
    entry = command ? { ...entry, command } : { enabled: true };
  };
  const response = () => ({
    requestId: "test",
    config: { providers: entry ? { antigravity: structuredClone(entry) } : {} },
  });
  const get = vi.fn(async () => response());
  const patch = vi.fn(async (update: Patch) => {
    if (update.removeProviders?.includes("antigravity")) entry = undefined;
    const next = update.providers?.antigravity;
    if (next) entry = { ...entry, ...next };
    return response();
  });
  const refresh = vi.fn<PaseoControl["providers"]["refresh"]>();
  const paseo: PaseoControl = { config: { get, patch }, providers: { refresh } };

  let values = settingsSchema.parse({
    gatewayUrl: "http://127.0.0.1:8790/base",
    nodeBinary: "/usr/bin/node",
    ...options.settings,
  });
  let revision = 0;
  const settings: SettingsReader = {
    async read() {
      return { status: "ready", revision: String(revision), values };
    },
  };
  const setSettings = (next: Partial<AgyMagpieSettings>) => {
    values = settingsSchema.parse({ ...values, ...next });
    revision++;
  };
  const probe = {
    checkVersion: vi.fn<AdapterProbe["checkVersion"]>().mockResolvedValue("agy 1.6.0"),
    checkGateway: vi.fn<AdapterProbe["checkGateway"]>().mockResolvedValue(gatewayReport),
  };
  const checkFiles = vi.fn(() => {});
  const makeManager = (launchPath = launcher) =>
    new AntigravityManager({ paths, launcher: launchPath, store, probe, settings, checkFiles, now: () => NOW });
  const manager = makeManager();
  return {
    manager,
    paths,
    launcher,
    store,
    write,
    paseo,
    get,
    patch,
    refresh,
    setLiveCommand,
    setSettings,
    probe,
    checkFiles,
    makeManager,
  };
}

it("takes over and restores the first backup while preserving other provider fields", async () => {
  const { manager, paths, launcher, paseo, get, patch, probe, refresh, setSettings } = fixture({
    command: externalCommand,
  });
  const taken = await manager.apply(paseo);
  expect(statusSchema.parse(taken)).toMatchObject({
    mode: "active",
    managed: true,
    staticModelsOverride: false,
    agyVersion: "agy 1.6.0",
    currentCommand: buildManagedCommand("/usr/bin/node", launcher, paths.adapterConfigPath),
    searchPolicyPath: paths.searchPolicyPath,
    backup: { capturedAt: NOW, hadEntry: true, previousCommand: externalCommand },
  });
  expect(get).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["antigravity"] });

  setSettings({ nodeBinary: "/custom/node" });
  const reapplied = await manager.apply(paseo, { skipVersionCheck: true });
  expect(reapplied.backup).toEqual(taken.backup);
  expect(reapplied.agyVersion).toBe(taken.agyVersion);
  expect(probe.checkVersion).toHaveBeenCalledOnce();

  const restored = await manager.restore(paseo, { target: "backup" });
  expect(restored).toMatchObject({ mode: "unmanaged", currentCommand: externalCommand, backup: null, agyVersion: null });
  expect(patch).toHaveBeenLastCalledWith({ providers: { antigravity: { command: externalCommand } } });
  expect((await paseo.config.get()).config.providers).toEqual({
    antigravity: { enabled: true, command: externalCommand },
  });
});

it("surfaces staticModelsOverride read-only without modifying providers.antigravity.models", async () => {
  const { manager, paseo } = fixture({ models: [{ id: "legacy-static" }] });
  const status = await manager.status(paseo);
  expect(status.staticModelsOverride).toBe(true);
  const applied = await manager.apply(paseo);
  expect(applied.staticModelsOverride).toBe(true);
});

it("classifies a legacy v0.2.0 Python runtime command as outdated and upgrades cleanly preserving backup", async () => {
  const { manager, paths, paseo, store, setLiveCommand } = fixture({ command: externalCommand });
  const legacyBackup = { capturedAt: NOW, hadEntry: true, previousCommand: externalCommand };
  store.write({ ...emptyState(), managed: true, backup: legacyBackup });
  setLiveCommand(
    buildManagedCommand(
      "/usr/bin/python3",
      join(paths.runtimeEntryDir("a".repeat(64)), "launch.py"),
      paths.adapterConfigPath,
    ),
  );

  expect(await manager.status(paseo)).toMatchObject({ mode: "outdated", managed: true });
  const upgraded = await manager.apply(paseo);
  expect(upgraded).toMatchObject({
    mode: "active",
    currentCommand: buildManagedCommand("/usr/bin/node", paths.launcherPath, paths.adapterConfigPath),
    backup: legacyBackup,
  });
});

it("records discovery refresh failure on apply without rolling back takeover", async () => {
  const { manager, paseo, refresh, store } = fixture();
  refresh.mockRejectedValueOnce(new Error("daemon temporarily unavailable"));
  const applied = await manager.apply(paseo);
  expect(applied.mode).toBe("active");
  expect(applied.lastError).toContain("daemon temporarily unavailable");
  expect(store.read().state.lastError).toContain("daemon temporarily unavailable");
});

it("restores the default command, refreshes the catalog and clears management metadata", async () => {
  const { manager, paseo, patch, refresh, store } = fixture({ command: externalCommand });
  await manager.apply(paseo);
  expect(await manager.restore(paseo, { target: "default" })).toMatchObject({ mode: "unmanaged", currentCommand: null });
  expect(patch.mock.calls.slice(-2)).toEqual([
    [{ removeProviders: ["antigravity"] }],
    [{ providers: { antigravity: { enabled: true } } }],
  ]);
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(store.read().state).toEqual(emptyState());
});

it("abandons management without patching or refreshing an external command and broadcasts it", async () => {
  const { manager, paseo, patch, refresh, setLiveCommand, store } = fixture();
  await manager.apply(paseo);
  setLiveCommand(externalCommand);
  const listener = vi.fn();
  manager.subscribeStatus(listener);
  patch.mockClear();
  refresh.mockClear();

  const abandoned = await manager.restore(paseo, { target: "abandon" });
  expect(abandoned).toMatchObject({ mode: "unmanaged", currentCommand: externalCommand, backup: null });
  expect(listener).toHaveBeenCalledExactlyOnceWith(abandoned);
  expect(store.read().state).toEqual(emptyState());
  expect(patch).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});

it("preserves an unrelated provider on a restore from an unmanaged state", async () => {
  const { manager, paseo, patch, refresh } = fixture({ command: externalCommand });
  expect(await manager.restore(paseo)).toMatchObject({ currentCommand: externalCommand, managed: false });
  expect(patch).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});

it("reports host defaults separately from paths configured by the user", async () => {
  const overrides = { keyFile: "custom.key", nodeBinary: "/custom/node" };
  const { manager, paseo } = fixture({ settings: overrides });
  const status = statusSchema.parse(await manager.status(paseo));
  expect(status.defaultPaths).toEqual(describeDefaultPaths());
  expect(status.resolvedPaths).toEqual({ ...status.defaultPaths, ...overrides });
});

it("requires corrupt-state acknowledgement and preserves the unreadable backup until then", async () => {
  const { manager, paseo, paths, patch, get, write } = fixture({ command: externalCommand });
  const corrupt = '{"backup":';
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.statePath, corrupt);
  expect(await manager.status(paseo)).toMatchObject({ stateCorrupt: true });
  get.mockClear();

  await expect(manager.apply(paseo)).rejects.toThrow(/state\.json 已损坏.*原始备份/);
  expect(manager.rejectedSettingsRevision).toBe("0");
  await expect(manager.syncManagedAdapterConfig()).resolves.toBe(false);
  expect(readFileSync(paths.statePath, "utf8")).toBe(corrupt);
  expect(existsSync(paths.adapterConfigPath)).toBe(false);
  expect(get).not.toHaveBeenCalled();
  expect(patch).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();

  expect(await manager.apply(paseo, { acknowledgeCorruptState: true })).toMatchObject({
    mode: "active",
    stateCorrupt: false,
    backup: null,
  });
  expect(manager.rejectedSettingsRevision).toBeUndefined();
});

it("recovers corrupt state by restoring the default command and preserving provider extras", async () => {
  const { manager, paseo, patch, paths, refresh, setLiveCommand, setSettings, store } = fixture();
  await manager.apply(paseo);
  setLiveCommand(externalCommand);
  setSettings({ nodeBinary: "/other/node" });
  const corrupt = '{"backup":';
  writeFileSync(paths.statePath, corrupt);
  await expect(manager.apply(paseo)).rejects.toThrow("state.json 已损坏");
  patch.mockClear();
  refresh.mockClear();

  await expect(manager.restore(paseo, { target: "backup" })).rejects.toThrow("无法读取接管前的备份");
  expect(readFileSync(paths.statePath, "utf8")).toBe(corrupt);
  expect(patch).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();

  await expect(manager.restore(paseo, { target: "default" })).resolves.toMatchObject({
    mode: "unmanaged",
    currentCommand: null,
    stateCorrupt: false,
  });
  expect((await paseo.config.get()).config.providers).toEqual({ antigravity: { enabled: true } });
  expect(refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["antigravity"] });
  expect(store.read()).toEqual({ status: "ok", state: emptyState() });
  expect(manager.appliedSettingsRevision).toBeUndefined();
  expect(manager.rejectedSettingsRevision).toBeUndefined();
});

it("preserves adapter config when external override blocks apply", async () => {
  const { manager, paseo, paths, probe, setLiveCommand, setSettings, write } = fixture();
  const first = await manager.apply(paseo);
  const original = readFileSync(paths.adapterConfigPath, "utf8");
  setLiveCommand(externalCommand);
  setSettings({ gatewayUrl: "https://other-gateway.test" });
  write.mockClear();
  probe.checkVersion.mockClear();

  expect(await manager.status(paseo)).toMatchObject({ mode: "external_override" });
  await expect(manager.apply(paseo)).rejects.toThrow("已被外部修改");
  expect(manager.rejectedSettingsRevision).toBe("1");
  expect(await manager.syncManagedAdapterConfig()).toBe(false);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toBe(original);
  expect(probe.checkVersion).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();

  const forced = await manager.apply(paseo, { force: true });
  expect(forced.mode).toBe("active");
  expect(forced.backup).toEqual(first.backup);
  expect(manager.appliedSettingsRevision).toBe("1");
  expect(manager.rejectedSettingsRevision).toBeUndefined();
});

it("syncs adapter.json locally when managed settings change and skips when unmanaged or unchanged", async () => {
  const { manager, paseo, paths, setSettings } = fixture();
  expect(await manager.syncManagedAdapterConfig()).toBe(false);
  expect(existsSync(paths.adapterConfigPath)).toBe(false);

  await manager.apply(paseo);
  expect(await manager.syncManagedAdapterConfig()).toBe(false);

  setSettings({ gatewayUrl: "https://updated-gateway.test" });
  expect(await manager.syncManagedAdapterConfig()).toBe(true);
  expect(JSON.parse(readFileSync(paths.adapterConfigPath, "utf8"))).toMatchObject({
    gatewayUrl: "https://updated-gateway.test",
  });
  expect(await manager.syncManagedAdapterConfig()).toBe(false);
});

it("probes a temporary config before apply replaces adapter.json or live command", async () => {
  const { manager, paseo, paths, probe, patch, setSettings } = fixture();
  const applied = await manager.apply(paseo);
  const original = readFileSync(paths.adapterConfigPath, "utf8");
  setSettings({ nodeBinary: "/other/node", gatewayUrl: "https://other-gateway.test" });
  patch.mockClear();
  probe.checkVersion.mockClear();

  const checkTemporaryConfig = vi.fn((_config: unknown, _launcher: string, path: string, signal?: AbortSignal) => {
    expect(path).toMatch(/preflight\..+\.json$/);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ gatewayUrl: "https://other-gateway.test" });
    expect(readFileSync(paths.adapterConfigPath, "utf8")).toBe(original);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(patch).not.toHaveBeenCalled();
  });
  probe.checkVersion.mockImplementationOnce(async (...args) => {
    checkTemporaryConfig(...args);
    throw new Error("Node / AGY 启动检查失败：ENOENT");
  });

  await expect(manager.apply(paseo)).rejects.toThrow("ENOENT");
  expect(manager.rejectedSettingsRevision).toBe("1");
  expect(manager.appliedSettingsRevision).toBe("0");
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toBe(original);
  await expect(manager.status(paseo)).resolves.toMatchObject({ currentCommand: applied.currentCommand });
  expect(readdirSync(paths.root).sort()).toEqual(["adapter.json", "state.json"]);

  probe.checkVersion.mockImplementationOnce(async (...args) => {
    checkTemporaryConfig(...args);
    return "agy 1.7.0";
  });
  await manager.apply(paseo);
  expect(checkTemporaryConfig).toHaveBeenCalledTimes(2);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toContain("https://other-gateway.test");
  await expect(manager.status(paseo)).resolves.toMatchObject({
    mode: "active",
    currentCommand: expect.arrayContaining(["/other/node"]),
  });
});

it("keeps status and preflight responsive while serialized apply is probing", async () => {
  const { manager, paseo, probe, setSettings } = fixture();
  let begin!: () => void;
  let finish!: () => void;
  const began = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  probe.checkVersion.mockImplementationOnce(async () => {
    begin();
    await blocked;
    return "working";
  });
  const applying = manager.apply(paseo);
  await began;
  const restoring = manager.restore(paseo, { target: "abandon" });
  try {
    expect(await manager.status(paseo)).toMatchObject({ mode: "unmanaged", agyVersion: null });
    setSettings({ gatewayUrl: "" });
    expect((await manager.preflight()).steps.map((step) => step.status)).toEqual(["fail", "skip", "skip", "skip"]);
  } finally {
    finish();
    expect(await applying).toMatchObject({ mode: "active" });
    expect(await restoring).toMatchObject({ mode: "stale_unmanaged" });
  }
}, 1_000);

it("preflights draft settings in an isolated 0600 file and returns gateway health detail", async () => {
  const { manager, probe, checkFiles, paths } = fixture({ settings: { gatewayUrl: "" } });
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.adapterConfigPath, "existing-config");
  const draft = settingsSchema.parse({ gatewayUrl: "https://draft-gateway.test/api", keyFile: "/fake/key" });
  probe.checkVersion.mockImplementationOnce(async (_config, _launcher, path) => {
    expect(path).not.toBe(paths.adapterConfigPath);
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    expect(parsed).toMatchObject({ gatewayUrl: draft.gatewayUrl });
    expect(parsed).not.toHaveProperty("labelsCacheFile");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    return "draft version";
  });
  probe.checkGateway.mockImplementationOnce(async (_config, _launcher, path) => {
    expect(existsSync(path)).toBe(true);
    return gatewayReport;
  });

  const result = preflightOutputSchema.parse(await manager.preflight({ settings: draft }));
  expect(result).toMatchObject({ ok: true, agyVersion: "draft version", gateway: gatewayReport });
  expect(result.steps.map(({ id, status }) => [id, status])).toEqual([
    ["config", "pass"],
    ["files", "pass"],
    ["runtime", "pass"],
    ["gateway", "pass"],
  ]);
  expect(checkFiles).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ keyFile: "/fake/key" }), paths.root);
  expect(readdirSync(paths.root)).toEqual(["adapter.json"]);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toBe("existing-config");
});

it("skips dependent preflight steps and removes the temporary file on runtime and gateway failures", async () => {
  const { manager, probe, checkFiles, paths } = fixture();
  checkFiles.mockImplementationOnce(() => {
    throw new Error("keyFile 文件内容为空");
  });
  expect((await manager.preflight()).steps.map(({ status }) => status)).toEqual(["pass", "fail", "skip", "skip"]);
  expect(probe.checkVersion).not.toHaveBeenCalled();

  probe.checkVersion.mockRejectedValueOnce(new Error("version failed secret=hidden"));
  const failedRuntime = await manager.preflight();
  expect(failedRuntime.steps.map(({ status }) => status)).toEqual(["pass", "pass", "fail", "skip"]);
  expect(failedRuntime.steps[2]?.detail).toBe("version failed secret=[REDACTED]");
  expect(readdirSync(paths.root)).toEqual([]);
  expect(probe.checkGateway).not.toHaveBeenCalled();

  probe.checkGateway.mockRejectedValueOnce(new Error("gateway offline"));
  expect((await manager.preflight()).steps.map(({ status }) => status)).toEqual(["pass", "pass", "pass", "fail"]);
  expect(readdirSync(paths.root)).toEqual([]);
});

it("wires labelsCacheFile into managed adapter.json and saved-settings preflight without polluting drafts", async () => {
  const { manager, paseo, paths, probe } = fixture();
  await manager.apply(paseo);
  expect(JSON.parse(readFileSync(paths.adapterConfigPath, "utf8"))).toMatchObject({
    labelsCacheFile: paths.modelLabelsCachePath,
  });

  probe.checkGateway.mockImplementationOnce(async (_config, _launcher, path) => {
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      labelsCacheFile: paths.modelLabelsCachePath,
    });
    return gatewayReport;
  });
  const savedCheck = await manager.preflight();
  expect(savedCheck.ok).toBe(true);
});
