/**
 * Install or run the AGY PreToolUse hook that routes built-in `search_web`
 * to the `magpie-web-search` MCP server.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { stripBom } from "./config.ts";

export const HOOK_NAME = "paseo-agy-magpie-search";
export const BUILTIN_SEARCH = "search_web";
export const REASON = "Use web_search from the magpie-web-search MCP server for web search.";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Evaluates one PreToolUse JSON payload and returns the deny response line, or `""` to allow.
 */
export function evaluateHookPayload(rawInput: string): string {
  let request: unknown;
  try {
    request = JSON.parse(rawInput);
  } catch {
    return "";
  }
  if (!isPlainObject(request)) return "";
  const toolCall = request.toolCall;
  if (isPlainObject(toolCall) && toolCall.name === BUILTIN_SEARCH) {
    return `${JSON.stringify({ decision: "deny", reason: REASON })}\n`;
  }
  return "";
}

function quotePosixArg(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replaceAll("'", "'\"'\"'")}'`;
}

function quoteWindowsArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) {
    return arg;
  }
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg[i]!;
    if (ch === "\\") {
      backslashes += 1;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      out += "\\".repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  out += "\\".repeat(backslashes * 2) + '"';
  return out;
}

export function buildHookCommand(
  nodeBinary: string = process.execPath,
  scriptPath: string = process.argv[1] || fileURLToPath(import.meta.url),
  platform: NodeJS.Platform = process.platform,
): string {
  const pathApi = platform === "win32" ? win32 : posix;
  const args = [pathApi.resolve(nodeBinary), pathApi.resolve(scriptPath)];
  if (platform === "win32") {
    const command = args.map(quoteWindowsArg).join(" ");
    // Windows cmd.exe strips outer quotes when the command starts with a quoted executable.
    return command.startsWith('"') ? `"${command}"` : command;
  }
  return args.map(quotePosixArg).join(" ");
}

/**
 * Atomically merges only the Magpie search policy entry into AGY's `hooks.json`.
 * Returns `true` when written, `false` when already up to date.
 */
export function installHook(hooksPath: string, command: string): boolean {
  if (typeof command !== "string" || !command.trim()) {
    throw new TypeError("hook command must be a non-empty string");
  }
  const resolvedPath = resolve(hooksPath);
  let hooks: Record<string, unknown>;
  try {
    const raw = stripBom(readFileSync(resolvedPath, "utf8"));
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error("hooks.json must contain an object");
    }
    hooks = parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      hooks = {};
    } else {
      throw error;
    }
  }

  const spec = {
    PreToolUse: [
      {
        matcher: `^${BUILTIN_SEARCH}$`,
        hooks: [{ type: "command", command, timeout: 5 }],
      },
    ],
  };

  if (isDeepStrictEqual(hooks[HOOK_NAME], spec)) {
    return false;
  }

  const nextHooks = { ...hooks, [HOOK_NAME]: spec };
  const serialized = `${JSON.stringify(nextHooks, null, 2)}\n`;
  mkdirSync(dirname(resolvedPath), { recursive: true });
  const temporary = `${resolvedPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, serialized, { encoding: "utf8", flag: "wx" });
    renameSync(temporary, resolvedPath);
  } finally {
    rmSync(temporary, { force: true });
  }
  return true;
}

function readAllStdin(): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    process.stdin.on("end", () => {
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", rejectPromise);
  });
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  scriptPath?: string,
): Promise<number> {
  if (argv.length === 2 && argv[0] === "--install" && argv[1]) {
    try {
      const command = buildHookCommand(process.execPath, scriptPath ?? process.argv[1] ?? fileURLToPath(import.meta.url));
      const changed = installHook(argv[1], command);
      process.stdout.write(changed ? "Installed Magpie search hook\n" : "Magpie search hook already installed\n");
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[agy-magpie] ${message}\n`);
      return 1;
    }
  }
  if (argv.length > 0) {
    process.stderr.write("Usage: search-policy.ts [--install <hooks.json>]\n");
    return 2;
  }

  const input = await readAllStdin();
  const output = evaluateHookPayload(input);
  if (output) {
    process.stdout.write(output);
  }
  return 0;
}

function isDirectEntry(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return resolve(invoked) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[agy-magpie] ${message}\n`);
      process.exitCode = 1;
    },
  );
}
