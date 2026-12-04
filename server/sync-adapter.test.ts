import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error ESM generator helper has no declaration file.
import { generateAdapterSource } from "./sync-adapter.mjs";

const here = dirname(fileURLToPath(import.meta.url));

describe("sync-adapter", () => {
  it("committed adapter-source.ts matches the generated bundle", async () => {
    const committed = await readFile(join(here, "adapter-source.ts"), "utf8");
    const generated = await generateAdapterSource();
    expect(committed).toBe(generated);
  });

  it("bundled adapter includes the launcher, package modules and hook script", async () => {
    const source: string = await generateAdapterSource();
    for (const key of [
      "launch.py",
      "search_policy.py",
      "agy_magpie/__init__.py",
      "agy_magpie/acp.py",
      "agy_magpie/catalog.py",
      "agy_magpie/gemini.py",
      "agy_magpie/proxy.py",
    ]) {
      expect(source).toContain(JSON.stringify(key));
    }
    expect(source).not.toContain("tests/");
  });
});
