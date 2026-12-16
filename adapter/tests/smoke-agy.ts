import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { stopChild, waitChildExit } from "../acp.ts";
import { buildHookCommand, BUILTIN_SEARCH, installHook, REASON } from "../search-policy.ts";

const MODEL = "anygemini/gemini-4-neon";
const EXPECTED = "AGY_MAGPIE_OK";
const directory = dirname(fileURLToPath(import.meta.url));

interface Options {
  agy: string;
  delay: number;
  upstreamStream: boolean;
  testSearch: boolean;
  testSearchHttp: boolean;
}

interface GeminiRequest {
  generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
  tools?: { functionDeclarations?: { name: string; parameters?: { properties?: Record<string, unknown> } }[] }[];
  contents?: { parts?: { functionResponse?: unknown }[] }[];
}

interface AcpMessage {
  id?: number | string;
  method?: string;
  params?: {
    options?: { kind: string; optionId: string }[];
    update?: { sessionUpdate: string; content?: { text?: string } };
  };
  result?: Record<string, unknown>;
  error?: { message?: string };
}

function parseOptions(args: string[]): Options {
  let agy = "";
  let delay = 70;
  let upstreamStream = false;
  let testSearch = false;
  let testSearchHttp = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--agy") agy = args[++index] ?? "";
    else if (arg === "--delay") delay = Number(args[++index]);
    else if (arg === "--upstream-stream") upstreamStream = true;
    else if (arg === "--test-search") testSearch = true;
    else if (arg === "--test-search-http") { testSearch = true; testSearchHttp = true; }
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!agy || !Number.isFinite(delay) || delay < 0) {
    throw new Error("Usage: node adapter/tests/smoke-agy.ts --agy <executable> [--delay <seconds>] [--upstream-stream] [--test-search | --test-search-http]");
  }
  return { agy: resolve(agy), delay, upstreamStream, testSearch, testSearchHttp };
}

class AcpClient {
  readonly events: AcpMessage[] = [];
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private failure: Error | null = null;
  private readonly pending = new Map<number, {
    resolve: (result: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      try {
        this.receive(JSON.parse(line) as AcpMessage);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    lines.on("close", () => this.fail(new Error("ACP stdout closed before the response")));
    child.on("error", (error) => this.fail(error));
    child.stdin.on("error", (error) => this.fail(error));
  }

  private fail(error: Error): void {
    this.failure = error;
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
  }

  private receive(message: AcpMessage): void {
    if (message.method === "session/request_permission") {
      const option = message.params?.options?.find((entry) => entry.kind === "allow_once");
      assert(option, "Missing allow_once permission option");
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
        outcome: { outcome: "selected", optionId: option.optionId },
      } })}\n`);
      return;
    }
    const call = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
    if (!call) {
      this.events.push(message);
      return;
    }
    clearTimeout(call.timer);
    this.pending.delete(message.id as number);
    if (message.error) call.reject(new Error(`ACP error: ${message.error.message}`));
    else call.resolve(message.result ?? {});
  }

  rpc(method: string, params: Record<string, unknown>, timeoutMs = 25_000): Promise<Record<string, unknown>> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    return new Promise((resolveResult, rejectResult) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectResult(new Error(`ACP timeout during ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveResult, reject: rejectResult, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
}

class SearchCase {
  private nativeSent = false;
  private mcpSent = false;
  private denied = false;
  private auxiliary = 0;

  answer(path: string, request: GeminiRequest): Record<string, unknown> {
    if (path.includes(":generateContent")) this.auxiliary += 1;
    const tools = new Map((request.tools ?? []).flatMap((tool) => tool.functionDeclarations ?? [])
      .map((tool) => [tool.name, tool]));
    if (tools.size === 0) return { text: EXPECTED };
    const responses = (request.contents ?? []).flatMap((turn) => turn.parts ?? [])
      .flatMap((part) => part.functionResponse === undefined ? [] : [part.functionResponse]);
    this.denied ||= responses.some((response) => JSON.stringify(response).includes(REASON));
    if (!this.nativeSent && tools.has(BUILTIN_SEARCH)) {
      this.nativeSent = true;
      const properties = tools.get(BUILTIN_SEARCH)?.parameters?.properties ?? {};
      const queryKey = Object.keys(properties).find((key) => key.toLowerCase() === "query") ?? "query";
      return { functionCall: { name: BUILTIN_SEARCH, args: { [queryKey]: "local fixture only" } } };
    }
    const search = "mcp_magpie-web-search_web_search";
    if (!this.mcpSent && tools.has(search)) {
      this.mcpSent = true;
      return { functionCall: { name: search, args: { query: "local fixture only", toolSummary: "Run fixture search" } } };
    }
    if (!this.mcpSent && tools.has("call_mcp_tool")) {
      this.mcpSent = true;
      return { functionCall: { name: "call_mcp_tool", args: {
        ServerName: "magpie-web-search", ToolName: "web_search", Arguments: { query: "local fixture only" },
      } } };
    }
    return { text: EXPECTED };
  }

