import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { generateAdapterSource } from "./sync-adapter.mjs";

const here = dirname(fileURLToPath(import.meta.url));

test("committed adapter-source.ts matches the generated bundle", async () => {
  const committed = await readFile(join(here, "adapter-source.ts"), "utf8");
  assert.equal(committed, await generateAdapterSource());
});

test("bundled adapter includes the launcher, package modules and hook script", async () => {
  const source = await generateAdapterSource();
  for (const key of [
    "launch.py",
    "search_policy.py",
    "agy_magpie/__init__.py",
    "agy_magpie/acp.py",
    "agy_magpie/catalog.py",
    "agy_magpie/gemini.py",
    "agy_magpie/proxy.py",
  ]) {
    assert.ok(source.includes(JSON.stringify(key)), `missing adapter file ${key}`);
  }
  assert.ok(!source.includes("tests/"), "tests must not be bundled into the runtime adapter");
});
