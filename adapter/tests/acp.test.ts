import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadSearchMcp, MAGPIE_SEARCH, Relay, SessionOptions, THINKING_ID } from "../acp.ts";
import { createCatalog } from "../catalog.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agy-magpie-acp-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const catalog = createCatalog(
  [
    { id: "vendor-a/shared", name: "Shared", levels: ["low", "high", "xhigh"] },
    { id: "vendor-b/shared", name: "Shared", levels: ["low"] },
    { id: "vendor-a/solo", name: "Solo", levels: [] },
  ],
  "vendor-a/shared",
  "high",
);

describe("adapter/acp", () => {
  it("loads magpie-web-search stdio MCP config and skips missing/disabled entries", () => {
    const mcpPath = join(dir, "mcp_config.json");
    expect(loadSearchMcp(mcpPath)).toBeNull();

    writeFileSync(
      mcpPath,
      `﻿${JSON.stringify({
        mcpServers: {
          [MAGPIE_SEARCH]: {
            command: "/usr/bin/magpie-search",
            args: ["--stdio"],
            env: { LOG_LEVEL: "info" },
          },
        },
      })}`,
    );
    expect(loadSearchMcp(mcpPath)).toEqual({
      name: MAGPIE_SEARCH,
      command: "/usr/bin/magpie-search",
      args: ["--stdio"],
      env: [{ name: "LOG_LEVEL", value: "info" }],
    });

    writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { [MAGPIE_SEARCH]: { disabled: true, command: "x" } } }),
    );
    expect(loadSearchMcp(mcpPath)).toBeNull();
  });

  it("disambiguates duplicate model names, replaces thought_level, and locks turnLevel on prompt", () => {
    const options = new SessionOptions(catalog);
    const exposed = options.expose([
      {
        id: "model",
        category: "model",
        currentValue: "vendor-a/shared",
        options: [
          { value: "vendor-a/shared", name: "raw-a" },
          { value: "vendor-b/shared", name: "raw-b" },
          { value: "vendor-a/solo", name: "raw-solo" },
        ],
      },
      { id: "native_thought", category: "thought_level", currentValue: "medium", options: [] },
    ]);

    expect(exposed).toHaveLength(2);
    expect(exposed[0]!.options).toEqual([
      { value: "vendor-a/shared", name: "Shared (vendor-a)" },
      { value: "vendor-b/shared", name: "Shared (vendor-b)" },
      { value: "vendor-a/solo", name: "Solo" },
    ]);
    expect(exposed[1]).toEqual({
      id: THINKING_ID,
      category: "thought_level",
      type: "select",
      name: "Thinking level",
      currentValue: "high",
      options: [
        { value: "default", name: "Auto" },
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra High" },
      ],
    });

    // Changing selected mid-turn does not mutate active turnLevel until beginTurn().
    options.beginTurn();
    expect(options.levelFor("vendor-a/shared")).toBe("high");
    options.selected = "low";
    expect(options.levelFor("vendor-a/shared")).toBe("high");
    options.beginTurn();
    expect(options.levelFor("vendor-a/shared")).toBe("low");
    // Unsupported level for another model falls back to default.
    options.selected = "xhigh";
    options.beginTurn();
    expect(options.levelFor("vendor-b/shared")).toBe("default");
    expect(options.levelFor("unknown/model")).toBeNull();
  });

  it.each(["url", "serverUrl"])("loads HTTP search MCP using %s and preserves authentication headers", (urlKey) => {
    const mcpPath = join(dir, "mcp_config.json");
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { [MAGPIE_SEARCH]: {
      [urlKey]: "http://127.0.0.1:8790/mcp/magpie/web-search",
      headers: { Authorization: "Bearer fixture-token", "X-Client": "paseo" },
    } } }));
    expect(loadSearchMcp(mcpPath)).toEqual({
      type: "http", name: MAGPIE_SEARCH, url: "http://127.0.0.1:8790/mcp/magpie/web-search",
      headers: [{ name: "Authorization", value: "Bearer fixture-token" }, { name: "X-Client", value: "paseo" }],
    });
  });

  it("accepts HTTPS without headers and skips disabled HTTP servers", () => {
    const mcpPath = join(dir, "mcp_config.json");
    const server = { url: "https://example.com/mcp" };
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { [MAGPIE_SEARCH]: server } }));
    expect(loadSearchMcp(mcpPath)).toEqual({ type: "http", name: MAGPIE_SEARCH, ...server, headers: [] });
    for (const disabled of [{ enabled: false }, { disabled: true }]) {
      writeFileSync(mcpPath, JSON.stringify({ mcpServers: { [MAGPIE_SEARCH]: { ...server, ...disabled } } }));
      expect(loadSearchMcp(mcpPath)).toBeNull();
    }
  });

  it.each([
    { url: "file:///private/fixture-token" },
    { serverUrl: "not-a-url" },
    { url: 42 },
    { url: "https://example.com/mcp", headers: { Authorization: 42 } },
    { url: "https://example.com/mcp", headers: ["fixture-token"] },
  ])("rejects invalid HTTP configuration without exposing values: %j", (server) => {
    const mcpPath = join(dir, "mcp_config.json");
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { [MAGPIE_SEARCH]: server } }));
    expect(() => loadSearchMcp(mcpPath)).toThrow("magpie-web-search HTTP MCP requires an HTTP(S) URL and string headers");
  });

  it.each(["session/new", "session/load", "session/resume"])("injects HTTP search in %s after capability negotiation", async (method) => {
    const mcpPath = join(dir, "mcp_config.json");
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { [MAGPIE_SEARCH]: {
      serverUrl: "http://127.0.0.1:8790/mcp/magpie/web-search", headers: { Authorization: "Bearer fixture-token" },
    } } }));
    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const source = new PassThrough();
    const sent: string[] = [];
    childStdin.on("data", (chunk) => sent.push(chunk.toString("utf8")));
    childStdin.on("finish", () => childStdout.end());
    const relay = new Relay({ stdin: childStdin, stdout: childStdout, waitExit: async () => 0 }, new SessionOptions(catalog), {
      source, searchMcp: loadSearchMcp(mcpPath), target: { write: () => source.end(JSON.stringify({
        jsonrpc: "2.0", id: 2, method, params: { cwd: dir, sessionId: "existing", mcpServers: [{ name: "paseo" }] },
      }) + "\n") },
    });
    childStdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentCapabilities: { mcpCapabilities: { http: true } } } }) + "\n");
    expect(await relay.run()).toBe(0);
    expect(JSON.parse(sent.join("").trim()).params.mcpServers).toEqual([
      { name: "paseo" },
      { type: "http", name: MAGPIE_SEARCH, url: "http://127.0.0.1:8790/mcp/magpie/web-search", headers: [{ name: "Authorization", value: "Bearer fixture-token" }] },
    ]);
  });

  it("keeps the client's same-name HTTP MCP and reports missing HTTP capability before injection", async () => {
    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const sent: string[] = [];
    const replies: Record<string, any>[] = [];
    const http = { type: "http" as const, name: MAGPIE_SEARCH, url: "https://example.com/mcp", headers: [] };
    childStdin.on("data", (chunk) => sent.push(chunk.toString("utf8")));
    childStdin.on("finish", () => childStdout.end());
    const relay = new Relay({ stdin: childStdin, stdout: childStdout, waitExit: async () => 0 }, new SessionOptions(catalog), {
      source: [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { mcpServers: [http] } }) + "\n",
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { mcpServers: [] } }) + "\n",
      ],
      searchMcp: http, target: { write: (line) => replies.push(JSON.parse(line)) },
    });
    expect(await relay.run()).toBe(0);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!).params.mcpServers).toEqual([http]);
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "agy does not advertise HTTP MCP support for magpie-web-search" } }]);
  });

  it("relays ACP messages, merges magpie-web-search, intercepts thinking updates, and filters garbage stdout", async () => {
    const options = new SessionOptions(catalog);
    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const forwardedToChild: string[] = [];
    childStdin.on("data", (chunk) => forwardedToChild.push(chunk.toString("utf8")));

    const emittedToClient: string[] = [];
    const warnings: string[] = [];
    const searchMcp = { name: MAGPIE_SEARCH, command: "search-bin", args: [], env: [] };

    const clientLines = [
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { mcpServers: [{ name: "other" }] } })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/set_config_option", params: { configId: THINKING_ID, value: "xhigh" } })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { configId: THINKING_ID, value: "invalid" } })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: {} })}\n`,
      "not-valid-json\n",
    ];

    const relay = new Relay(
      { stdin: childStdin, stdout: childStdout, waitExit: async () => 0 },
      options,
      {
        source: clientLines,
        target: { write: (chunk) => emittedToClient.push(chunk) },
        searchMcp,
        warn: (msg) => warnings.push(msg),
      },
    );

    childStdout.write("non-json startup banner\n");
    childStdout.write("12345\n");
    childStdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          configOptions: [
            { id: "mode", category: "mode", currentValue: "code" },
            { id: "model", category: "model", currentValue: "vendor-a/shared", options: [] },
          ],
        },
      })}\n`,
    );
    childStdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "current_mode_update", currentModeId: "plan" } },
      })}\n`,
    );
    childStdin.on("finish", () => childStdout.end());

    const code = await relay.run();
    expect(code).toBe(0);

    const childPayload = forwardedToChild.join("");
    const forwardedNew = JSON.parse(childPayload.split("\n")[0]!);
    expect(forwardedNew.params.mcpServers).toEqual([{ name: "other" }, searchMcp]);
    // Set thinking requests must NOT be forwarded to child.
    expect(childPayload).not.toContain("session/set_config_option");
    expect(childPayload).toContain("not-valid-json");

    const clientResponses = emittedToClient.map((line) => JSON.parse(line));
    const okThinking = clientResponses.find((msg) => msg.id === 2);
    expect(okThinking.result.configOptions.at(-1)).toMatchObject({ id: THINKING_ID, currentValue: "xhigh" });
    const badThinking = clientResponses.find((msg) => msg.id === 3);
    expect(badThinking.error.code).toBe(-32602);
    expect(options.levelFor("vendor-a/shared")).toBe("xhigh");

    expect(warnings).toContain("Ignoring non-JSON line from agy ACP stdout");
    expect(warnings).toContain("Ignoring non-object message from agy ACP stdout");
    expect(warnings).toContain("ACP input contains invalid JSON");
  });
});
