import { expect, it } from "vitest";
import { buildSearchHookInstallCommand } from "./search-hook-command";
import { describeResolvedPaths } from "../server/config";
import { settingsSchema } from "../shared/settings";

it("installs the search hook into the configured profile with safe POSIX quoting", () => {
  const resolvedPaths = describeResolvedPaths(settingsSchema.parse({
    profileDir: "/tmp/AGY user's profile",
    nodeBinary: "/usr/bin/node",
  }));
  expect(buildSearchHookInstallCommand({
    resolvedPaths: { ...resolvedPaths, platform: "linux" },
    searchPolicyPath: "/tmp/plugin data/search-policy.ts",
  })).toBe("/usr/bin/node '/tmp/plugin data/search-policy.ts' --install '/tmp/AGY user'\"'\"'s profile/config/hooks.json'");
});

it("generates a PowerShell command for Windows paths with spaces and apostrophes", () => {
  const resolvedPaths = describeResolvedPaths(settingsSchema.parse({}));
  expect(buildSearchHookInstallCommand({
    resolvedPaths: {
      ...resolvedPaths,
      platform: "win32",
      nodeBinary: "C:\\Program Files\\nodejs\\node.exe",
      hooksFile: "C:\\AGY user's profile\\config\\hooks.json",
    },
    searchPolicyPath: "C:\\plugin data\\search-policy.ts",
  })).toBe("& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\plugin data\\search-policy.ts' '--install' 'C:\\AGY user''s profile\\config\\hooks.json'");
});
