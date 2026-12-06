import { join, sep } from "node:path";
import { expect, it } from "vitest";
import { buildManagedCommand, createPluginPaths, isOwnManagedCommand } from "./paths";

const paths = createPluginPaths(join(sep, "paseo"));
const launcher = paths.launcherFor("previous-runtime");
const config = paths.adapterConfigPath;
const runtime = paths.runtimeDir;

it("recognizes the exact command shape from a previous runtime with normalized paths", () => {
  expect(isOwnManagedCommand(buildManagedCommand("python", launcher, config), paths)).toBe(true);
  expect(isOwnManagedCommand(buildManagedCommand(
    "python",
    `${runtime}${sep}..${sep}runtime${sep}previous-runtime${sep}launch.py`,
    `${paths.root}${sep}.${sep}adapter.json`,
  ), paths)).toBe(true);
});

it.each([
  { label: "missing command", command: null },
  { label: "missing Python", command: ["", launcher, "--config", config, "acp"] },
  { label: "missing launcher", command: ["python", "", "--config", config, "acp"] },
  { label: "extra flag", command: ["python", launcher, "--extra", "--config", config, "acp"] },
  { label: "wrong flag", command: ["python", launcher, "--other-config", config, "acp"] },
  { label: "missing config", command: ["python", launcher, "--config", "", "acp"] },
  { label: "other config", command: ["python", launcher, "--config", join(paths.root, "other.json"), "acp"] },
  { label: "wrong subcommand", command: ["python", launcher, "--config", config, "other"] },
  { label: "wrong launcher name", command: buildManagedCommand("python", join(runtime, "digest", "other.py"), config) },
  { label: "launcher without digest directory", command: buildManagedCommand("python", join(runtime, "launch.py"), config) },
  { label: "launcher nested under a digest", command: buildManagedCommand("python", join(runtime, "digest", "nested", "launch.py"), config) },
  { label: "launcher outside runtime", command: buildManagedCommand("python", join(`${runtime}-other`, "digest", "launch.py"), config) },
])("rejects commands with $label", ({ command }) => {
  expect(isOwnManagedCommand(command, paths)).toBe(false);
});
