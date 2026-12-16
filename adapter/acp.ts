/**
 * Expose Magpie thinking choices while retaining `agy`'s ACP session behavior.
 * Pure Node 24 TypeScript with zero third-party dependencies.
 */
import { spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Catalog, CatalogModel } from "./catalog.ts";
import { stripBom } from "./config.ts";
import { DEFAULT } from "./gemini.ts";

export const THINKING_ID = "magpie_thinking_level";
export const MAGPIE_SEARCH = "magpie-web-search";
export const SESSION_OPEN_METHODS: ReadonlySet<string> = new Set([
  "session/new",
  "session/load",
  "session/resume",
]);
const LABELS: Readonly<Record<string, string>> = {
  [DEFAULT]: "Auto",
  xhigh: "Extra High",
};

export interface AcpMcpEnvVar {
  name: string;
  value: string;
}

export interface AcpStdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: AcpMcpEnvVar[];
}

export interface AcpHttpMcpServer {
  type: "http";
  name: string;
  url: string;
  headers: { name: string; value: string }[];
}

export type AcpMcpServer = AcpStdioMcpServer | AcpHttpMcpServer;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function titleCase(value: string): string {
  return value.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/**
 * Loads the `magpie-web-search` stdio or HTTP MCP entry from AGY's `mcp_config.json`
 * so it can be merged when an ACP client supplies its own MCP server list.
 */
export function loadSearchMcp(mcpConfigPath: string): AcpMcpServer | null {
  let raw: string;
  try {
    raw = stripBom(readFileSync(mcpConfigPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  const config: unknown = JSON.parse(raw);
  const servers = isPlainObject(config) ? (config.mcpServers === undefined ? {} : config.mcpServers) : null;
  if (!isPlainObject(servers)) {
    throw new Error("AGY mcp_config.json must contain a server map");
  }
  const server = servers[MAGPIE_SEARCH];
  if (server === undefined || server === null) {
    return null;
  }
  if (!isPlainObject(server)) {
    throw new Error("magpie-web-search must be configured as a stdio or HTTP MCP server");
  }
  if (server.disabled || server.enabled === false) {
    return null;
  }
  if (server.url !== undefined || server.serverUrl !== undefined || server.type === "http") {
    const url = server.url ?? server.serverUrl;
    const headers = server.headers === undefined ? {} : server.headers;
    let validUrl = false;
    if (typeof url === "string") {
      try {
        const parsed = new URL(url);
        validUrl = parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        // Report only the invalid field shape; URLs and headers may contain credentials.
      }
    }
    if (
      typeof url !== "string" || !validUrl || !isPlainObject(headers) ||
      !Object.values(headers).every((value): value is string => typeof value === "string")
    ) {
      throw new Error("magpie-web-search HTTP MCP requires an HTTP(S) URL and string headers");
    }
    return {
      type: "http",
      name: MAGPIE_SEARCH,
      url,
      headers: Object.entries(headers).map(([name, value]) => ({ name, value: value as string })),
    };
  }
  const command = server.command;
  const args = server.args === undefined ? [] : server.args;
  const env = server.env === undefined ? {} : server.env;
  if (
    typeof command !== "string" ||
    !command.trim() ||
    !Array.isArray(args) ||
    !args.every((arg): arg is string => typeof arg === "string") ||
    !isPlainObject(env) ||
    !Object.values(env).every((val): val is string => typeof val === "string")
  ) {
    throw new Error("magpie-web-search must be configured as a stdio MCP server");
  }

  return {
    name: MAGPIE_SEARCH,
    command,
    args: [...args],
    env: Object.entries(env).map(([name, value]) => ({ name, value: value as string })),
  };
}

export class SessionOptions {
  private readonly models: Map<string, CatalogModel>;
  private readonly modelNames: Map<string, string>;
  private model: string;
  selected: string;
  private turnLevel: string;

  constructor(catalog: Catalog) {
    this.models = new Map(catalog.models.map((model) => [model.id, model]));
    const nameCounts = new Map<string, number>();
    for (const model of catalog.models) {
      nameCounts.set(model.name, (nameCounts.get(model.name) ?? 0) + 1);
    }
    this.modelNames = new Map();
    for (const model of catalog.models) {
      const count = nameCounts.get(model.name) ?? 0;
      if (count > 1) {
        const lastSlash = model.id.lastIndexOf("/");
        const prefix = lastSlash > 0 ? model.id.slice(0, lastSlash) : model.id;
        this.modelNames.set(model.id, `${model.name} (${prefix})`);
      } else {
        this.modelNames.set(model.id, model.name);
      }
    }
    this.model = catalog.defaultModel;
    this.selected = catalog.defaultLevel === "auto" ? DEFAULT : catalog.defaultLevel;
    this.turnLevel = this.selected;
  }

  choices(): string[] {
    const model = this.models.get(this.model);
    return model ? [DEFAULT, ...model.levels] : [DEFAULT];
  }

  labelModels(options: unknown): unknown[] {
    if (!Array.isArray(options)) return [];
    return options.map((item) => {
      if (!isPlainObject(item)) return item;
      if (Array.isArray(item.options)) {
        return { ...item, options: this.labelModels(item.options) };
      }
      const value = typeof item.value === "string" ? item.value : undefined;
      const name = value ? this.modelNames.get(value) : undefined;
      return name ? { ...item, name } : item;
    });
  }

  expose(native: readonly Record<string, unknown>[]): Record<string, unknown>[] {
    const controls: Record<string, unknown>[] = [];
    for (const option of native) {
      if (option.category === "thought_level") continue;
      if (option.category === "model") {
        if (typeof option.currentValue === "string") {
          this.model = option.currentValue;
        }
        controls.push({ ...option, options: this.labelModels(option.options) });
      } else {
        controls.push(option);
      }
    }
    const choices = this.choices();
    if (!choices.includes(this.selected)) {
      this.selected = DEFAULT;
    }
    controls.push({
      id: THINKING_ID,
      category: "thought_level",
      type: "select",
      name: "Thinking level",
      currentValue: this.selected,
      options: choices.map((value) => ({ value, name: LABELS[value] ?? titleCase(value) })),
    });
    return controls;
  }

  levelFor(modelId: string): string | null {
    const model = this.models.get(modelId);
    if (!model) return null;
    return model.levels.includes(this.turnLevel) ? this.turnLevel : DEFAULT;
  }

  beginTurn(): void {
    this.turnLevel = this.selected;
  }
}

export interface RelayChild {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  waitExit?: () => Promise<number>;
}

export interface RelayOptions {
  source?: AsyncIterable<string> | Iterable<string> | Readable;
  target?: { write(chunk: string): unknown };
  searchMcp?: AcpMcpServer | null;
  warn?: (message: string) => void;
}

async function* iterateLines(input: AsyncIterable<string> | Iterable<string> | Readable): AsyncGenerator<string> {
  if (typeof (input as Readable).on === "function" && typeof (input as Readable).read === "function") {
    const stream = input as Readable;
    let pending = Buffer.alloc(0);
    for await (const chunk of stream) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
      const combined = pending.length > 0 ? Buffer.concat([pending, buf]) : buf;
      let offset = 0;
      while (offset < combined.length) {
        const nl = combined.indexOf(0x0a, offset);
        if (nl === -1) break;
        yield combined.subarray(offset, nl + 1).toString("utf8");
        offset = nl + 1;
      }
      pending = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
    }
    if (pending.length > 0) {
      yield `${pending.toString("utf8")}\n`;
    }
    return;
  }

  if (Symbol.asyncIterator in input) {
    for await (const line of input as AsyncIterable<string>) {
      yield line;
    }
    return;
  }

  for (const line of input as Iterable<string>) {
    yield line;
  }
}

function isBrokenPipe(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ERR_STREAM_WRITE_AFTER_END";
}

function writeLine(stream: Writable, line: string): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const onError = (err: Error) => {
      cleanup();
      rejectPromise(err);
    };
    const cleanup = () => {
      stream.removeListener("error", onError);
    };
    stream.once("error", onError);
    try {
      stream.write(line, "utf8", (err) => {
        cleanup();
        if (err) rejectPromise(err);
        else resolvePromise();
      });
    } catch (err) {
      cleanup();
      rejectPromise(err);
    }
  });
}

