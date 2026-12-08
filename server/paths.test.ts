import { join, sep } from "node:path";
import { expect, it } from "vitest";
import { buildManagedCommand, createPluginPaths, isOwnManagedCommand } from "./paths";

const paths = createPluginPaths(join(sep, "paseo"));
const stableLauncher = paths.launcherPath;
const runtimeTsLauncher = paths.runtimeLauncherFor("previous-runtime");
const legacyPyLauncher = join(paths.runtimeEntryDir("legacy-runtime"), "launch.py");
const config = paths.adapterConfigPath;
const runtime = paths.runtimeDir;

it("recognizes stable shim, versioned TS runtime and legacy Python runtime commands", () => {
  expect(isOwnManagedCommand(buildManagedCommand("node", stableLauncher, config), paths)).toBe(true);
  expect(isOwnManagedCommand(buildManagedCommand("node", runtimeTsLauncher, config), paths)).toBe(true);
  expect(isOwnManagedCommand(buildManagedCommand("python3", legacyPyLauncher, config), paths)).toBe(true);
  expect(
    isOwnManagedCommand(
      buildManagedCommand(
        "node",
        `${paths.root}${sep}.${sep}launch.ts`,
        `${paths.root}${sep}.${sep}adapter.json`,
      ),
      paths,
    ),
  ).toBe(true);
  expect(
    isOwnManagedCommand(
      buildManagedCommand(
        "python",
        `${runtime}${sep}..${sep}runtime${sep}previous-runtime${sep}launch.py`,
        `${paths.root}${sep}.${sep}adapter.json`,
      ),
      paths,
    ),
  ).toBe(true);
});

it.each([
  { label: "missing command", command: null },
  { label: "missing binary", command: ["", stableLauncher, "--config", config, "acp"] },
  { label: "missing launcher", command: ["node", "", "--config", config, "acp"] },
  { label: "extra flag", command: ["node", stableLauncher, "--extra", "--config", config, "acp"] },
  { label: "wrong flag", command: ["node", stableLauncher, "--other-config", config, "acp"] },
  { label: "missing config", command: ["node", stableLauncher, "--config", "", "acp"] },
  { label: "other config", command: ["node", stableLauncher, "--config", join(paths.root, "other.json"), "acp"] },
  { label: "wrong subcommand", command: ["node", stableLauncher, "--config", config, "other"] },
  { label: "wrong launcher name at root", command: buildManagedCommand("node", join(paths.root, "other.ts"), config) },
  { label: "wrong launcher name in runtime", command: buildManagedCommand("node", join(runtime, "digest", "other.ts"), config) },
  { label: "launcher directly under runtime", command: buildManagedCommand("node", join(runtime, "launch.ts"), config) },
  { label: "launcher nested under a digest", command: buildManagedCommand("node", join(runtime, "digest", "nested", "launch.ts"), config) },
  { label: "launcher outside runtime", command: buildManagedCommand("node", join(`${runtime}-other`, "digest", "launch.ts"), config) },
])("rejects commands with $label", ({ command }) => {
  expect(isOwnManagedCommand(command, paths)).toBe(false);
});
