import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { backupSummarySchema } from "../shared/rpc";
import { sanitizeErrorMessage } from "./error-utils";

/**
 * Persisted management state. Uses default Zod object stripping so legacy v0.2.0
 * catalog fields (`lastCatalogHash`, `lastCatalogSummary`, `lastRefreshedAt`)
 * are cleanly discarded on read and omitted on subsequent writes.
 */
export const managerStateSchema = z.object({
  version: z.literal(1),
  managed: z.boolean(),
  agyVersion: z.string().nullable().default(null),
  backup: backupSummarySchema.nullable(),
  lastError: z.string().nullable().default(null),
});

export type ManagerState = z.output<typeof managerStateSchema>;

export function emptyState(): ManagerState {
  return {
    version: 1,
    managed: false,
    agyVersion: null,
    backup: null,
    lastError: null,
  };
}

export type StateReadResult =
  | { status: "missing"; state: ManagerState }
  | { status: "ok"; state: ManagerState }
  | { status: "corrupt"; rawError: string; state: ManagerState };

export interface StateStore {
  read(): StateReadResult;
  write(state: ManagerState): void;
}

export class FileStateStore implements StateStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  read(): StateReadResult {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: "missing", state: emptyState() };
      }
      throw new Error("无法读取插件状态文件");
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      return {
        status: "corrupt",
        rawError: sanitizeErrorMessage(error, "插件状态格式无效"),
        state: emptyState(),
      };
    }

    const validated = managerStateSchema.safeParse(data);
    if (validated.success) return { status: "ok", state: validated.data };
    const issue = validated.error.issues[0];
    const diagnostic = issue ? `${issue.path.join(".") || "state.json"}: ${issue.message}` : "插件状态格式无效";
    return { status: "corrupt", rawError: sanitizeErrorMessage(diagnostic), state: emptyState() };
  }

  write(state: ManagerState): void {
    const validated = managerStateSchema.parse(state);
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.filePath);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
