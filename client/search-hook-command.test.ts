import { expect, it } from "vitest";
import { buildSearchHookInstallCommand } from "./search-hook-command";
import { describeResolvedPaths } from "../server/config";
import { settingsSchema } from "../shared/settings";

it("installs the search hook into the configured profile with safe POSIX quoting", () => {
  const resolvedPaths = describeResolvedPaths(settingsSchema.parse({
    profileDir: "/tmp/AGY user's profile",
    nodeBinary: "/usr/bin/node",
  }), { platform: "linux", home: "/home/test" });
  expect(buildSearchHookInstallCommand({
    resolvedPaths,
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

it("falls back to a placeholder node command when desktop host could not auto-detect standalone Node", () => {
  const resolvedPaths = describeResolvedPaths(settingsSchema.parse({}));
  expect(
    buildSearchHookInstallCommand({
      resolvedPaths: {
        ...resolvedPaths,
        platform: "win32",
        nodeBinary: "",
        hooksFile: "C:\\Users\\admin\\.gemini\\antigravity-cli\\config\\hooks.json",
      },
      searchPolicyPath: "C:\\Users\\admin\\.paseo\\plugin-data\\agy-magpie\\search-policy.ts",
    }),
  ).toBe(
    "& 'node.exe' 'C:\\Users\\admin\\.paseo\\plugin-data\\agy-magpie\\search-policy.ts' '--install' 'C:\\Users\\admin\\.gemini\\antigravity-cli\\config\\hooks.json'",
  );
  expect(
    buildSearchHookInstallCommand({
      resolvedPaths: {
        ...resolvedPaths,
        platform: "darwin",
        nodeBinary: "",
        hooksFile: "/Users/dev/.gemini/antigravity-cli/config/hooks.json",
      },
      searchPolicyPath: "/Users/dev/.paseo/plugin-data/agy-magpie/search-policy.ts",
    }),
  ).toBe(
    "node /Users/dev/.paseo/plugin-data/agy-magpie/search-policy.ts --install /Users/dev/.gemini/antigravity-cli/config/hooks.json",
  );
});
