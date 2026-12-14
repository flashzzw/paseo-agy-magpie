import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { GatewayCheckSummary } from "../shared/rpc";
import type { AdapterConfig } from "./config";
import { sanitizeErrorMessage } from "./error-utils";

const VERSION_TIMEOUT_MS = 15_000;
const GATEWAY_CHECK_TIMEOUT_MS = 30_000;
const MAX_CHECK_BYTES = 1024 * 1024;
const MAX_KEY_FILE_BYTES = 64 * 1024;
export const MIN_NODE_MAJOR = 24;
const NODE_VERSION_PATTERN = /^v(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

const rawGatewayCheckSchema = z.object({
  localModelCount: z.number().int().nonnegative(),
  remoteModelCount: z.number().int().nonnegative(),
  matchedModelCount: z.number().int().nonnegative(),
  defaultModel: z.string().min(1).nullable(),
  defaultLevel: z.string().min(1).nullable(),
});

export interface AdapterProbe {
  checkVersion(config: AdapterConfig, launcher: string, configPath: string, signal?: AbortSignal): Promise<string>;
  checkGateway(
    config: AdapterConfig,
    launcher: string,
    configPath: string,
    signal?: AbortSignal,
  ): Promise<GatewayCheckSummary>;
}

export function checkAdapterFiles(config: Pick<AdapterConfig, "keyFile" | "settingsFile">, baseDir?: string): void {
  for (const field of ["keyFile", "settingsFile"] as const) {
    let keyError: string | undefined;
    try {
      const filePath = baseDir ? resolve(baseDir, config[field]) : config[field];
      const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
      const fd = openSync(filePath, openFlags);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) throw new Error("需要普通文件");
        if (field === "keyFile") {
          if (stat.size > MAX_KEY_FILE_BYTES) {
            keyError = "keyFile 文件过大，请检查路径是否正确";
          } else {
            const buffer = Buffer.alloc(stat.size);
            const bytesRead = stat.size === 0 ? 0 : readSync(fd, buffer, 0, buffer.length, null);
            if (buffer.toString("utf8", 0, bytesRead).trim().length === 0) keyError = "keyFile 文件内容为空";
          }
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      throw new Error(`${field} 文件不存在或无法读取`);
    }
    if (keyError) throw new Error(keyError);
  }
}

function parseGatewayJson(text: string): z.output<typeof rawGatewayCheckSchema> | undefined {
  try {
    const parsed = rawGatewayCheckSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function extractGatewayJson(stdout: string): z.output<typeof rawGatewayCheckSchema> | undefined {
  const whole = parseGatewayJson(stdout);
  if (whole) return whole;
  for (const line of stdout.split(/\r?\n/).reverse()) {
    if (!line.trimStart().startsWith("{")) continue;
    const parsed = parseGatewayJson(line);
    if (parsed) return parsed;
  }
  return undefined;
}

function firstNonblankLine(text: string): string | undefined {
  return text.trim().split(/\r?\n/, 1)[0]?.trim() || undefined;
}

/**
 * Strips `ELECTRON_RUN_AS_NODE` (case-insensitively for Windows) so preflight
 * probes execute in the same environment Paseo uses when launching providers.
 */
export function buildProbeEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") continue;
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function parseNodeVersion(output: string | undefined): { version: string; major: number } | null {
  if (!output) return null;
  const match = NODE_VERSION_PATTERN.exec(output);
  if (!match) return null;
  return { version: match[0], major: Number(match[1]) };
}

async function assertStandaloneNode24(
  nodeBinary: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<void> {
  let stdout: string;
  let stderr: string;
  try {
    ({ stdout, stderr } = await execCommand(nodeBinary, ["--version"], {
      timeout: VERSION_TIMEOUT_MS,
      maxBuffer: 65_536,
      signal,
      env,
    }));
  } catch (error) {
    throw new Error(`Node / AGY 启动检查失败：无法执行 Node.js（${sanitizeErrorMessage(error, "请检查 nodeBinary 路径")}）`);
  }

  const reported = firstNonblankLine(stdout) ?? firstNonblankLine(stderr);
  const parsed = parseNodeVersion(reported);
  if (!parsed) {
    throw new Error(
      `Node / AGY 启动检查失败：指定的 nodeBinary 不是独立的 Node.js 可执行文件（--version 输出：${sanitizeErrorMessage(reported ?? "空")}），请填写独立的 Node.js ${MIN_NODE_MAJOR}+ 路径`,
    );
  }
  if (parsed.major < MIN_NODE_MAJOR) {
    throw new Error(
      `Node / AGY 启动检查失败：检测到 Node.js ${parsed.version}，但适配器需要 Node.js ${MIN_NODE_MAJOR} 或更高版本，请在高级设置中指定 Node ${MIN_NODE_MAJOR}+ 路径`,
    );
  }
}

export function createAdapterProbe(): AdapterProbe {
  return {
    async checkVersion(config, launcher, configPath, signal) {
      const env = buildProbeEnv();
      await assertStandaloneNode24(config.nodeBinary, env, signal);
      try {
        const { stdout, stderr } = await execCommand(
          config.nodeBinary,
          [launcher, "--config", configPath, "--version"],
          { timeout: VERSION_TIMEOUT_MS, maxBuffer: 65_536, signal, env },
        );
        return sanitizeErrorMessage(firstNonblankLine(stdout) ?? firstNonblankLine(stderr) ?? "ok");
      } catch (error) {
        throw new Error(`Node / AGY 启动检查失败：${sanitizeErrorMessage(error, "无法执行 node 或 agy")}`);
      }
    },

    async checkGateway(config, launcher, configPath, signal) {
      let stdout: string;
      try {
        ({ stdout } = await execCommand(
          config.nodeBinary,
          [launcher, "--config", configPath, "--check-gateway"],
          { timeout: GATEWAY_CHECK_TIMEOUT_MS, maxBuffer: MAX_CHECK_BYTES, signal, env: buildProbeEnv() },
        ));
      } catch (error) {
        throw new Error(`Magpie 网关连通性检查失败：${sanitizeErrorMessage(error, "适配器返回错误")}`);
      }

      const parsed = extractGatewayJson(stdout);
      if (!parsed) throw new Error("Magpie 网关连通性检查失败：适配器输出不是有效的诊断 JSON");

      return {
        checkedAt: new Date().toISOString(),
        ...parsed,
      };
    },
  };
}