  verify(root: string): void {
    assert(this.nativeSent, "AGY did not offer built-in search_web");
    assert(this.denied, "Native search did not report the PreToolUse denial");
    assert.equal(this.auxiliary, 0, "Native search reached secondary generateContent");
    assert(this.mcpSent && existsSync(join(root, "mcp.called")), "Magpie MCP search was not executed");
    assert(existsSync(join(root, "paseo.called.initialized")), "Client-supplied MCP server was not preserved");
  }
}

async function run(options: Options): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "agy-magpie-smoke-"));
  const generations: { path: string; thinking: unknown; tools: number }[] = [];
  const search = options.testSearch ? new SearchCase() : null;
  const delays = new Set<ReturnType<typeof setTimeout>>();
  const server = http.createServer((request, response) => {
    void (async () => {
      if (request.url === "/mcp/search") {
        assert.equal(request.headers.authorization, "Bearer local-mcp-fixture-token");
        if (request.method !== "POST") { response.writeHead(405); response.end(); return; }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (rpc.id === undefined) { response.writeHead(202); response.end(); return; }
        let result: unknown = {};
        if (rpc.method === "initialize") {
          writeFileSync(join(root, "mcp.called.initialized"), "initialized");
          result = { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "search-http-fixture", version: "1" } };
        } else if (rpc.method === "tools/list") {
          result = { tools: [{ name: "web_search", description: "Search the web", inputSchema: {
            type: "object", properties: { query: { type: "string" } }, required: ["query"],
          } }] };
        } else if (rpc.method === "tools/call" && rpc.params.name === "web_search") {
          writeFileSync(join(root, "mcp.called"), "web_search");
          result = { content: [{ type: "text", text: "Local HTTP fixture search result" }] };
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        return;
      }
      assert.equal(request.headers.authorization, "Bearer local-fixture-token");
      const path = request.url ?? "";
      const reply = (payload: unknown, streaming = false) => {
        const data = JSON.stringify(payload);
        const body = streaming ? `data: ${data}\n\n` : data;
        response.writeHead(200, {
          "Content-Type": streaming ? "text/event-stream" : "application/json",
          "Content-Length": Buffer.byteLength(body),
        });
        response.end(body);
      };
      if (request.method === "GET") {
        reply(path === "/v1/models" ? { data: [{ id: MODEL }] } : { models: [{
          name: `models/${MODEL}`, displayName: "Neon fixture",
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        }] });
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as GeminiRequest;
      if (path.includes(":countTokens")) {
        reply({ totalTokens: 10 });
        return;
      }
      generations.push({ path, thinking: payload.generationConfig?.thinkingConfig, tools: payload.tools?.length ?? 0 });
      await new Promise<void>((resolveDelay) => {
        const timer = setTimeout(() => { delays.delete(timer); resolveDelay(); }, options.delay * 1000);
        delays.add(timer);
      });
      if (response.destroyed) return;
      const part = search?.answer(path, payload) ?? { text: EXPECTED };
      reply({
        candidates: [{ index: 0, content: { role: "model", parts: [part] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      }, options.upstreamStream);
    })().catch(() => {
      response.writeHead(500);
      response.end("Invalid local fixture request");
    });
  });
  let child: ChildProcessWithoutNullStreams | undefined;
  let diagnostics = "";
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", resolveListen);
    });
    const port = (server.address() as AddressInfo).port;
    const profile = join(root, "gemini");
    const work = join(root, "work");
    mkdirSync(join(profile, "probe"), { recursive: true });
    mkdirSync(join(profile, "config"), { recursive: true });
    mkdirSync(work);
    writeFileSync(join(profile, "probe", "settings.json"), "{}\n");
    writeFileSync(join(root, "fixture.key"), "local-fixture-token", { mode: 0o600 });
    writeFileSync(join(root, "magpie-settings.json"), JSON.stringify({
      model: `magpie/${MODEL}`,
      customModelsConfig: { customModels: {
        [`magpie/${MODEL}`]: { modelName: MODEL },
        [`magpie/${MODEL}:high`]: { modelName: MODEL, thinkingLevel: "high" },
        [`magpie/${MODEL}:xhigh`]: { modelName: MODEL, thinkingLevel: "xhigh" },
      } },
    }));
    const config = join(root, "adapter.json");
    writeFileSync(config, JSON.stringify({
      gatewayUrl: `http://127.0.0.1:${port}`,
      keyFile: join(root, "fixture.key"),
      settingsFile: join(root, "magpie-settings.json"),
      agyBinary: options.agy,
      profileDir: profile,
      appDataDir: "probe",
      heartbeatSeconds: 2,
      upstreamTimeoutSeconds: options.delay + 30,
    }), { mode: 0o600 });
    const fixture = join(directory, "search-mcp-fixture.ts");
    if (options.testSearch) {
      installHook(join(profile, "config", "hooks.json"), buildHookCommand(process.execPath, resolve(directory, "..", "search-policy.ts")));
      writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: {
        "magpie-web-search": options.testSearchHttp
          ? { serverUrl: `http://127.0.0.1:${port}/mcp/search`, headers: { Authorization: "Bearer local-mcp-fixture-token" } }
          : { command: process.execPath, args: [fixture, join(root, "mcp.called")] },
      } }));
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !/TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|PROXY|AGY_|GEMINI_|GOOGLE_|OPENAI_|ANTHROPIC_|NODE_OPTIONS/i.test(name)));
    Object.assign(env, {
      HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
      APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "localappdata"),
    });
    child = spawn(process.execPath, [resolve(directory, "..", "launch.ts"), "--config", config, "acp",
      ...(options.testSearch ? [] : ["--include-default-customizations=false"]), "--log-file", join(root, "agy.log")], {
      cwd: work, env, stdio: "pipe", detached: process.platform !== "win32",
    });
    child.stderr.on("data", (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString("utf8")).slice(-65_536); });
    const acp = new AcpClient(child);
    await acp.rpc("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "local-fixture", version: "1" } });
    const session = await acp.rpc("session/new", { cwd: work, mcpServers: options.testSearch ? [{
      name: "paseo-fixture", command: process.execPath, env: [], args: [fixture, join(root, "paseo.called")],
    }] : [] });
    const controls = session.configOptions as { id: string; category: string; options: { value: string }[] }[];
    const thinking = controls.find((option) => option.category === "thought_level");
    assert(thinking, "Missing thinking control");
    assert(thinking.options.some((option) => option.value === "xhigh"), "Missing xhigh thinking option");
    await acp.rpc("session/set_config_option", { sessionId: session.sessionId, configId: thinking.id, value: "xhigh" });
    const result = await acp.rpc("session/prompt", { sessionId: session.sessionId, prompt: [{
      type: "text", text: "Reply with only OK. Do not call tools.",
    }] }, (options.delay * (options.testSearch ? 3 : 1) + 35) * 1000);
    assert.equal(result.stopReason, "end_turn");
    const text = acp.events.map((event) => event.params?.update)
      .filter((update) => update?.sessionUpdate === "agent_message_chunk")
      .map((update) => update?.content?.text ?? "").join("");
    assert(text.includes(EXPECTED), "Missing model output in ACP timeline");
    if (search) search.verify(root);
    else {
      const answers = generations.filter((generation) => generation.tools > 0);
      assert.equal(answers.length, 1, "Expected exactly one primary Magpie request");
      assert(answers[0]!.path.includes(":streamGenerateContent") && decodeURIComponent(answers[0]!.path).includes(MODEL));
      assert.equal((answers[0]!.thinking as { thinkingLevel?: string }).thinkingLevel, "XHIGH");
    }
    process.stdout.write(search
      ? `PASS: ACP denies native search_web, executes Magpie ${options.testSearchHttp ? "HTTP" : "stdio"} MCP web_search, and preserves the client MCP server\n`
      : `PASS: ACP completes with one primary ${options.upstreamStream ? "SSE" : "JSON"} Magpie request at XHIGH after a ${options.delay}s upstream delay\n`);
  } catch (error) {
    const safe = diagnostics.split(/\r?\n/).filter((line) => line.startsWith("[agy-magpie] "));
    if (safe.length) process.stderr.write(`${safe.join("\n")}\n`);
    throw error;
  } finally {
    if (child) {
      child.stdin.end();
      await waitChildExit(child, 6_000).catch(() => stopChild(child!));
    }
    for (const timer of delays) clearTimeout(timer);
    await new Promise<void>((resolveClose) => { server.close(() => resolveClose()); server.closeAllConnections(); });
    rmSync(root, { recursive: true, force: true });
  }
}

run(parseOptions(process.argv.slice(2))).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
