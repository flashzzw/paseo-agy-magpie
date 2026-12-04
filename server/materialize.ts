import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";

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
 * `root/runtime/<digest>`, so the plugin checkout is not needed at runtime and
 * a code change never reuses stale files. Files are written only when changed.
 */
export function materializeAdapter(root: string, files: Readonly<Record<string, string>>): MaterializedAdapter {
  const hash = createHash("sha256");
  for (const key of Object.keys(files).sort()) {
    assertRelative(key);
    hash.update(key);
    hash.update("\0");
    hash.update(files[key] ?? "");
    hash.update("\0");
  }
  const digest = hash.digest("hex");
  const directory = join(root, "runtime", digest);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  for (const [key, content] of Object.entries(files)) {
    const target = join(directory, key);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    try {
      if (readFileSync(target, "utf8") === content) continue;
    } catch {
      // Missing file: write it below.
    }
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, content, { mode: 0o600 });
    renameSync(temporary, target);
  }

  return { launcher: join(directory, "launch.py"), digest };
}
