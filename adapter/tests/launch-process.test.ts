import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adapterFiles } from "../../server/adapter-source";
import { materializeAdapter } from "../../server/materialize";
import { createPluginPaths } from "../../server/paths";

const runFile = promisify(execFile);
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "agy-magpie-process-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function setup(agyBinary: string) {
  const paths = createPluginPaths(directory);
  const { launcher } = materializeAdapter(paths, adapterFiles);
  const keyFile = join(directory, "gateway.key");
  const settingsFile = join(directory, "magpie-settings.json");
  const profileDir = join(directory, "profile");
  mkdirSync(join(profileDir, "config"), { recursive: true });
  writeFileSync(keyFile, "fixture-only-token");
  writeFileSync(settingsFile, JSON.stringify({
    model: "magpie/z/model:high",
    customModelsConfig: { customModels: {
      "magpie/a/model": { modelName: "a/model" },
      "magpie/z/model": { modelName: "z/model" },
      "magpie/z/model:high": { modelName: "z/model", thinkingLevel: "high" },
    } },
  }));
  writeFileSync(join(profileDir, "config", "mcp_config.json"), JSON.stringify({
    mcpServers: { "magpie-web-search": { command: "fixture-search", args: [] } },
  }));
  writeFileSync(paths.adapterConfigPath, JSON.stringify({
    gatewayUrl: "http://127.0.0.1:1",
    keyFile,
    settingsFile,
    agyBinary,
    profileDir,
    appDataDir: "fixture-acp",
  }));
  return { launcher, configPath: paths.adapterConfigPath, profileDir };
}

function writeAgyFixture(source: string): string {
  const executable = join(directory, "fake-agy.mjs");
  writeFileSync(executable, `#!${process.execPath}\n${source}\n`, { mode: 0o700 });
  return executable;
}

describe("native Node 24 launch lifecycle", () => {
  it("reports an unavailable AGY executable and closes the local gateway", async () => {
    const { launcher, configPath } = setup(join(directory, "missing-agy"));
    await expect(runFile(process.execPath, [launcher, "--config", configPath, "acp"], {
      timeout: 4_000,
    })).rejects.toMatchObject({ code: 1, killed: false, stderr: expect.stringContaining("ENOENT") });
  });

  it.skipIf(process.platform === "win32")("exits with the AGY code even while the client's stdin stays open", async () => {
    const { launcher, configPath } = setup(writeAgyFixture("process.exit(7);"));
    await expect(runFile(process.execPath, [launcher, "--config", configPath, "acp"], {
      timeout: 4_000,
    })).rejects.toMatchObject({ code: 7, killed: false });
  });

  it.skipIf(process.platform === "win32")("forwards ACP through the stable shim with local models, isolated profile, and merged MCP", async () => {
    const executable = writeAgyFixture(`
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
lines.on("line", async (line) => {
  const message = JSON.parse(line);
  const probe = await fetch(process.env.AGY_LLM_GATEWAY_URL + "/v1/models");
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
    models: process.env.AGY_LLM_GATEWAY_MODELS,
    protocol: process.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL,
    localTokenIsolated: process.env.AGY_LLM_GATEWAY_API_KEY !== "fixture-only-token",
    unauthenticatedStatus: probe.status,
    profile: process.env.GEMINI_HOME,
    args: process.argv.slice(2),
    servers: message.params.mcpServers,
    configOptions: [{ id: "model", category: "model", currentValue: "z/model", options: [] }],
  } }) + "\\n");
  lines.close();
  process.stdin.destroy();
});
`);
    const { launcher, configPath, profileDir } = setup(executable);
    const child = spawn(process.execPath, [launcher, "--config", configPath, "acp", "--fixture"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    const completion = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const timeout = setTimeout(() => child.kill("SIGTERM"), 4_000);
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: {
        mcpServers: [{ name: "existing", command: "existing-server", args: [], env: [] }],
      } }) + "\n");
      expect(await completion, stderr).toBe(0);
      expect(JSON.parse(stdout).result).toMatchObject({
        models: "z/model,a/model",
        protocol: "genai",
        localTokenIsolated: true,
        unauthenticatedStatus: 401,
        profile: profileDir,
        args: ["acp", "--disable-telemetry", "--gemini-dir", profileDir, "--app-data-dir", "fixture-acp", "--fixture"],
        servers: [
          { name: "existing" },
          { name: "magpie-web-search", command: "fixture-search" },
        ],
        configOptions: [
          { id: "model" },
          { id: "magpie_thinking_level", currentValue: "high" },
        ],
      });
    } finally {
      clearTimeout(timeout);
      child.stdin.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await completion;
    }
  });
});
