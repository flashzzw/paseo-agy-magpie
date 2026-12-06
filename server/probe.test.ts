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
  launcher = join(directory, "fake adapter.py");
  configPath = join(directory, "adapter.json");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const config = resolveAdapterConfig(settingsSchema.parse({
  gatewayUrl: "https://gateway.test",
  pythonBinary: process.platform === "win32" ? "python.exe" : "python3",
}));
const rawCatalog = {
  models: [{ id: "test/one", name: "One", levels: ["low", "high"] }, { id: "test/two" }],
  default_model: "test/one",
  default_level: "high",
};

function catalogScript(stdout: string) {
  writeFileSync(launcher, `import sys\nassert sys.argv[1] == '--config'\nassert sys.argv[3] == '--catalog-json'\nprint(${JSON.stringify(stdout)})\n`);
}

it("returns the reported AGY version", async () => {
  writeFileSync(launcher, "import sys\nassert sys.argv[1] == '--config'\nassert sys.argv[3] == '--version'\nprint('agy 1.6.0')\n");
  await expect(probe.checkVersion(config, launcher, configPath)).resolves.toBe("agy 1.6.0");
});

it.each([
  ["\n  agy 1.6.0 Bearer fake-credential\r\nextra", "agy 2.0.0", "agy 1.6.0 Bearer [REDACTED]"],
  ["\n  ", "\n  agy 1.6.0 token=fake-credential\nextra", "agy 1.6.0 token=[REDACTED]"],
  ["", "\n  ", "ok"],
])("uses the first available version line and redacts it (%j, %j)", async (stdout, stderr, expected) => {
  writeFileSync(launcher, `import sys\nsys.stdout.write(${JSON.stringify(stdout)})\nsys.stderr.write(${JSON.stringify(stderr)})\n`);
  await expect(probe.checkVersion(config, launcher, configPath)).resolves.toBe(expected);
});

it("accepts whole pretty JSON and the last valid catalog among stdout log lines", async () => {
  catalogScript(JSON.stringify(rawCatalog, null, 2));
  const result = await probe.readCatalog(config, launcher, configPath);
  expect(result.summary).toMatchObject({
    defaultModel: "test/one",
    defaultLevel: "high",
    modelCount: 2,
    models: ["test/one", "test/two"],
    modelDetails: [{ id: "test/one", name: "One", levels: ["low", "high"] }, { id: "test/two", name: "test/two", levels: [] }],
  });
  for (const stdout of [
    `initial log\n${JSON.stringify(rawCatalog)}`,
    `before\r\n${JSON.stringify({ ...rawCatalog, default_level: "low" })}\r\n  ${JSON.stringify(rawCatalog)}\r\n{"models":[]}\r\n{unfinished\r\nafter`,
  ]) {
    catalogScript(stdout);
    await expect(probe.readCatalog(config, launcher, configPath)).resolves.toMatchObject({ hash: result.hash });
  }
});

it("rejects stdout without any schema-valid catalog", async () => {
  catalogScript('before\n{"models":[]}\n{unfinished');
  await expect(probe.readCatalog(config, launcher, configPath)).rejects.toThrow("适配器输出不是有效的目录 JSON");
});

it("accepts a catalog over the previous 2 MiB stdout cap", async () => {
  writeFileSync(launcher, `import json\nprint(json.dumps({"models": [{"id": "test/one", "name": "x" * (3 * 1024 * 1024)}], "default_model": "test/one", "default_level": "high"}))\n`);
  const catalog = await probe.readCatalog(config, launcher, configPath);
  expect(catalog.summary.modelCount).toBe(1);
});

it("returns a sanitized stderr diagnostic on nonzero exit", async () => {
  writeFileSync(launcher, "import sys\nprint('trace line\\nrequest failed Bearer fake-credential\\n', file=sys.stderr)\nsys.exit(7)\n");
  await expect(probe.checkVersion(config, launcher, configPath)).rejects.toThrow("AGY 启动检查失败：request failed Bearer [REDACTED]");
  await expect(probe.readCatalog(config, launcher, configPath)).rejects.toThrow("读取 Magpie 模型目录失败：request failed Bearer [REDACTED]");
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
