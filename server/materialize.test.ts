import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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

it("materializes stable shims and package.json, retains the latest historical digest, and ignores unrelated dirs", () => {
  const current = materializeAdapter(paths, {
    "launch.ts": "export async function main() { return 0; }\n",
    "search-policy.ts": "export async function main() { return 0; }\n",
  });
  expect(current.launcher).toBe(paths.launcherPath);
  expect(current.searchPolicy).toBe(paths.searchPolicyPath);
  expect(JSON.parse(readFileSync(paths.packageJsonPath, "utf8"))).toEqual({ type: "module" });
  expect(readFileSync(paths.launcherPath, "utf8")).toContain(`./runtime/${current.digest}/launch.ts`);
  expect(readFileSync(paths.searchPolicyPath, "utf8")).toContain(`./runtime/${current.digest}/search-policy.ts`);

  const now = Date.now() / 1000;
  const old = paths.runtimeEntryDir("a".repeat(64));
  const recent = paths.runtimeEntryDir("b".repeat(64));
  const unrelated = join(paths.runtimeDir, "manual-backup");
  for (const path of [old, recent, unrelated]) mkdirSync(path);
  utimesSync(old, now - 100, now - 100);
  utimesSync(recent, now - 20, now - 20);
  utimesSync(paths.runtimeEntryDir(current.digest), now - 200, now - 200);

  expect(
    materializeAdapter(paths, {
      "launch.ts": "export async function main() { return 0; }\n",
      "search-policy.ts": "export async function main() { return 0; }\n",
    }),
  ).toEqual(current);
  expect(existsSync(current.launcher)).toBe(true);
  expect(existsSync(paths.runtimeLauncherFor(current.digest))).toBe(true);
  expect(existsSync(old)).toBe(false);
  expect(existsSync(recent)).toBe(true);
  expect(existsSync(unrelated)).toBe(true);
});

it("advances stable shims atomically when the adapter digest changes", () => {
  const first = materializeAdapter(paths, { "launch.ts": "export const v = 1;\n" });
  const second = materializeAdapter(paths, { "launch.ts": "export const v = 2;\n" });
  expect(second.launcher).toBe(first.launcher);
  expect(second.digest).not.toBe(first.digest);
  expect(readFileSync(paths.launcherPath, "utf8")).toContain(`./runtime/${second.digest}/launch.ts`);
  expect(existsSync(paths.runtimeEntryDir(first.digest))).toBe(true);
  expect(existsSync(paths.runtimeEntryDir(second.digest))).toBe(true);
});

it("retains legacy Python runtimes across upgrades until the user has migrated their command and hooks", () => {
  const legacy = paths.runtimeEntryDir("a".repeat(64));
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "launch.py"), "print('legacy')\n");
  writeFileSync(join(legacy, "search_policy.py"), "print('hook')\n");
  const oldTime = Date.now() / 1000 - 100;
  utimesSync(legacy, oldTime, oldTime);
  materializeAdapter(paths, { "launch.ts": "export const version = 1;\n" });
  materializeAdapter(paths, { "launch.ts": "export const version = 2;\n" });
  expect(readFileSync(join(legacy, "launch.py"), "utf8")).toBe("print('legacy')\n");
  expect(existsSync(join(legacy, "search_policy.py"))).toBe(true);
});

it("removes temporary files after a failed adapter write", () => {
  const current = materializeAdapter(paths, { "launch.ts": "current" });
  const target = paths.runtimeLauncherFor(current.digest);
  rmSync(target);
  mkdirSync(target);
  expect(() => materializeAdapter(paths, { "launch.ts": "current" })).toThrow();
  expect(readdirSync(paths.runtimeEntryDir(current.digest))).toEqual(["launch.ts"]);
});

it("recognizes the managed command for the materialized stable launcher", () => {
  const { launcher } = materializeAdapter(paths, { "launch.ts": "current" });
  expect(Object.isFrozen(paths)).toBe(true);
  expect(isOwnManagedCommand(buildManagedCommand(process.execPath, launcher, paths.adapterConfigPath), paths)).toBe(
    true,
  );
});
