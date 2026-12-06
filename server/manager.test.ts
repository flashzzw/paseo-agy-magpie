import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { preflightOutputSchema, statusSchema } from "../shared/rpc";
import { settingsSchema, type AgyMagpieSettings } from "../shared/settings";
import { describeDefaultPaths } from "./config";
import { AntigravityManager, type SettingsReader } from "./manager";
import { buildManagedCommand, createPluginPaths } from "./paths";
import type { AdapterProbe, CatalogProbeResult } from "./probe";
import type { PaseoControl } from "./provider-control";
import { emptyState, FileStateStore } from "./state";

const NOW = "2026-12-04T10:00:00.000Z";
const externalCommand = ["custom-agy", "acp"];
const catalog: CatalogProbeResult = {
  hash: "hash-1",
  summary: {
    checkedAt: NOW,
    defaultModel: "test/one",
    defaultLevel: "high",
    modelCount: 1,
    models: ["test/one"],
    modelDetails: [{ id: "test/one", name: "One", levels: ["low", "high"] }],
  },
};

type Patch = Parameters<PaseoControl["config"]["patch"]>[0];
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "agy-magpie-manager-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

function fixture(options: { command?: string[]; settings?: Partial<AgyMagpieSettings> } = {}) {
  const paths = createPluginPaths(home);
  const launcher = paths.launcherFor("digest");
  const store = new FileStateStore(paths.statePath);
  const write = vi.spyOn(store, "write");
  let entry: NonNullable<Patch["providers"]>[string] | undefined = { enabled: true, command: options.command };
  const setLiveCommand = (command: string[] | null) => {
    entry = command ? { ...entry, command } : { enabled: true };
  };
  const response = () => ({ requestId: "test", config: { providers: entry ? { antigravity: structuredClone(entry) } : {} } });
  const get = vi.fn(async () => response());
  const patch = vi.fn(async (update: Patch) => {
    if (update.removeProviders?.includes("antigravity")) entry = undefined;
    const next = update.providers?.antigravity;
    if (next) entry = { ...entry, ...next };
    return response();
  });
  const refresh = vi.fn<PaseoControl["providers"]["refresh"]>();
  const paseo: PaseoControl = { config: { get, patch }, providers: { refresh } };

  let values = settingsSchema.parse({ gatewayUrl: "http://127.0.0.1:8790/base", pythonBinary: "python3", ...options.settings });
  let revision = 0;
  const settings: SettingsReader = { async read() { return { status: "ready", revision: String(revision), values }; } };
  const setSettings = (next: Partial<AgyMagpieSettings>) => {
    values = settingsSchema.parse({ ...values, ...next });
    revision++;
  };
  const probe = {
    checkVersion: vi.fn<AdapterProbe["checkVersion"]>().mockResolvedValue("agy 1.6.0"),
    readCatalog: vi.fn<AdapterProbe["readCatalog"]>().mockResolvedValue(catalog),
  };
  const checkFiles = vi.fn(() => {});
  const makeManager = (launchPath = launcher) => new AntigravityManager({ paths, launcher: launchPath, store, probe, settings, checkFiles, now: () => NOW });
  const manager = makeManager();
  return { manager, paths, launcher, store, write, paseo, get, patch, refresh, setLiveCommand, setSettings, probe, checkFiles, makeManager };
}

it("takes over and restores the first backup while preserving other provider fields", async () => {
  const { manager, paths, launcher, paseo, get, patch, probe, refresh, setSettings } = fixture({ command: externalCommand });
  const taken = await manager.apply(paseo);
  expect(statusSchema.parse(taken)).toMatchObject({
    mode: "active",
    managed: true,
    watcherActive: true,
    agyVersion: "agy 1.6.0",
    currentCommand: buildManagedCommand("python3", launcher, paths.adapterConfigPath),
    catalog: catalog.summary,
    backup: { capturedAt: NOW, hadEntry: true, previousCommand: externalCommand },
  });
  expect(get).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["antigravity"] });
  setSettings({ pythonBinary: "alternate-python" });
  const reapplied = await manager.apply(paseo, { skipVersionCheck: true });
  expect(reapplied.backup).toEqual(taken.backup);
  expect(reapplied.agyVersion).toBe(taken.agyVersion);
  expect(probe.checkVersion).toHaveBeenCalledOnce();

  const restored = await manager.restore(paseo, { target: "backup" });
  expect(restored).toMatchObject({ mode: "unmanaged", watcherActive: false, currentCommand: externalCommand, backup: null, agyVersion: null });
  expect(patch).toHaveBeenLastCalledWith({ providers: { antigravity: { command: externalCommand } } });
  expect((await paseo.config.get()).config.providers).toEqual({ antigravity: { enabled: true, command: externalCommand } });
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
  expect(abandoned).toMatchObject({ mode: "unmanaged", watcherActive: false, currentCommand: externalCommand, backup: null });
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
  const overrides = { keyFile: "custom.key", pythonBinary: "custom-python" };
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
  expect(await manager.status(paseo)).toMatchObject({ stateCorrupt: true, watcherActive: false });
  get.mockClear();

  await expect(manager.apply(paseo)).rejects.toThrow(/state\.json 已损坏.*原始备份/);
  expect(manager.rejectedSettingsRevision).toBe("0");
  await expect(manager.backgroundTick(paseo)).resolves.toMatchObject({ ran: false });
  expect(readFileSync(paths.statePath, "utf8")).toBe(corrupt);
  expect(existsSync(paths.adapterConfigPath)).toBe(false);
  expect(get).not.toHaveBeenCalled();
  expect(patch).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();

  expect(await manager.apply(paseo, { acknowledgeCorruptState: true })).toMatchObject({
    mode: "active", stateCorrupt: false, backup: null,
  });
  expect(manager.rejectedSettingsRevision).toBeUndefined();
});

