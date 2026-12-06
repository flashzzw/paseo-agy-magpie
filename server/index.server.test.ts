import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPluginServer } from "../index.server";
import { applyRpc, preflightRpc, refreshRpc, restoreRpc, statusRpc, statusSubscription, type ManagerStatus } from "../shared/rpc";
import { agyMagpieSettings, settingsSchema, type AgyMagpieSettings } from "../shared/settings";
import { buildManagedCommand, createPluginPaths } from "./paths";
import type { AdapterProbe } from "./probe";
import type { PaseoControl } from "./provider-control";
import { emptyState, FileStateStore } from "./state";

type HostSettings = PluginSettingsState<typeof settingsSchema>;
type Context = { paseo: PaseoControl; signal: AbortSignal; push: (status: ManagerStatus) => Promise<void> };
type Handler = (input: unknown, context: Context) => unknown;

let home: string;
let cleanup: ReturnType<typeof createPluginServer> | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agy-magpie-server-"));
  vi.useFakeTimers();
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

function setup(options: { managed?: boolean; disabled?: boolean; external?: boolean } = {}) {
  const paths = createPluginPaths(home);
  if (options.managed) new FileStateStore(paths.statePath).write({ ...emptyState(), managed: true });
  const oldCommand = buildManagedCommand("old-python", paths.launcherFor("old"), paths.adapterConfigPath);
  let command = options.external ? ["external-agy", "acp"] : options.managed ? oldCommand : null;
  const response = () => ({ requestId: "test", config: { providers: { antigravity: command ? { command } : { enabled: true } } } });
  const paseo: PaseoControl = {
    config: {
      async get() { return response(); },
      async patch(patch) {
        if (patch.removeProviders?.includes("antigravity")) command = null;
        if (Array.isArray(patch.providers?.antigravity?.command)) command = patch.providers.antigravity.command;
        return response();
      },
    },
    providers: { refresh: vi.fn() },
  };

  let listener: ((state: HostSettings) => void) | undefined;
  let revision = 0;
  let values = settingsSchema.parse({ gatewayUrl: "https://gateway.test", autoRefreshEnabled: !options.disabled });
  const settingsState = () => ({ status: "ready" as const, revision: String(revision), values });
  const unsubscribe = vi.fn(() => { listener = undefined; });
  const registerSettings = vi.fn(() => ({
    async read() { return settingsState(); },
    subscribe(callback: (state: HostSettings) => void) { listener = callback; return unsubscribe; },
  }));
  const handlers = new Map<string, Handler>();
  const server = {
    registerSettings,
    handle(contract: { name: string }, handler: Handler) { handlers.set(contract.name, handler); },
  } as unknown as PluginServerContext;
  const connectLocal = vi.fn<NonNullable<NonNullable<Parameters<typeof createPluginServer>[1]>["connectLocal"]>>(
    (_home, work) => work(paseo),
  );
  const probe = {
    checkVersion: vi.fn<AdapterProbe["checkVersion"]>().mockResolvedValue("agy 1.6.0"),
    readCatalog: vi.fn<AdapterProbe["readCatalog"]>().mockResolvedValue({
      hash: "catalog",
      summary: { checkedAt: "now", defaultModel: "test/model", defaultLevel: "high", modelCount: 1, models: ["test/model"] },
    }),
  };
  cleanup = createPluginServer(server, { home, probe, connectLocal });
  return {
    handlers, registerSettings, paseo, probe, connectLocal, paths, unsubscribe,
    setSettings(next: Partial<AgyMagpieSettings>) {
      values = settingsSchema.parse({ ...values, ...next });
      revision++;
      listener?.(settingsState());
    },
    notifySettings() { listener?.(settingsState()); },
    call(contract: { name: string }, input: unknown = {}, context: Partial<Context> = {}) {
      const handler = handlers.get(contract.name);
      if (!handler) throw new Error(`Handler ${contract.name} is missing`);
      return handler(input, { paseo, signal: new AbortController().signal, push: vi.fn(), ...context });
    },
  };
}

