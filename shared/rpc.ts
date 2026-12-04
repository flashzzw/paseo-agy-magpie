import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const PLUGIN_ID = "agy-magpie";
export const TARGET_PROVIDER_ID = "antigravity";

export const managementModeSchema = z.enum([
  "unmanaged",
  "active",
  "outdated",
  "external_override",
]);
export type ManagementMode = z.output<typeof managementModeSchema>;

export const catalogSummarySchema = z.object({
  checkedAt: z.string(),
  defaultModel: z.string().nullable(),
  defaultLevel: z.string().nullable(),
  modelCount: z.number().int().nonnegative(),
  models: z.array(z.string()),
});
export type CatalogSummary = z.output<typeof catalogSummarySchema>;

export const backupSummarySchema = z.object({
  capturedAt: z.string(),
  hadEntry: z.boolean(),
  previousCommand: z.array(z.string()).nullable(),
});
export type BackupSummary = z.output<typeof backupSummarySchema>;

export const statusSchema = z.object({
  targetProvider: z.literal(TARGET_PROVIDER_ID),
  mode: managementModeSchema,
  managed: z.boolean(),
  canRestore: z.boolean(),
  currentCommand: z.array(z.string()).nullable(),
  desiredCommand: z.array(z.string()).nullable(),
  adapterConfigPath: z.string(),
  backup: backupSummarySchema.nullable(),
  autoRefreshEnabled: z.boolean(),
  refreshIntervalSeconds: z.number().int().positive(),
  catalog: catalogSummarySchema.nullable(),
  lastRefreshedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  settingsError: z.string().nullable(),
});
export type ManagerStatus = z.output<typeof statusSchema>;

export const applyInputSchema = z
  .object({
    force: z.boolean().optional(),
    skipVersionCheck: z.boolean().optional(),
  })
  .strict();

export const restoreInputSchema = z
  .object({
    /**
     * - "backup": restore the command captured before this plugin took over (or remove `command` if none existed)
     * - "default": remove `command` override so Paseo runs its built-in default `agy acp`
     */
    target: z.enum(["backup", "default"]).default("backup"),
  })
  .strict();

export const statusRpc = defineRpc({
  name: "agy-magpie.status",
  input: z.object({}).strict(),
  output: statusSchema,
});

export const applyRpc = defineRpc({
  name: "agy-magpie.apply",
  input: applyInputSchema,
  output: statusSchema,
});

export const restoreRpc = defineRpc({
  name: "agy-magpie.restore",
  input: restoreInputSchema,
  output: statusSchema,
});

export const refreshRpc = defineRpc({
  name: "agy-magpie.refresh",
  input: z.object({}).strict(),
  output: statusSchema,
});