it("recovers corrupt state by restoring the default command and preserving provider extras", async () => {
  const { manager, paseo, patch, paths, refresh, setLiveCommand, setSettings, store } = fixture();
  await manager.apply(paseo);
  setLiveCommand(externalCommand);
  setSettings({ pythonBinary: "other-python" });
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
    mode: "unmanaged", currentCommand: null, stateCorrupt: false,
  });
  expect((await paseo.config.get()).config.providers).toEqual({ antigravity: { enabled: true } });
  expect(refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["antigravity"] });
  expect(store.read()).toEqual({ status: "ok", state: emptyState() });
  expect(manager.appliedSettingsRevision).toBeUndefined();
  expect(manager.rejectedSettingsRevision).toBeUndefined();
});

it("preserves adapter config when external override blocks apply, refresh or the watcher", async () => {
  const { manager, paseo, paths, probe, setLiveCommand, setSettings, write } = fixture();
  const first = await manager.apply(paseo);
  const original = readFileSync(paths.adapterConfigPath, "utf8");
  setLiveCommand(externalCommand);
  setSettings({ gatewayUrl: "https://other-gateway.test" });
  write.mockClear();
  probe.checkVersion.mockClear();

  expect(await manager.status(paseo)).toMatchObject({ mode: "external_override", watcherActive: false });
  await expect(manager.apply(paseo)).rejects.toThrow("已被外部修改");
  expect(manager.rejectedSettingsRevision).toBe("1");
  await expect(manager.refresh(paseo)).rejects.toThrow("重新接管");
  expect(await manager.backgroundTick(paseo)).toMatchObject({ ran: false, suspend: true });
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toBe(original);
  expect(probe.checkVersion).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();

  const forced = await manager.apply(paseo, { force: true });
  expect(forced.mode).toBe("active");
  expect(forced.backup).toEqual(first.backup);
  expect(manager.appliedSettingsRevision).toBe("1");
  expect(manager.rejectedSettingsRevision).toBeUndefined();
});

it.each(["refresh", "backgroundTick"] as const)("classifies a cleared managed command as outdated and repairs it with %s", async (operation) => {
  const { manager, paseo, setLiveCommand } = fixture();
  await manager.apply(paseo);
  setLiveCommand(null);
  expect(await manager.status(paseo)).toMatchObject({ mode: "outdated", watcherActive: true });
  await manager[operation](paseo);
  expect(await manager.status(paseo)).toMatchObject({ mode: "active" });
});

it("classifies a leftover plugin command as stale_unmanaged and refuses a refresh", async () => {
  const { manager, paths, launcher, paseo, setLiveCommand } = fixture();
  setLiveCommand(buildManagedCommand("python3", launcher, paths.adapterConfigPath));
  expect(await manager.status(paseo)).toMatchObject({ mode: "stale_unmanaged", canRestore: true, watcherActive: false });
  await expect(manager.refresh(paseo)).rejects.toThrow("请先接管");
  expect(existsSync(paths.adapterConfigPath)).toBe(false);
});

it("updates a previous launcher on the startup tick and retains the original backup", async () => {
  const { manager, paths, paseo, makeManager } = fixture({ command: externalCommand, settings: { autoRefreshEnabled: false } });
  const taken = await manager.apply(paseo);
  expect(taken.watcherActive).toBe(false);
  const launcher = paths.launcherFor("upgraded");
  const upgraded = makeManager(launcher);
  expect(await upgraded.status(paseo)).toMatchObject({ mode: "outdated" });
  expect(await upgraded.backgroundTick(paseo)).toMatchObject({ ran: true, refreshed: true });
  expect(await upgraded.status(paseo)).toMatchObject({
    mode: "active", currentCommand: buildManagedCommand("python3", launcher, paths.adapterConfigPath), backup: taken.backup,
  });
});

