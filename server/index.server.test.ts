import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPluginServer } from "../index.server";
import { applyRpc, preflightRpc, restoreRpc, statusRpc, statusSubscription, type ManagerStatus } from "../shared/rpc";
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

function setup(options: { managed?: boolean; external?: boolean } = {}) {
  const paths = createPluginPaths(home);
  if (options.managed) new FileStateStore(paths.statePath).write({ ...emptyState(), managed: true });
  const oldCommand = buildManagedCommand(process.execPath, paths.launcherPath, paths.adapterConfigPath);
  let command = options.external ? ["external-agy", "acp"] : options.managed ? oldCommand : null;
  const response = () => ({
    requestId: "test",
    config: { providers: { antigravity: command ? { command } : { enabled: true } } },
  });
  const paseo: PaseoControl = {
    config: {
      async get() {
        return response();
      },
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
  let values = settingsSchema.parse({ gatewayUrl: "https://gateway.test" });
  const settingsState = () => ({ status: "ready" as const, revision: String(revision), values });
  const unsubscribe = vi.fn(() => {
    listener = undefined;
  });
  const registerSettings = vi.fn(() => ({
    async read() {
      return settingsState();
    },
    subscribe(callback: (state: HostSettings) => void) {
      listener = callback;
      return unsubscribe;
    },
  }));
  const handlers = new Map<string, Handler>();
  const server = {
    registerSettings,
    handle(contract: { name: string }, handler: Handler) {
      handlers.set(contract.name, handler);
    },
  } as unknown as PluginServerContext;
  const probe = {
    checkVersion: vi.fn<AdapterProbe["checkVersion"]>().mockResolvedValue("agy 1.6.0"),
    checkGateway: vi.fn<AdapterProbe["checkGateway"]>().mockResolvedValue({
      checkedAt: "now",
      localModelCount: 2,
      remoteModelCount: 3,
      matchedModelCount: 2,
      defaultModel: "test/model",
      defaultLevel: "high",
    }),
  };
  cleanup = createPluginServer(server, { home, probe });
  return {
    handlers,
    registerSettings,
    paseo,
    probe,
    paths,
    unsubscribe,
    setSettings(next: Partial<AgyMagpieSettings>) {
      values = settingsSchema.parse({ ...values, ...next });
      revision++;
      listener?.(settingsState());
    },
    notifySettings() {
      listener?.(settingsState());
    },
    call(contract: { name: string }, input: unknown = {}, context: Partial<Context> = {}) {
      const handler = handlers.get(contract.name);
      if (!handler) throw new Error(`Handler ${contract.name} is missing`);
      return handler(input, { paseo, signal: new AbortController().signal, push: vi.fn(), ...context });
    },
  };
}

it("materializes stable shims on boot and registers host settings, four RPCs and status stream", async () => {
  const { call, handlers, paths, registerSettings, unsubscribe, setSettings } = setup();
  expect(existsSync(paths.launcherPath)).toBe(true);
  expect(existsSync(paths.searchPolicyPath)).toBe(true);
  expect(existsSync(paths.packageJsonPath)).toBe(true);
  expect(registerSettings).toHaveBeenCalledExactlyOnceWith(agyMagpieSettings);
  expect([...handlers.keys()].sort()).toEqual(
    [statusRpc, applyRpc, restoreRpc, preflightRpc, statusSubscription].map(({ name }) => name).sort(),
  );
  await expect(call(statusRpc)).resolves.toMatchObject({ mode: "unmanaged", searchPolicyPath: paths.searchPolicyPath });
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
  await expect(call(restoreRpc, { target: "backup" })).resolves.toMatchObject({ mode: "unmanaged" });
  expect(rejectedPush).toHaveBeenCalledOnce();
  await cleanup?.();
  cleanup = undefined;
  expect(unsubscribe).toHaveBeenCalledOnce();
  setSettings({ gatewayUrl: "https://after-cleanup.test" });
});

it("syncs adapter.json locally on settings changes when managed without polling or calling Paseo RPC", async () => {
  const { call, paths, setSettings } = setup();
  await call(applyRpc);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toContain("https://gateway.test");

  setSettings({ gatewayUrl: "https://updated-gateway.test" });
  await vi.advanceTimersByTimeAsync(500);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toContain("https://updated-gateway.test");

  await call(restoreRpc, { target: "backup" });
  setSettings({ gatewayUrl: "https://ignored-when-unmanaged.test" });
  await vi.advanceTimersByTimeAsync(500);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).not.toContain("ignored-when-unmanaged");
});

it("does not sync a revision rejected by apply, and syncs a subsequent saved revision", async () => {
  const { call, notifySettings, paths, probe, setSettings } = setup();
  await call(applyRpc);
  const original = readFileSync(paths.adapterConfigPath, "utf8");
  probe.checkVersion.mockRejectedValueOnce(new Error("invalid Node binary"));

  setSettings({ nodeBinary: "/bad/node", gatewayUrl: "https://rejected.test" });
  await expect(call(applyRpc)).rejects.toThrow("invalid Node binary");
  await vi.advanceTimersByTimeAsync(500);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toBe(original);

  notifySettings();
  await vi.advanceTimersByTimeAsync(500);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toBe(original);

  setSettings({ nodeBinary: "/fixed/node", gatewayUrl: "https://fixed.test" });
  await vi.advanceTimersByTimeAsync(500);
  expect(readFileSync(paths.adapterConfigPath, "utf8")).toContain("https://fixed.test");
});

it("backfills labelsCacheFile into an existing managed adapter.json on plugin boot", async () => {
  const { paths } = setup({ managed: true });
  await vi.advanceTimersByTimeAsync(500);
  expect(JSON.parse(readFileSync(paths.adapterConfigPath, "utf8"))).toMatchObject({
    gatewayUrl: "https://gateway.test",
    labelsCacheFile: paths.modelLabelsCachePath,
  });
});
