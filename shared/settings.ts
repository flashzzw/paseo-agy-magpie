import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_APP_DATA_DIR = "antigravity-acp";
export const DEFAULT_UPSTREAM_TIMEOUT_SECONDS = 300;
export const DEFAULT_HEARTBEAT_SECONDS = 10;
export const DEFAULT_REFRESH_INTERVAL_SECONDS = 60;

/**
 * Host-scoped settings for managing Paseo's built-in Antigravity provider
 * through a Magpie model gateway.
 *
 * Only file locations and non-secret values live here. The Magpie gateway key
 * is referenced by path (`keyFile`) and never stored in this document.
 *
 * Empty path strings fall back to platform defaults resolved on the daemon host
 * (exposed at runtime through `ManagerStatus.resolvedPaths`).
 */
export const settingsSchema = z
  .object({
    gatewayUrl: z.string().trim().max(2048).default(""),
    keyFile: z.string().trim().max(4096).default(""),
    settingsFile: z.string().trim().max(4096).default(""),
    agyBinary: z.string().trim().max(4096).default(""),
    pythonBinary: z.string().trim().max(4096).default(""),
    profileDir: z.string().trim().max(4096).default(""),
    appDataDir: z.string().trim().max(256).default(DEFAULT_APP_DATA_DIR),
    upstreamTimeoutSeconds: z.number().int().min(1).max(86_400).default(DEFAULT_UPSTREAM_TIMEOUT_SECONDS),
    heartbeatSeconds: z.number().min(0.1).max(300).default(DEFAULT_HEARTBEAT_SECONDS),
    autoRefreshEnabled: z.boolean().default(true),
    refreshIntervalSeconds: z.number().int().min(15).max(86_400).default(DEFAULT_REFRESH_INTERVAL_SECONDS),
  })
  .strict();

export type AgyMagpieSettings = z.output<typeof settingsSchema>;

export const agyMagpieSettings = defineSettings({
  id: "settings",
  scope: "host",
  version: 1,
  schema: settingsSchema,
});
