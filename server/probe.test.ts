import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { settingsSchema } from "../shared/settings";
import { resolveAdapterConfig } from "./config";
import { checkAdapterFiles, createAdapterProbe } from "./probe";

const probe = createAdapterProbe();
let directory: string;
let launcher: string;
let configPath: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "agy-magpie-probe-"));
  launcher = join(directory, "fake adapter.mjs");
  configPath = join(directory, "adapter.json");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const config = resolveAdapterConfig(
  settingsSchema.parse({
    gatewayUrl: "https://gateway.test",
    nodeBinary: process.execPath,
  }),
);

const rawGatewayReport = {
  localModelCount: 3,
  remoteModelCount: 5,
  matchedModelCount: 2,
  defaultModel: "test/one",
  defaultLevel: "high",
};

function gatewayScript(stdout: string) {
  writeFileSync(
    launcher,
    [
      "if (process.argv[2] !== '--config' || process.argv[4] !== '--check-gateway') process.exit(2);",
      `process.stdout.write(${JSON.stringify(`${stdout}\n`)});`,
    ].join("\n"),
  );
}

it("returns the reported AGY version", async () => {
  writeFileSync(
    launcher,
    [
      "if (process.argv[2] !== '--config' || process.argv[4] !== '--version') process.exit(2);",
      "console.log('agy 1.6.0');",
    ].join("\n"),
  );
  await expect(probe.checkVersion(config, launcher, configPath)).resolves.toBe("agy 1.6.0");
});

it.each([
  ["\n  agy 1.6.0 Bearer fake-credential\r\nextra", "agy 2.0.0", "agy 1.6.0 Bearer [REDACTED]"],
  ["\n  ", "\n  agy 1.6.0 token=fake-credential\nextra", "agy 1.6.0 token=[REDACTED]"],
  ["", "\n  ", "ok"],
])("uses the first available version line and redacts it (%j, %j)", async (stdout, stderr, expected) => {
  writeFileSync(
    launcher,
    `process.stdout.write(${JSON.stringify(stdout)});\nprocess.stderr.write(${JSON.stringify(stderr)});\n`,
  );
  await expect(probe.checkVersion(config, launcher, configPath)).resolves.toBe(expected);
});

it("accepts whole pretty JSON and the last valid gateway check report among stdout log lines", async () => {
  gatewayScript(JSON.stringify(rawGatewayReport, null, 2));
  const result = await probe.checkGateway(config, launcher, configPath);
  expect(result).toMatchObject({
    localModelCount: 3,
    remoteModelCount: 5,
    matchedModelCount: 2,
    defaultModel: "test/one",
    defaultLevel: "high",
    checkedAt: expect.any(String),
  });

  for (const stdout of [
    `initial log\n${JSON.stringify(rawGatewayReport)}`,
    `before\r\n${JSON.stringify({ ...rawGatewayReport, matchedModelCount: 1 })}\r\n  ${JSON.stringify(rawGatewayReport)}\r\n{"localModelCount":"bad"}\r\n{unfinished\r\nafter`,
  ]) {
    gatewayScript(stdout);
    await expect(probe.checkGateway(config, launcher, configPath)).resolves.toMatchObject({
      matchedModelCount: 2,
    });
  }
});

it("rejects stdout without any schema-valid gateway report", async () => {
  gatewayScript('before\n{"models":[]}\n{unfinished');
  await expect(probe.checkGateway(config, launcher, configPath)).rejects.toThrow("适配器输出不是有效的诊断 JSON");
});

it("returns a sanitized stderr diagnostic on nonzero exit", async () => {
  writeFileSync(
    launcher,
    "console.error('trace line\\nrequest failed Bearer fake-credential\\n');\nprocess.exit(7);\n",
  );
  await expect(probe.checkVersion(config, launcher, configPath)).rejects.toThrow(
    "Node / AGY 启动检查失败：request failed Bearer [REDACTED]",
  );
  await expect(probe.checkGateway(config, launcher, configPath)).rejects.toThrow(
    "Magpie 网关连通性检查失败：request failed Bearer [REDACTED]",
  );
});

it("checks readable regular files and requires a nonblank key", () => {
  const keyFile = join(directory, "test.key");
  const settingsFile = join(directory, "settings.json");
  expect(() => checkAdapterFiles({ keyFile, settingsFile })).toThrow("keyFile 文件不存在或无法读取");
  writeFileSync(keyFile, "");
  expect(() => checkAdapterFiles({ keyFile, settingsFile })).toThrow("keyFile 文件内容为空");
  writeFileSync(keyFile, "  \n");
  expect(() => checkAdapterFiles({ keyFile, settingsFile })).toThrow("keyFile 文件内容为空");
  writeFileSync(keyFile, "test-key");
  expect(() => checkAdapterFiles({ keyFile, settingsFile: directory })).toThrow("settingsFile 文件不存在或无法读取");
  writeFileSync(settingsFile, "{}");
  expect(() => checkAdapterFiles({ keyFile, settingsFile })).not.toThrow();
});

it("resolves file paths from the adapter config directory and bounds key reads at 64 KiB", () => {
  const keyFile = "relative.key";
  const settingsFile = "relative-settings.json";
  const keyPath = join(directory, keyFile);
  writeFileSync(join(directory, settingsFile), "{}");

  writeFileSync(keyPath, "x".repeat(64 * 1024 + 1));
  expect(() => checkAdapterFiles({ keyFile, settingsFile }, directory)).toThrow("keyFile 文件过大");
  writeFileSync(keyPath, "x".repeat(64 * 1024));
  expect(() => checkAdapterFiles({ keyFile, settingsFile }, directory)).not.toThrow();
  expect(() => checkAdapterFiles({ keyFile: keyPath, settingsFile }, directory)).not.toThrow();
});