it("registers host settings, five RPCs and a synchronous stream that releases on abort", async () => {
  const { call, handlers, registerSettings, unsubscribe, setSettings } = setup();
  expect(registerSettings).toHaveBeenCalledExactlyOnceWith(agyMagpieSettings);
  expect([...handlers.keys()].sort()).toEqual([statusRpc, applyRpc, restoreRpc, refreshRpc, preflightRpc, statusSubscription].map(({ name }) => name).sort());
  await expect(call(statusRpc)).resolves.toMatchObject({ mode: "unmanaged" });
  await expect(call(preflightRpc, { settings: settingsSchema.parse({}) })).resolves.toMatchObject({ ok: false });

  const controller = new AbortController();
  const rejectedPush = vi.fn<Context["push"]>().mockRejectedValue(new Error("disconnected"));
  const abortedPush = vi.fn<Context["push"]>();
  const aborted = new AbortController();
  aborted.abort();
  expect(call(statusSubscription, {}, { push: rejectedPush, signal: controller.signal })).toBeUndefined();
  expect(call(statusSubscription, {}, { push: abortedPush, signal: aborted.signal })).toBeUndefined();
  const applied = await call(applyRpc);
  expect(rejectedPush).toHaveBeenCalledExactlyOnceWith(applied);
  expect(abortedPush).not.toHaveBeenCalled();

  controller.abort();
  await expect(call(refreshRpc)).resolves.toMatchObject({ mode: "active" });
  expect(rejectedPush).toHaveBeenCalledOnce();
  await cleanup?.();
  cleanup = undefined;
  expect(unsubscribe).toHaveBeenCalledOnce();
  setSettings({ gatewayUrl: "https://after-cleanup.test" });
});

it("stops the scheduled watcher after restoring", async () => {
  const { call, connectLocal, probe } = setup();
  await expect(call(applyRpc)).resolves.toMatchObject({ watcherActive: true });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(connectLocal).toHaveBeenCalledOnce();
  expect(probe.readCatalog).toHaveBeenCalledTimes(2);
  await expect(call(restoreRpc, { target: "backup" })).resolves.toMatchObject({ managed: false, watcherActive: false });
  await vi.advanceTimersByTimeAsync(180_000);
  expect(connectLocal).toHaveBeenCalledOnce();
  expect(probe.readCatalog).toHaveBeenCalledTimes(2);
});

it("runs the daemon boot sync once for a managed installation with auto-refresh off", async () => {
  const { call, connectLocal, probe, paths } = setup({ managed: true, disabled: true });
  await vi.advanceTimersByTimeAsync(0);
  await expect(call(statusRpc)).resolves.toMatchObject({ mode: "active", watcherActive: false, desiredCommand: expect.any(Array) });
  expect(connectLocal).toHaveBeenCalledOnce();
  expect(probe.readCatalog).toHaveBeenCalledOnce();
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toContain("https://gateway.test");
  await vi.advanceTimersByTimeAsync(180_000);
  expect(probe.readCatalog).toHaveBeenCalledOnce();
});

it("suspends daemon boot sync when it sees an external command", async () => {
  const { call, connectLocal, probe } = setup({ managed: true, external: true });
  await vi.advanceTimersByTimeAsync(180_000);
  await expect(call(statusRpc)).resolves.toMatchObject({ mode: "external_override", watcherActive: false });
  expect(connectLocal).toHaveBeenCalledOnce();
  expect(probe.readCatalog).not.toHaveBeenCalled();
});

