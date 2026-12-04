import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { backupSummarySchema, catalogSummarySchema } from "../shared/rpc";

export const managerStateSchema = z.object({
  version: z.literal(1),
  managed: z.boolean(),
  managedCommand: z.array(z.string().min(1)).min(1).nullable(),
  backup: backupSummarySchema.nullable(),
  lastCatalogHash: z.string().min(1).nullable(),
  lastCatalogSummary: catalogSummarySchema.nullable(),
  lastRefreshedAt: z.string().nullable(),
  lastError: z.string().nullable(),
});

export type ManagerState = z.output<typeof managerStateSchema>;

export function emptyState(): ManagerState {
  return {
    version: 1,
    managed: false,
    managedCommand: null,
    backup: null,
    lastCatalogHash: null,
    lastCatalogSummary: null,
    lastRefreshedAt: null,
    lastError: null,
  };
}

export interface StateStore {
  read(): ManagerState;
  write(state: ManagerState): void;
}

/**
 * File-backed state store for plugin management metadata and restore backup.
 * Never holds gateway secrets; still written with 0600 permissions under plugin-data.
 */
export class FileStateStore implements StateStore {
  constructor(private readonly filePath: string) {}

  read(): ManagerState {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyState();
      }
      throw new Error("无法读取插件状态文件");
    }
    try {
      return managerStateSchema.parse(JSON.parse(raw));
    } catch {
      return emptyState();
    }
  }

  write(state: ManagerState): void {
    const validated = managerStateSchema.parse(state);
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.filePath);
  }
}
