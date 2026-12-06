import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { settingsSchema } from "./settings";

export const PLUGIN_ID = "agy-magpie";
export const TARGET_PROVIDER_ID = "antigravity";

/**
 * Management state derived from persisted state + Paseo's live `antigravity.command`:
 * - `unmanaged`: plugin is not managing Antigravity and live command does not belong to this plugin
 * - `active`: managed and live command matches desired command
 * - `outdated`: managed and either live command is an older plugin command or was cleared (missing)
 * - `stale_unmanaged`: not marked managed, yet live command still points to this plugin's runtime
 * - `external_override`: managed, yet live command was replaced by a non-empty external command
 */
export const managementModeSchema = z.enum([
  "unmanaged",
  "active",
  "outdated",
  "stale_unmanaged",
  "external_override",
]);
export type ManagementMode = z.output<typeof managementModeSchema>;

export const catalogModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  levels: z.array(z.string()),
});
export type CatalogModel = z.output<typeof catalogModelSchema>;

export const catalogSummarySchema = z.object({
  checkedAt: z.string(),
  defaultModel: z.string().nullable(),
  defaultLevel: z.string().nullable(),
  modelCount: z.number().int().nonnegative(),
  models: z.array(z.string()),
  modelDetails: z.array(catalogModelSchema).optional(),
});
export type CatalogSummary = z.output<typeof catalogSummarySchema>;

export const backupSummarySchema = z.object({
  capturedAt: z.string(),
  hadEntry: z.boolean(),
  previousCommand: z.array(z.string()).nullable(),
});
export type BackupSummary = z.output<typeof backupSummarySchema>;

export const resolvedPathsSchema = z.object({
  platform: z.string(),
  keyFile: z.string(),
  settingsFile: z.string(),
  agyBinary: z.string(),
  pythonBinary: z.string(),
  profileDir: z.string(),
});
export type ResolvedPaths = z.output<typeof resolvedPathsSchema>;

export const statusSchema = z.object({
  targetProvider: z.literal(TARGET_PROVIDER_ID),
  mode: managementModeSchema,
  managed: z.boolean(),
  canRestore: z.boolean(),
  stateCorrupt: z.boolean(),
  watcherActive: z.boolean(),
  agyVersion: z.string().nullable(),
  currentCommand: z.array(z.string()).nullable(),
  desiredCommand: z.array(z.string()).nullable(),
  adapterConfigPath: z.string(),
  resolvedPaths: resolvedPathsSchema,
  defaultPaths: resolvedPathsSchema,
  backup: backupSummarySchema.nullable(),
  autoRefreshEnabled: z.boolean(),
  refreshIntervalSeconds: z.number().int().positive(),
  catalog: catalogSummarySchema.nullable(),
  lastRefreshedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  settingsError: z.string().nullable(),
});
export type ManagerStatus = z.output<typeof statusSchema>;

export const preflightStepStatusSchema = z.enum(["pass", "fail", "skip"]);
export type PreflightStepStatus = z.output<typeof preflightStepStatusSchema>;

export const preflightStepSchema = z.object({
  id: z.enum(["config", "files", "runtime", "catalog"]),
  status: preflightStepStatusSchema,
  summary: z.string(),
  detail: z.string().nullable(),
});
export type PreflightStep = z.output<typeof preflightStepSchema>;

export const preflightInputSchema = z
  .object({
    /** Optional unsaved draft settings to test before saving. Falls back to saved host settings. */
    settings: settingsSchema.optional(),
  })
  .strict();

export const preflightOutputSchema = z.object({
  ok: z.boolean(),
  checkedAt: z.string(),
  agyVersion: z.string().nullable(),
  catalog: catalogSummarySchema.nullable(),
  steps: z.array(preflightStepSchema),
});
export type PreflightResult = z.output<typeof preflightOutputSchema>;

export const applyInputSchema = z
  .object({
    force: z.boolean().optional(),
    acknowledgeCorruptState: z.boolean().optional(),
    skipVersionCheck: z.boolean().optional(),
  })
  .strict();

export const restoreTargetSchema = z.enum(["backup", "default", "abandon"]);
export type RestoreTarget = z.output<typeof restoreTargetSchema>;

export const restoreInputSchema = z
  .object({
    /**
     * - "backup": restore the command captured before this plugin took over (or remove `command` if none existed)
     * - "default": remove `command` override so Paseo runs its built-in default `agy acp`
     * - "abandon": drop plugin management metadata without modifying Paseo's current `antigravity.command`
     */
    target: restoreTargetSchema.default("backup"),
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

export const preflightRpc = defineRpc({
  name: "agy-magpie.preflight",
  input: preflightInputSchema,
  output: preflightOutputSchema,
});

export const statusSubscription = defineSubscription({
  name: "agy-magpie.status.stream",
  input: z.object({}).strict(),
  event: statusSchema,
});
