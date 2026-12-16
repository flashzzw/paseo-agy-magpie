import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildHookCommand, evaluateHookPayload, HOOK_NAME, installHook, REASON } from "../search-policy.ts";
import { adapterFiles } from "../../server/adapter-source";
import { materializeAdapter } from "../../server/materialize";
import { createPluginPaths } from "../../server/paths";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agy-magpie-search-policy-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("adapter/search-policy", () => {
  it("denies built-in search_web and allows other tools or malformed payloads", () => {
    const denied = evaluateHookPayload(JSON.stringify({ toolCall: { name: "search_web" } }));
    expect(JSON.parse(denied)).toEqual({ decision: "deny", reason: REASON });
    expect(evaluateHookPayload(JSON.stringify({ toolCall: { name: "read_file" } }))).toBe("");
    expect(evaluateHookPayload("not-json")).toBe("");
    expect(evaluateHookPayload("[]")).toBe("");
  });

  it("quotes POSIX and Windows hook commands safely", () => {
    expect(buildHookCommand("/usr/bin/node", "/tmp/my dir/search-policy.ts", "linux")).toBe(
      "/usr/bin/node '/tmp/my dir/search-policy.ts'",
    );
    const winCmd = buildHookCommand("C:\\Program Files\\nodejs\\node.exe", "C:\\a b\\search-policy.ts", "win32");
    expect(winCmd).toBe('""C:\\Program Files\\nodejs\\node.exe" "C:\\a b\\search-policy.ts""');
  });

  it("installs hook atomically, preserves unrelated hooks, and is idempotent", () => {
    const hooksPath = join(dir, "hooks.json");
    writeFileSync(hooksPath, JSON.stringify({ otherHook: { PreToolUse: [] } }));

    expect(installHook(hooksPath, "/usr/bin/node /stable/search-policy.ts")).toBe(true);
    expect(installHook(hooksPath, "/usr/bin/node /stable/search-policy.ts")).toBe(false);

    const parsed = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(parsed.otherHook).toEqual({ PreToolUse: [] });
    expect(parsed[HOOK_NAME].PreToolUse[0]).toEqual({
      matcher: "^search_web$",
      hooks: [{ type: "command", command: "/usr/bin/node /stable/search-policy.ts", timeout: 5 }],
    });
  });

  it("materialized stable search-policy.ts shim installs its own stable path and runs as a PreToolUse hook", () => {
    const paths = createPluginPaths(dir);
    const materialized = materializeAdapter(paths, adapterFiles);
    const hooksPath = join(dir, "antigravity-cli", "hooks.json");

    const installOut = execFileSync(
      process.execPath,
      [materialized.searchPolicy, "--install", hooksPath],
      { encoding: "utf8" },
    );
    expect(installOut).toContain("Installed Magpie search hook");

    const hooks = JSON.parse(readFileSync(hooksPath, "utf8"));
    const registeredCmd: string = hooks[HOOK_NAME].PreToolUse[0].hooks[0].command;
    // Must point to stable `<root>/search-policy.ts`, NOT `runtime/<digest>/search-policy.ts`.
    expect(registeredCmd).toContain(paths.searchPolicyPath);
    expect(registeredCmd).not.toContain(materialized.digest);

    // Executing the shim via stdin denies search_web and allows read_file.
    const denyOut = execFileSync(process.execPath, [materialized.searchPolicy], {
      input: JSON.stringify({ toolCall: { name: "search_web" } }),
      encoding: "utf8",
    });
    expect(JSON.parse(denyOut)).toEqual({ decision: "deny", reason: REASON });

    const allowOut = execFileSync(process.execPath, [materialized.searchPolicy], {
      input: JSON.stringify({ toolCall: { name: "web_search" } }),
      encoding: "utf8",
    });
    expect(allowOut).toBe("");
  });
});
