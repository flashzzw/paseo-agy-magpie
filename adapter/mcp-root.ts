import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function defaultMcpRoot(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  if (platform === "win32") {
    const userProfile = env.USERPROFILE;
    const localAppData = env.LOCALAPPDATA;
    const gemini = userProfile ? join(userProfile, ".gemini") : null;
    const agy = localAppData ? join(localAppData, "agy") : null;
    if (gemini && isFile(join(gemini, "config", "mcp_config.json"))) return gemini;
    if (agy && isFile(join(agy, "config", "mcp_config.json"))) return agy;
    if (gemini && isDirectory(gemini)) return gemini;
    if (agy && isDirectory(agy)) return agy;
    if (gemini) return gemini;
  }
  return join(home, ".gemini");
}
