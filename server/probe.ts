import { createHash } from "node:crypto";
import { execCommand } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { CatalogSummary } from "../shared/rpc";
import type { AdapterConfig } from "./config";

const VERSION_TIMEOUT_MS = 15_000;
const CATALOG_TIMEOUT_MS = 30_000;
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_LENGTH = 240;

const rawCatalogSchema = z.object({
  models: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().optional(),
        levels: z.array(z.string()).optional(),
      }),
    )
    .min(1),
  default_model: z.string().min(1),
  default_level: z.string().min(1),
});

export interface CatalogProbeResult {
  hash: string;
  summary: CatalogSummary;
}

export interface AdapterProbe {
  checkVersion(config: AdapterConfig, launcher: string, configPath: string, signal?: AbortSignal): Promise<string>;
  readCatalog(config: AdapterConfig, launcher: string, configPath: string, signal?: AbortSignal): Promise<CatalogProbeResult>;
}

/** Strips potential bearer/key tokens and prefers the last meaningful stderr line. */
export function sanitizeErrorMessage(error: unknown, fallback = "操作失败"): string {
  const lastLine = (text: string): string | undefined => {
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return lines[lines.length - 1];
  };

  let picked: string | undefined;
  if (error instanceof Error) {
    const withStderr = error as Error & { stderr?: unknown };
    if (typeof withStderr.stderr === "string") {
      picked = lastLine(withStderr.stderr);
    }
    if (!picked) {
      picked = lastLine(error.message);
    }
  } else if (typeof error === "string") {
    picked = lastLine(error);
  }

  const message = picked ?? fallback;
  const redacted = message
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token|authorization|secret)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]");
  return redacted.length > MAX_ERROR_LENGTH ? `${redacted.slice(0, MAX_ERROR_LENGTH)}…` : redacted;
}

export function createAdapterProbe(): AdapterProbe {
  return {
    async checkVersion(config, launcher, configPath, signal) {
      try {
        const result = await execCommand(
          config.pythonBinary,
          [launcher, "--config", configPath, "--version"],
          { timeout: VERSION_TIMEOUT_MS, maxBuffer: 65_536, signal },
        );
        const exitCode = (result as { exitCode?: number }).exitCode;
        if (typeof exitCode === "number" && exitCode !== 0) {
          const detail = result.stderr.trim() || `exit code ${exitCode}`;
          throw new Error(detail);
        }
        return result.stdout.trim().split(/\r?\n/)[0]?.trim() || "ok";
      } catch (error) {
        throw new Error(`AGY 启动检查失败：${sanitizeErrorMessage(error, "无法执行 python 或 agy")}`);
      }
    },

    async readCatalog(config, launcher, configPath, signal) {
      let stdout: string;
      try {
        const result = await execCommand(
          config.pythonBinary,
          [launcher, "--config", configPath, "--catalog-json"],
          { timeout: CATALOG_TIMEOUT_MS, maxBuffer: MAX_CATALOG_BYTES, signal },
        );
        const exitCode = (result as { exitCode?: number }).exitCode;
        if (typeof exitCode === "number" && exitCode !== 0) {
          const detail = result.stderr.trim() || `exit code ${exitCode}`;
          throw new Error(detail);
        }
        stdout = result.stdout.trim();
      } catch (error) {
        throw new Error(`读取 Magpie 模型目录失败：${sanitizeErrorMessage(error, "适配器返回错误")}`);
      }

      let parsed: z.output<typeof rawCatalogSchema>;
      try {
        parsed = rawCatalogSchema.parse(JSON.parse(stdout));
      } catch {
        throw new Error("读取 Magpie 模型目录失败：适配器输出不是有效的目录 JSON");
      }

      const hash = createHash("sha256").update(stdout).digest("hex");
      const models = parsed.models.map((item) => item.id);
      return {
        hash,
        summary: {
          checkedAt: new Date().toISOString(),
          defaultModel: parsed.default_model,
          defaultLevel: parsed.default_level,
          modelCount: models.length,
          models,
        },
      };
    },
  };
}