it("tracks invalid settings as rejected and clears the revision after a successful no-op restore", async () => {
  const { manager, paseo, paths, patch, probe } = fixture({ settings: { gatewayUrl: "" } });
  await expect(manager.apply(paseo)).rejects.toThrow("请先完善插件设置");
  expect(manager.rejectedSettingsRevision).toBe("0");
  expect(probe.checkVersion).not.toHaveBeenCalled();
  expect(existsSync(paths.adapterConfigPath)).toBe(false);
  await expect(manager.restore(paseo)).resolves.toMatchObject({ mode: "unmanaged" });
  expect(manager.rejectedSettingsRevision).toBeUndefined();
  expect(patch).not.toHaveBeenCalled();
});

it.each(["apply", "refresh", "backgroundTick"] as const)("probes a temporary config before %s replaces the live command", async (operation) => {
  const { manager, paseo, paths, probe, patch, setSettings, store } = fixture();
  const applied = await manager.apply(paseo);
  const original = readFileSync(paths.adapterConfigPath, "utf8");
  setSettings({ pythonBinary: "other-python", gatewayUrl: "https://other-gateway.test" });
  patch.mockClear();
  probe.readCatalog.mockClear();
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
    throw new Error("AGY 启动检查失败：ENOENT token=fake-credential");
  });

  if (operation === "backgroundTick") {
    const error = "AGY 启动检查失败：ENOENT token=[REDACTED]";
    await expect(manager.backgroundTick(paseo)).resolves.toEqual({ ran: true, refreshed: false, error });
    expect(store.read().state.lastError).toBe(error);
  } else {
    await expect(manager[operation](paseo)).rejects.toThrow("ENOENT");
    expect(manager.rejectedSettingsRevision).toBe(operation === "apply" ? "1" : undefined);
  }
  expect(manager.appliedSettingsRevision).toBe("0");
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toBe(original);
  await expect(manager.status(paseo)).resolves.toMatchObject({ currentCommand: applied.currentCommand });
  expect(probe.readCatalog).not.toHaveBeenCalled();
  expect(readdirSync(paths.root)).toEqual(["adapter.json", "state.json"]);

  probe.checkVersion.mockImplementationOnce(async (...args) => {
    checkTemporaryConfig(...args);
    return "agy 1.7.0";
  });
  await manager[operation](paseo);
  expect(checkTemporaryConfig).toHaveBeenCalledTimes(2);
  expect(readdirSync(paths.root)).toEqual(["adapter.json", "state.json"]);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toContain("https://other-gateway.test");
  await expect(manager.status(paseo)).resolves.toMatchObject({ mode: "active", currentCommand: expect.arrayContaining(["other-python"]) });
  if (operation !== "backgroundTick") expect(manager.appliedSettingsRevision).toBe("1");
  expect(manager.rejectedSettingsRevision).toBeUndefined();
});

it("lets manual refresh apply a previously rejected revision after a successful version probe", async () => {
  const { manager, paseo, setSettings, probe } = fixture();
  await manager.apply(paseo);
  setSettings({ pythonBinary: "other-python" });
  probe.checkVersion.mockRejectedValueOnce(new Error("version probe failed"));
  await expect(manager.apply(paseo)).rejects.toThrow("version probe failed");
  expect(manager.rejectedSettingsRevision).toBe("1");

  await expect(manager.refresh(paseo)).resolves.toMatchObject({ mode: "active" });
  expect(manager.appliedSettingsRevision).toBe("1");
  expect(manager.rejectedSettingsRevision).toBeUndefined();
});

