import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { AgyMagpieSettings } from "../shared/settings";
import { resolveAdapterConfig, writeAdapterConfig } from "./config";

/**
 * Adapts the ACP agent's newline-delimited JSON-RPC stdio to the Web Streams
 * surface runAcpProvider expects from a connector. The library adds ACP
 * framing for `command` providers; for a connector we own the process, so we
 * translate the same wire format here.
 */
function readableAcp(child: ChildProcessWithoutNullStreams): ReadableStream<AcpStreamMessage> {
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  let failure: Error | null = null;

  child.once("error", (error: Error) => {
    failure = error;
    lines.close();
  });
  child.once("exit", () => lines.close());

  return new ReadableStream<AcpStreamMessage>({
    async pull(controller) {
      try {
        const { value, done } = await iterator.next();
        if (done) {
          if (failure) controller.error(failure);
          else controller.close();
          return;
        }
        const line = value.trim();
        if (!line) return;
        controller.enqueue(JSON.parse(line) as AcpStreamMessage);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() {
      lines.close();
      void terminateProcess(child);
    },
  });
}

function writableAcp(child: ChildProcessWithoutNullStreams): WritableStream<AcpStreamMessage> {
  return new WritableStream<AcpStreamMessage>({
    write(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    close() {
      child.stdin.end();
    },
    abort() {
      void terminateProcess(child);
    },
  });
}

export interface AdapterConnectorOptions {
  /** Absolute path to the materialized launch.py. */
  launcher: string;
  /** Where the adapter configuration is written before every spawn. */
  configPath: string;
  /** Reads the current host-scoped settings; rejects when they are not ready. */
  getSettings: () => Promise<AgyMagpieSettings>;
}

/**
 * Builds a runAcpProvider connector that materializes a fresh adapter config
 * from settings and spawns `python launch.py --config <path> acp` on demand.
 * Because the config is written synchronously before spawning, every session
 * and catalog probe sees current settings with no startup race.
 */
export function createAdapterConnector(options: AdapterConnectorOptions): () => Promise<AcpStream> {
  return async () => {
    const config = resolveAdapterConfig(await options.getSettings());
    writeAdapterConfig(options.configPath, config);
    const child = spawnProcess(
      config.pythonBinary,
      ["-B", options.launcher, "--config", options.configPath, "acp"],
      { env: process.env, stdio: "pipe" },
    );
    child.stderr.on("data", () => undefined);
    return { readable: readableAcp(child), writable: writableAcp(child) };
  };
}