it("coalesces the saved revision with apply and synchronizes a newer revision after apply finishes", async () => {
  const { call, connectLocal, probe, setSettings, paths } = setup({ managed: true, disabled: true });
  await vi.advanceTimersByTimeAsync(0);
  connectLocal.mockClear();
  probe.readCatalog.mockClear();

  setSettings({ pythonBinary: "saved-python" });
  await expect(call(applyRpc)).resolves.toMatchObject({ currentCommand: expect.arrayContaining(["saved-python"]) });
  await vi.advanceTimersByTimeAsync(500);
  expect(connectLocal).not.toHaveBeenCalled();
  expect(probe.readCatalog).toHaveBeenCalledOnce();

  let begin!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { begin = resolve; });
  probe.checkVersion.mockImplementationOnce(() => new Promise((resolve) => {
    begin();
    finish = () => resolve("agy 1.6.0");
  }));
  const applying = call(applyRpc);
  await started;
  setSettings({ gatewayUrl: "https://newer-gateway.test" });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(connectLocal).not.toHaveBeenCalled();
  finish();
  await applying;
  await vi.advanceTimersByTimeAsync(500);
  expect(connectLocal).toHaveBeenCalledOnce();
  expect(probe.readCatalog).toHaveBeenCalledTimes(3);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toContain("https://newer-gateway.test");
  await vi.advanceTimersByTimeAsync(180_000);
  expect(connectLocal).toHaveBeenCalledOnce();
});

it("does not synchronize a revision rejected by apply, and processes a newer save", async () => {
  const { call, connectLocal, notifySettings, paths, probe, setSettings } = setup({ disabled: true });
  const applied = await call(applyRpc) as ManagerStatus;
  const original = readFileSync(paths.adapterConfigPath, "utf8");
  probe.checkVersion.mockRejectedValueOnce(new Error("invalid Python"));

  setSettings({ pythonBinary: "bad-python", gatewayUrl: "https://rejected.test" });
  await expect(call(applyRpc)).rejects.toThrow("invalid Python");
  await vi.advanceTimersByTimeAsync(500);
  expect(connectLocal).not.toHaveBeenCalled();

  notifySettings();
  await vi.advanceTimersByTimeAsync(500);
  expect(connectLocal).not.toHaveBeenCalled();
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toBe(original);
  await expect(call(statusRpc)).resolves.toMatchObject({ currentCommand: applied.currentCommand });

  setSettings({ pythonBinary: "fixed-python", gatewayUrl: "https://fixed.test" });
  await vi.advanceTimersByTimeAsync(500);
  expect(connectLocal).toHaveBeenCalledOnce();
  await expect(call(statusRpc)).resolves.toMatchObject({ mode: "active", currentCommand: expect.arrayContaining(["fixed-python"]) });
});

it("coalesces a pending settings sync with manual refresh", async () => {
  const { call, connectLocal, probe, setSettings } = setup({ disabled: true });
  await call(applyRpc);
  setSettings({ autoRefreshEnabled: true, refreshIntervalSeconds: 15 });
  await expect(call(refreshRpc)).resolves.toMatchObject({ watcherActive: true });

  await vi.advanceTimersByTimeAsync(500);
  expect(connectLocal).not.toHaveBeenCalled();
  expect(probe.readCatalog).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(14_500);
  expect(connectLocal).toHaveBeenCalledOnce();
});

it.each([applyRpc, refreshRpc])("discards a watcher tick whose local connection finishes after $name", async (rpc) => {
  const { call, paseo, probe, connectLocal, setSettings } = setup({ managed: true, disabled: true });
  await vi.advanceTimersByTimeAsync(0);
  probe.readCatalog.mockClear();
  connectLocal.mockClear();

  let finish!: () => void;
  connectLocal.mockImplementationOnce((_home, work) => new Promise((resolve) => {
    finish = () => resolve(work(paseo));
  }));
  try {
    setSettings({ pythonBinary: "saved-python" });
    await vi.advanceTimersByTimeAsync(500);
    expect(connectLocal).toHaveBeenCalledOnce();
    await expect(call(rpc)).resolves.toMatchObject({ mode: "active" });
  } finally {
    finish?.();
  }
  await vi.advanceTimersByTimeAsync(500);
  expect(probe.readCatalog).toHaveBeenCalledOnce();
});
