import { expect, it, vi } from "vitest";
import { createProviderControl, type PaseoControl } from "./provider-control";

type Patch = Parameters<PaseoControl["config"]["patch"]>[0];
const metadata = { providers: [{ provider: "antigravity", model: "test" }, { provider: "claude" }], instructions: "keep" };
const extras = { enabled: true, paseoTools: { enabled: true }, extra: { value: 42 } };
const external = ["custom-agy", "acp"];

function fixture(applyPatch = true, extraFields: Record<string, unknown> = {}) {
  let config = {
    providers: { antigravity: { ...extras, ...extraFields, command: external } } as Patch["providers"],
    metadataGeneration: metadata,
  };
  const response = () => ({ requestId: "test", config: structuredClone(config) });
  const get = vi.fn(async () => response());
  const patch = vi.fn(async (update: Patch) => {
    if (applyPatch) {
      const providers = { ...config.providers };
      for (const [key, entry] of Object.entries(update.providers ?? {})) {
        providers[key] = { ...providers[key], ...entry };
      }
      for (const key of update.removeProviders ?? []) delete providers[key];
      const metadataGeneration = {
        instructions: update.metadataGeneration?.instructions ?? config.metadataGeneration.instructions,
        providers:
          update.metadataGeneration?.providers ??
          config.metadataGeneration.providers.filter(({ provider }) => !update.removeProviders?.includes(provider)),
      };
      config = { providers, metadataGeneration };
    }
    return response();
  });
  const refresh = vi.fn<PaseoControl["providers"]["refresh"]>();
  const control = createProviderControl({ config: { get, patch }, providers: { refresh } });
  return { control, get, patch, refresh };
}

it("patches and verifies the managed command while preserving provider fields and detecting static models", async () => {
  const { control, patch, refresh } = fixture(true, { models: [{ id: "static-model" }] });
  const command = [process.execPath, "launch.ts", "acp"];
  expect(await control.setCommand(command)).toEqual(command);
  expect(patch).toHaveBeenCalledExactlyOnceWith({ providers: { antigravity: { command } } });
  const snap = await control.read();
  expect(snap.entry).toEqual({ ...extras, models: [{ id: "static-model" }], command });
  expect(snap.staticModelsOverride).toBe(true);
  await control.refreshCatalog();
  expect(refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["antigravity"] });
});

it("reports staticModelsOverride as false when models is absent or empty", async () => {
  expect((await fixture().control.read()).staticModelsOverride).toBe(false);
  expect((await fixture(true, { models: [] }).control.read()).staticModelsOverride).toBe(false);
});

it("uses two steps to clear the command while preserving extras and metadataGeneration", async () => {
  const { control, get, patch } = fixture();
  const current = await control.read();
  expect(await control.clearCommandPreservingExtras(current)).toBeNull();
  expect(patch.mock.calls).toEqual([
    [{ removeProviders: ["antigravity"] }],
    [{ providers: { antigravity: extras }, metadataGeneration: metadata }],
  ]);
  expect(get).toHaveBeenCalledOnce();
  const result = await control.read();
  expect(result.command).toBeNull();
  expect(result.entry).toEqual(extras);
  expect(result.rawConfig.metadataGeneration).toEqual(metadata);
});

it("rejects patches when set or clear fails verification", async () => {
  const { control } = fixture(false);
  await expect(control.setCommand(["different", "acp"])).rejects.toThrow("校验未生效");
  await expect(control.clearCommandPreservingExtras()).rejects.toThrow("清除 antigravity.command 覆盖失败");
});

it("restores the original entry and metadata when restoring extras fails partway", async () => {
  const { control, patch } = fixture();
  const applyPatch = patch.getMockImplementation()!;
  patch.mockImplementationOnce(applyPatch).mockRejectedValueOnce(new Error("patch unavailable"));
  await expect(control.clearCommandPreservingExtras()).rejects.toThrow("patch unavailable");
  const restored = await control.read();
  expect(restored.entry).toEqual({ ...extras, command: external });
  expect(restored.rawConfig.metadataGeneration).toEqual(metadata);
});
