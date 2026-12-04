import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Host-scoped settings for the Antigravity · Magpie provider.
 *
 * Only file locations and non-secret values live here. The Magpie gateway key
 * is referenced by path (`keyFile`) and never stored in this document.
 *
 * Empty strings mean "use the platform default", which the server resolves:
 * - pythonBinary: /usr/bin/python3 (WSL/Linux) or python.exe (Windows)
 * - agyBinary:    ~/.local/bin/agy (WSL/Linux) or %LOCALAPPDATA%\agy\bin\agy.exe
 * - keyFile:      ~/.config/paseo/agy-magpie.key
 * - settingsFile: ~/.gemini/antigravity-cli/magpie-settings.json
 * - profileDir:   ~/.local/share/paseo/antigravity-acp/profile (WSL/Linux); unset on Windows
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
  })
  .strict();

export type AgyMagpieSettings = z.output<typeof settingsSchema>;

export const agyMagpieSettings = defineSettings({
  id: "settings",
  scope: "host",
  version: 1,
  schema: settingsSchema,
});

/** Field list rendered by the settings screen, in display order. */
export const SETTINGS_FIELDS = [
  "gatewayUrl",
  "keyFile",
  "settingsFile",
  "agyBinary",
  "pythonBinary",
  "profileDir",
  "appDataDir",
  "upstreamTimeoutSeconds",
  "heartbeatSeconds",
] as const;
