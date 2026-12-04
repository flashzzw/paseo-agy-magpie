import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Host-scoped settings for managing Paseo's built-in Antigravity provider
 * through a Magpie model gateway.
 *
 * Only file locations and non-secret values live here. The Magpie gateway key
 * is referenced by path (`keyFile`) and never stored in this document.
 *
 * Empty path strings fall back to platform defaults resolved on the daemon host:
 * - pythonBinary: /usr/bin/python3 (Linux/WSL) or python.exe (Windows)
 * - agyBinary:    ~/.local/bin/agy (Linux/WSL) or %LOCALAPPDATA%\agy\bin\agy.exe (Windows)
 * - keyFile:      ~/.config/paseo/agy-magpie.key
 * - settingsFile: ~/.gemini/antigravity-cli/magpie-settings.json
 * - profileDir:   ~/.local/share/paseo/antigravity-acp/profile (Linux/WSL); unset on Windows
 */
export const settingsSchema = z
  .object({
    gatewayUrl: z.string().trim().max(2048).default(""),
    keyFile: z.string().trim().max(4096).default(""),
    settingsFile: z.string().trim().max(4096).default(""),
    agyBinary: z.string().trim().max(4096).default(""),
    pythonBinary: z.string().trim().max(4096).default(""),
    profileDir: z.string().trim().max(4096).default(""),
    appDataDir: z.string().trim().max(256).default("antigravity-acp"),
    upstreamTimeoutSeconds: z.number().int().min(1).max(86_400).default(300),
    heartbeatSeconds: z.number().min(0.1).max(300).default(10),
    autoRefreshEnabled: z.boolean().default(true),
    refreshIntervalSeconds: z.number().int().min(15).max(86_400).default(60),
  })
  .strict();

export type AgyMagpieSettings = z.output<typeof settingsSchema>;

export const agyMagpieSettings = defineSettings({
  id: "settings",
  scope: "host",
  version: 1,
  schema: settingsSchema,
});
