import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { materializeAdapter } from "./materialize";
import { buildManagedCommand, createPluginPaths, isOwnManagedCommand, type PluginPaths } from "./paths";

let home: string;
let paths: PluginPaths;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agy-magpie-runtime-"));
  paths = createPluginPaths(home);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("keeps the active digest and most recent historical digest and ignores unrelated directories", () => {
  const current = materializeAdapter(paths, { "launch.py": "current" });
  const now = Date.now() / 1000;
  const old = paths.runtimeEntryDir("a".repeat(64));
  const recent = paths.runtimeEntryDir("b".repeat(64));
  const unrelated = join(paths.runtimeDir, "manual-backup");
  for (const path of [old, recent, unrelated]) mkdirSync(path);
  utimesSync(old, now - 100, now - 100);
  utimesSync(recent, now - 20, now - 20);
  utimesSync(paths.runtimeEntryDir(current.digest), now - 200, now - 200);

  expect(materializeAdapter(paths, { "launch.py": "current" })).toEqual(current);
  expect(existsSync(current.launcher)).toBe(true);
  expect(existsSync(old)).toBe(false);
  expect(existsSync(recent)).toBe(true);
  expect(existsSync(unrelated)).toBe(true);
});

it("removes temporary files after a failed adapter write", () => {
  const current = materializeAdapter(paths, { "launch.py": "current" });
  rmSync(current.launcher);
  mkdirSync(current.launcher);
  expect(() => materializeAdapter(paths, { "launch.py": "current" })).toThrow();
  expect(readdirSync(paths.runtimeEntryDir(current.digest))).toEqual(["launch.py"]);
});

it("recognizes the managed command for a materialized launcher", () => {
  const { launcher } = materializeAdapter(paths, { "launch.py": "current" });
  expect(Object.isFrozen(paths)).toBe(true);
  expect(isOwnManagedCommand(buildManagedCommand("python3", launcher, paths.adapterConfigPath), paths)).toBe(true);
});