it("broadcasts successful writes and tick errors without rewriting unchanged state", async () => {
  const { manager, paseo, probe, write, refresh } = fixture();
  manager.subscribeStatus(() => { throw new Error("listener failed"); });
  const listener = vi.fn();
  const unsubscribe = manager.subscribeStatus(listener);
  const applied = await manager.apply(paseo);
  expect(listener).toHaveBeenCalledExactlyOnceWith(applied);

  listener.mockClear();
  write.mockClear();
  probe.readCatalog.mockResolvedValueOnce({ ...catalog, summary: { ...catalog.summary, checkedAt: "different time" } });
  expect(await manager.backgroundTick(paseo)).toEqual({ ran: true, refreshed: false, error: null });
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
  expect(listener).not.toHaveBeenCalled();

  probe.readCatalog.mockRejectedValueOnce(new Error("offline Bearer fake-token"));
  expect(await manager.backgroundTick(paseo)).toMatchObject({ refreshed: false, error: "offline Bearer [REDACTED]" });
  expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ lastError: "offline Bearer [REDACTED]" }));
  probe.readCatalog.mockResolvedValue({ ...catalog, hash: "changed", summary: { ...catalog.summary, defaultLevel: "low" } });
  expect(await manager.backgroundTick(paseo)).toMatchObject({ refreshed: true, error: null });
  expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ lastError: null, catalog: expect.objectContaining({ defaultLevel: "low" }) }));
  expect(write).toHaveBeenCalledTimes(2);
  unsubscribe();
  await manager.refresh(paseo);
  expect(listener).toHaveBeenCalledTimes(2);
});

it("retries a failed provider refresh even if the catalog hash stays the same", async () => {
  const { manager, paseo, refresh, store } = fixture();
  await manager.apply(paseo);
  const listener = vi.fn();
  manager.subscribeStatus(listener);
  refresh.mockRejectedValueOnce(new Error("daemon temporarily unavailable"));

  expect(await manager.backgroundTick(paseo, { forceRefresh: true })).toMatchObject({
    ran: true, refreshed: false, error: expect.stringContaining("刷新内置 Antigravity 目录失败"),
  });
  expect(store.read().state.lastError).toContain("daemon temporarily unavailable");
  expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ lastError: expect.any(String) }));
  expect(await manager.backgroundTick(paseo)).toMatchObject({ ran: true, refreshed: true, error: null });
  expect(store.read().state.lastError).toBeNull();
});

it("keeps status and preflight responsive while serialized apply is probing", async () => {
  const { manager, paseo, probe, setSettings } = fixture();
  let begin!: () => void;
  let finish!: () => void;
  const began = new Promise<void>((resolve) => { begin = resolve; });
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  probe.checkVersion.mockImplementationOnce(async () => { begin(); await blocked; return "working"; });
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

it("preflights draft settings in an isolated 0600 file and returns catalog detail", async () => {
  const { manager, probe, checkFiles, paths } = fixture({ settings: { gatewayUrl: "" } });
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.adapterConfigPath, "existing-config");
  const draft = settingsSchema.parse({ gatewayUrl: "https://draft-gateway.test/api", keyFile: "/fake/key" });
  probe.checkVersion.mockImplementationOnce(async (_config, _launcher, path) => {
    expect(path).not.toBe(paths.adapterConfigPath);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ gatewayUrl: draft.gatewayUrl });
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    return "draft version";
  });
  probe.readCatalog.mockImplementationOnce(async (_config, _launcher, path) => {
    expect(existsSync(path)).toBe(true);
    return catalog;
  });

  const result = preflightOutputSchema.parse(await manager.preflight({ settings: draft }));
  expect(result).toMatchObject({ ok: true, agyVersion: "draft version", catalog: catalog.summary });
  expect(result.steps.map(({ id, status }) => [id, status])).toEqual([
    ["config", "pass"], ["files", "pass"], ["runtime", "pass"], ["catalog", "pass"],
  ]);
  expect(checkFiles).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ keyFile: "/fake/key" }), paths.root);
  expect(readdirSync(paths.root)).toEqual(["adapter.json"]);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toBe("existing-config");
});

it("skips dependent preflight steps and removes the temporary file on runtime and catalog failures", async () => {
  const { manager, probe, checkFiles, paths } = fixture();
  checkFiles.mockImplementationOnce(() => { throw new Error("keyFile 文件内容为空"); });
  expect((await manager.preflight()).steps.map(({ status }) => status)).toEqual(["pass", "fail", "skip", "skip"]);
  expect(probe.checkVersion).not.toHaveBeenCalled();

  probe.checkVersion.mockRejectedValueOnce(new Error("version failed secret=hidden"));
  const failedRuntime = await manager.preflight();
  expect(failedRuntime.steps.map(({ status }) => status)).toEqual(["pass", "pass", "fail", "skip"]);
  expect(failedRuntime.steps[2]?.detail).toBe("version failed secret=[REDACTED]");
  expect(readdirSync(paths.root)).toEqual([]);
  expect(probe.readCatalog).not.toHaveBeenCalled();

  probe.readCatalog.mockRejectedValueOnce(new Error("gateway offline"));
  expect((await manager.preflight()).steps.map(({ status }) => status)).toEqual(["pass", "pass", "pass", "fail"]);
  expect(readdirSync(paths.root)).toEqual([]);
});