export class Relay {
  private readonly child: RelayChild | null;
  private readonly options: SessionOptions;
  private readonly source: AsyncIterable<string> | Iterable<string> | Readable;
  private readonly target: { write(chunk: string): unknown };
  private readonly searchMcp: AcpMcpServer | null;
  private readonly warn: (message: string) => void;
  private native: Record<string, unknown>[] = [];
  private supportsHttpMcp = false;

  constructor(child: RelayChild | null, options: SessionOptions, relayOptions: RelayOptions = {}) {
    this.child = child;
    this.options = options;
    this.source = relayOptions.source ?? process.stdin;
    this.target = relayOptions.target ?? process.stdout;
    this.searchMcp = relayOptions.searchMcp ?? null;
    this.warn = relayOptions.warn ?? ((message) => process.stderr.write(`[agy-magpie] ${message}\n`));
  }

  emit(message: Record<string, unknown>): void {
    this.target.write(`${JSON.stringify(message)}\n`);
  }

  decorate(message: Record<string, unknown>): void {
    const result = message.result;
    if (isPlainObject(result) && isPlainObject(result.agentCapabilities)) {
      const capabilities = result.agentCapabilities.mcpCapabilities;
      this.supportsHttpMcp = isPlainObject(capabilities) && capabilities.http === true;
    }
    const params = message.params;
    const update = isPlainObject(params) ? params.update : undefined;
    const container = isPlainObject(update) ? update : isPlainObject(result) ? result : null;
    if (!container) return;

    const controls = container.configOptions;
    if (Array.isArray(controls)) {
      const validControls = controls.filter(isPlainObject);
      this.native = validControls;
      container.configOptions = this.options.expose(this.native);
    } else if (container.sessionUpdate === "current_mode_update") {
      this.native = this.native.map((option) =>
        option.category === "mode" ? { ...option, currentValue: container.currentModeId } : option,
      );
    }
  }

