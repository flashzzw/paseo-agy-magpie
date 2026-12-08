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

  it("bundled adapter includes every pure Node 24 TypeScript module and excludes tests", async () => {
    const source: string = await generateAdapterSource();
    for (const key of [
      "acp.ts",
      "catalog.ts",
      "config.ts",
      "gemini.ts",
      "launch.ts",
      "mcp-root.ts",
      "proxy.ts",
      "search-policy.ts",
    ]) {
      expect(source).toContain(JSON.stringify(key));
    }
    expect(source).not.toContain("tests/");
    expect(source).not.toContain(".test.ts");
    expect(source).not.toContain(".py");
  });
});
