import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { emptyState, FileStateStore } from "./state";

let directory: string;
let target: string;
let store: FileStateStore;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "agy-magpie-state-"));
  target = join(directory, "state.json");
  store = new FileStateStore(target);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it("distinguishes a missing file from persisted empty state", () => {
  expect(store.read()).toEqual({ status: "missing", state: emptyState() });
  const state = { ...emptyState(), managed: true, agyVersion: "1.6.0" };
  store.write(state);
  expect(store.read()).toEqual({ status: "ok", state });
  if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o600);
});

it("strips legacy v0.2.0 catalog fields and managedCommand while preserving backup", () => {
  const state = {
    ...emptyState(),
    managed: true,
    backup: { previousCommand: ["custom-agy", "acp"], hadEntry: true, capturedAt: "2026-12-04T09:00:00Z" },
  };
  writeFileSync(
    target,
    JSON.stringify({
      ...state,
      agyVersion: undefined,
      managedCommand: ["python", "launch.py"],
      lastCatalogHash: "abc123",
      lastCatalogSummary: { checkedAt: "now", defaultModel: "m", defaultLevel: "high", modelCount: 1, models: ["m"] },
      lastRefreshedAt: "2026-12-04T09:05:00Z",
    }),
  );
  expect(store.read()).toEqual({ status: "ok", state });
});

it.each(['{"backup":', '{"version":1,"managed":"yes"}'])(
  "reports corrupt data and preserves its contents",
  (raw) => {
    writeFileSync(target, raw);
    expect(store.read()).toMatchObject({ status: "corrupt", rawError: expect.any(String), state: emptyState() });
    expect(readFileSync(target, "utf8")).toBe(raw);
  },
);

it("identifies the invalid field in a schema diagnostic", () => {
  writeFileSync(target, JSON.stringify({ ...emptyState(), managed: "invalid" }));
  expect(store.read()).toMatchObject({ status: "corrupt", rawError: expect.stringMatching(/^managed:/) });
});

it("cleans temporary files if the atomic rename fails", () => {
  mkdirSync(target);
  expect(() => store.write(emptyState())).toThrow();
  expect(readdirSync(directory)).toEqual(["state.json"]);
});
