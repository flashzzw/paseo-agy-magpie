import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";
import type { PluginPaths } from "./paths";

export interface MaterializedAdapter {
  /** Absolute path to the materialized launch.py. */
  launcher: string;
  /** Content hash of every bundled file, used for catalog cache keys. */
  digest: string;
}

function assertRelative(key: string): void {
  if (key.startsWith("/") || key.startsWith("\\") || /^[A-Za-z]:/.test(key)) {
    throw new Error(`adapter file path must be relative: ${key}`);
  }
  const normalized = normalize(key);
  if (normalized === ".." || normalized.startsWith(`..${sep}`) || normalized.includes(`${sep}..${sep}`)) {
    throw new Error(`adapter file path escapes the runtime directory: ${key}`);
  }
}

/**
 * Writes the bundled Python adapter into a content-addressed directory under
 * `paths.runtimeDir/<digest>`, so the plugin checkout is not needed at runtime and
 * a code change never reuses stale files. Files are written only when changed.
 */
export function materializeAdapter(paths: PluginPaths, files: Readonly<Record<string, string>>): MaterializedAdapter {
  const hash = createHash("sha256");
  for (const key of Object.keys(files).sort()) {
    assertRelative(key);
    hash.update(key);
    hash.update("\0");
    hash.update(files[key] ?? "");
    hash.update("\0");
  }
  const digest = hash.digest("hex");
  const directory = paths.runtimeEntryDir(digest);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  for (const [key, content] of Object.entries(files)) {
    const target = join(directory, key);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    try {
      if (readFileSync(target, "utf8") === content) continue;
    } catch {
      // Missing file: write it below.
    }
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
      renameSync(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  try {
    const historical = readdirSync(paths.runtimeDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name) && entry.name !== digest)
      .map((entry) => {
        const path = paths.runtimeEntryDir(entry.name);
        return { path, mtime: statSync(path).mtimeMs };
      })
      .sort((left, right) => right.mtime - left.mtime);
    for (const { path } of historical.slice(1)) {
      rmSync(path, { recursive: true, force: true });
    }
  } catch {
    // Runtime cleanup is opportunistic and may race another process.
  }

  return { launcher: paths.launcherFor(digest), digest };
}
