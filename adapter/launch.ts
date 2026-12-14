/**
 * Paseo command override for `agy acp`, plus `--version` and `--check-gateway` diagnostics.
 * Pure Node 24 TypeScript with zero third-party dependencies.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSearchMcp, Relay, SessionOptions, stopChild, waitChildExit } from "./acp.ts";
import {
  checkGatewayHealth,
  loadCatalogWithLabelCache,
  probeGateway,
  type Catalog,
} from "./catalog.ts";
import { defaultMcpRoot, loadAdapterConfig, readGatewayToken, type AdapterRuntimeConfig } from "./config.ts";
import { LocalGateway } from "./proxy.ts";

export interface ParsedCliArgs {
  readonly configPath: string;
  readonly mode: "version" | "check-gateway" | "acp";
  readonly agyArgs: readonly string[];
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export function parseArgs(argv: readonly string[]): ParsedCliArgs {
  let configPath: string | null = null;
  let version = false;
  let checkGateway = false;
  let acp = false;
  const agyArgs: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (acp) {
      agyArgs.push(arg);
      continue;
    }
    if (arg === "--config") {
      const value = argv[i + 1];
      if (!value) {
        throw new CliUsageError("--config requires a path");
      }
      configPath = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length);
      if (!value) {
        throw new CliUsageError("--config requires a path");
      }
      configPath = value;
      continue;
    }
    if (arg === "--version") {
      version = true;
      continue;
    }
    if (arg === "--check-gateway") {
      checkGateway = true;
      continue;
    }
    if (arg === "acp") {
      acp = true;
      continue;
    }
    throw new CliUsageError(`unrecognized argument: ${arg}`);
  }

  if (!configPath) {
    throw new CliUsageError("--config is required");
  }
  const modeCount = Number(version) + Number(checkGateway) + Number(acp);
  if (modeCount !== 1) {
    throw new CliUsageError("choose one of acp, --version or --check-gateway");
  }

  return {
    configPath,
    mode: version ? "version" : checkGateway ? "check-gateway" : "acp",
    agyArgs,
  };
}

export async function serve(
  config: AdapterRuntimeConfig,
  token: string,
  catalog: Catalog,
  flags: readonly string[],
  deps: {
    loadMcp?: typeof loadSearchMcp;
    mcpRoot?: () => string;
  } = {},
): Promise<number> {
  const options = new SessionOptions(catalog);
  const customRoot = config.profileDir ?? (deps.mcpRoot ?? defaultMcpRoot)();
  const searchMcp = (deps.loadMcp ?? loadSearchMcp)(join(customRoot, "config", "mcp_config.json"));
  const localToken = randomBytes(32).toString("base64url");

  const gateway = new LocalGateway({
    gatewayUrl: config.gatewayUrl,
    upstreamToken: token,
    localToken,
    levelFor: (modelId) => options.levelFor(modelId),
    heartbeatSeconds: config.heartbeatSeconds,
    timeoutSeconds: config.timeoutSeconds,
  });

  const port = await gateway.start();
  let child: ReturnType<typeof spawn> | null = null;
  let interrupted = false;

  const onSignal = () => {
    interrupted = true;
    void gateway.close();
    if (child) {
      void stopChild(child);
    }
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  try {
    const defaultModel = catalog.defaultModel;
    const models = [
      defaultModel,
      ...catalog.models.filter((model) => model.id !== defaultModel).map((model) => model.id),
    ];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGY_LLM_GATEWAY_URL: `http://127.0.0.1:${port}`,
      AGY_LLM_GATEWAY_API_KEY: localToken,
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai",
      AGY_LLM_GATEWAY_MODELS: models.join(","),
    };
    const agyArgs = ["acp", "--disable-telemetry"];
    if (config.profileDir !== null) {
      agyArgs.push("--gemini-dir", config.profileDir, "--app-data-dir", config.appDataDir);
      env.GEMINI_HOME = config.profileDir;
    }
    agyArgs.push(...flags);

    child = spawn(config.agyBinary, agyArgs, {
      env,
      stdio: ["pipe", "pipe", "inherit"],
      detached: process.platform !== "win32",
    });

    const spawnError = new Promise<never>((_, rejectPromise) => {
      child!.once("error", rejectPromise);
    });
    spawnError.catch(() => {});

    const relay = new Relay(
      {
        stdin: child.stdin,
        stdout: child.stdout,
        waitExit: () => waitChildExit(child!, 3_000),
      },
      options,
      { searchMcp },
    );

    const exitCode = await Promise.race([relay.run(), spawnError]);
    return interrupted ? 0 : exitCode;
  } finally {
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
    await gateway.close();
    if (child) {
      await stopChild(child).catch(() => {});
    }
  }
}

export interface MainDeps {
  runVersion?: (agyBinary: string) => number;
  checkGateway?: typeof checkGatewayHealth;
  probeGateway?: typeof probeGateway;
  runServe?: typeof serve;
  stdout?: { write(chunk: string): unknown };
  stderr?: { write(chunk: string): unknown };
}

export async function main(argv: readonly string[] = process.argv.slice(2), deps: MainDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const logError = (message: string) => stderr.write(`[agy-magpie] ${message}\n`);

  let args: ParsedCliArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof CliUsageError) {
      logError(error.message);
      return 2;
    }
    throw error;
  }

  try {
    const config = loadAdapterConfig(resolve(args.configPath));
    if (args.mode === "version") {
      if (deps.runVersion) {
        return deps.runVersion(config.agyBinary);
      }
      const result = spawnSync(config.agyBinary, ["--version"], { stdio: "inherit" });
      if (result.error) {
        throw result.error;
      }
      return result.status ?? 1;
    }

    const token = readGatewayToken(config.keyFile);
    if (args.mode === "check-gateway") {
      const report = await (deps.checkGateway ?? checkGatewayHealth)(
        config.gatewayUrl,
        token,
        config.settingsFile,
        undefined,
        config.labelsCacheFile,
      );
      stdout.write(`${JSON.stringify(report)}\n`);
      return 0;
    }

    // Local-first catalog load with bounded (800ms) gateway label cache backfill on miss.
    const loaded = await loadCatalogWithLabelCache({
      settingsFile: config.settingsFile,
      gatewayUrl: config.gatewayUrl,
      token,
      labelsCacheFile: config.labelsCacheFile,
      probe: deps.probeGateway,
    });
    try {
      return await (deps.runServe ?? serve)(config, token, loaded.catalog, args.agyArgs);
    } finally {
      loaded.cancelBackgroundRefresh();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "EPIPE") {
      return 0;
    }
    if (error instanceof Error) {
      if ("code" in error && typeof (error as NodeJS.ErrnoException).code === "string" && error.name === "Error") {
        logError(`cannot launch adapter or agy (${(error as NodeJS.ErrnoException).code})`);
      } else {
        logError(error.message);
      }
    } else {
      logError(String(error));
    }
    return 1;
  }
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
