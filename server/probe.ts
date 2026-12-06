import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { CatalogSummary } from "../shared/rpc";
import type { AdapterConfig } from "./config";
import { sanitizeErrorMessage } from "./error-utils";

const VERSION_TIMEOUT_MS = 15_000;
const CATALOG_TIMEOUT_MS = 30_000;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_KEY_FILE_BYTES = 64 * 1024;

const rawCatalogSchema = z.object({
  models: z.array(z.object({
    id: z.string().min(1),
    name: z.string().min(1).optional(),
    levels: z.array(z.string()).optional(),
  })).min(1),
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

function parseCatalogJson(text: string): z.output<typeof rawCatalogSchema> | undefined {
  try {
    const parsed = rawCatalogSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function catalogJson(stdout: string): z.output<typeof rawCatalogSchema> | undefined {
  const whole = parseCatalogJson(stdout);
  if (whole) return whole;
  for (const line of stdout.split(/\r?\n/).reverse()) {
    if (!line.trimStart().startsWith("{")) continue;
    const parsed = parseCatalogJson(line);
    if (parsed) return parsed;
  }
  return undefined;
}

function firstNonblankLine(text: string): string | undefined {
  return text.trim().split(/\r?\n/, 1)[0]?.trim() || undefined;
}

export function createAdapterProbe(): AdapterProbe {
  return {
    async checkVersion(config, launcher, configPath, signal) {
      try {
        const { stdout, stderr } = await execCommand(
          config.pythonBinary,
          [launcher, "--config", configPath, "--version"],
          { timeout: VERSION_TIMEOUT_MS, maxBuffer: 65_536, signal },
        );
        return sanitizeErrorMessage(firstNonblankLine(stdout) ?? firstNonblankLine(stderr) ?? "ok");
      } catch (error) {
        throw new Error(`AGY 启动检查失败：${sanitizeErrorMessage(error, "无法执行 python 或 agy")}`);
      }
    },

    async readCatalog(config, launcher, configPath, signal) {
      let stdout: string;
      try {
        ({ stdout } = await execCommand(
          config.pythonBinary,
          [launcher, "--config", configPath, "--catalog-json"],
          { timeout: CATALOG_TIMEOUT_MS, maxBuffer: MAX_CATALOG_BYTES, signal },
        ));
      } catch (error) {
        throw new Error(`读取 Magpie 模型目录失败：${sanitizeErrorMessage(error, "适配器返回错误")}`);
      }

      const parsed = catalogJson(stdout);
      if (!parsed) throw new Error("读取 Magpie 模型目录失败：适配器输出不是有效的目录 JSON");

      const modelDetails = parsed.models.map((model) => ({
        id: model.id,
        name: model.name ?? model.id,
        levels: model.levels ?? [],
      }));
      const catalog = { defaultModel: parsed.default_model, defaultLevel: parsed.default_level, modelDetails };
      return {
        hash: createHash("sha256").update(JSON.stringify(catalog)).digest("hex"),
        summary: {
          ...catalog,
          checkedAt: new Date().toISOString(),
          modelCount: modelDetails.length,
          models: modelDetails.map((model) => model.id),
        },
      };
    },
  };
}