  setThinking(request: Record<string, unknown>, rawValue: unknown): void {
    const value = rawValue === "auto" ? DEFAULT : rawValue;
    let payload: Record<string, unknown>;
    if (typeof value !== "string" || !this.options.choices().includes(value)) {
      payload = { error: { code: -32602, message: "Unsupported Magpie thinking level" } };
    } else {
      this.options.selected = value;
      payload = { result: { configOptions: this.options.expose(this.native) } };
    }
    this.emit({ jsonrpc: "2.0", id: request.id, ...payload });
  }

  async forwardInput(): Promise<void> {
    const childStdin = this.child?.stdin;
    if (!childStdin) return;
    childStdin.on("error", () => {});

    try {
      for await (const rawLine of iterateLines(this.source)) {
        let line = rawLine;
        let request: unknown = null;
        try {
          request = JSON.parse(rawLine);
        } catch {
          this.warn("ACP input contains invalid JSON");
          request = null;
        }
        if (isPlainObject(request)) {
          const method = request.method;
          const params = isPlainObject(request.params) ? request.params : {};
          if (method === "session/set_config_option" && params.configId === THINKING_ID) {
            this.setThinking(request, params.value);
            continue;
          }
          if (method === "session/prompt") {
            this.options.beginTurn();
          }
          if (typeof method === "string" && SESSION_OPEN_METHODS.has(method) && this.searchMcp) {
            const servers = params.mcpServers ?? [];
            if (
              Array.isArray(servers) &&
              !servers.some((server) => isPlainObject(server) && server.name === MAGPIE_SEARCH)
            ) {
              if ("type" in this.searchMcp && this.searchMcp.type === "http" && !this.supportsHttpMcp) {
                this.emit({ jsonrpc: "2.0", id: request.id, error: {
                  code: -32602,
                  message: "agy does not advertise HTTP MCP support for magpie-web-search",
                } });
                continue;
              }
              request.params = { ...params, mcpServers: [...servers, this.searchMcp] };
              line = `${JSON.stringify(request)}\n`;
            }
          }
        }
        await writeLine(childStdin, line);
      }
    } catch (error) {
      if (!isBrokenPipe(error)) {
        const name = error instanceof Error ? error.name : typeof error;
        this.warn(`Failed to forward ACP input (${name})`);
      }
    } finally {
      try {
        childStdin.end();
      } catch (error) {
        if (!isBrokenPipe(error)) {
          const name = error instanceof Error ? error.name : typeof error;
          this.warn(`Failed to close ACP input (${name})`);
        }
      }
    }
  }

  async run(): Promise<number> {
    if (!this.child || !this.child.stdout) {
      return 1;
    }

    const inputTask = this.forwardInput();
    inputTask.catch(() => {});

    try {
      for await (const rawLine of iterateLines(this.child.stdout)) {
        if (!rawLine.trim()) continue;
        let message: unknown;
        try {
          message = JSON.parse(rawLine);
        } catch {
          this.warn("Ignoring non-JSON line from agy ACP stdout");
          continue;
        }
        if (!isPlainObject(message)) {
          this.warn("Ignoring non-object message from agy ACP stdout");
          continue;
        }
        this.decorate(message);
        this.emit(message);
      }
    } finally {
      // Release stdin so an open parent pipe cannot keep the adapter alive after agy exits.
      if (typeof (this.source as Readable).pause === "function") {
        (this.source as Readable).pause();
      }
      const unrefable = this.source as unknown as { unref?: () => void };
      if (typeof unrefable.unref === "function") {
        unrefable.unref();
      }
    }

    if (this.child.waitExit) {
      return await this.child.waitExit();
    }
    return 0;
  }
}

export async function waitChildExit(child: ChildProcess, timeoutMs: number = 3_000): Promise<number> {
  if (child.exitCode !== null) return child.exitCode;
  if (child.signalCode !== null) return 1;
  return await new Promise<number>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      cleanup();
      rejectPromise(new Error("agy did not exit after closing its ACP stream"));
    }, timeoutMs);
    timer.unref?.();
    const onExit = (code: number | null) => {
      cleanup();
      resolvePromise(code ?? 1);
    };
    const onError = (err: Error) => {
      cleanup();
      rejectPromise(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
    };
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

export async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return;
  }

  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const taskkill = join(systemRoot, "System32", "taskkill.exe");
    try {
      spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
        timeout: 5_000,
        stdio: "ignore",
      });
    } catch {
      // Fallback below.
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        // Ignore already-exited process.
      }
    }
    await waitChildExit(child, 3_000).catch(() => {});
    return;
  }

  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
  }

  try {
    await waitChildExit(child, 2_000);
    return;
  } catch {
    // Escalate to SIGKILL on process group.
  }

  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      return;
    }
  }
  await waitChildExit(child, 3_000).catch(() => {});
}
