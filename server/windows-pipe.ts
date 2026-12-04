import type { createHostClient } from "@getpaseo/client/node";
import { createConnection } from "node:net";
import WebSocket from "ws";

type HostClientOptions = Parameters<typeof createHostClient>[1];
type TransportFactory = NonNullable<HostClientOptions["transportFactory"]>;
type Transport = ReturnType<TransportFactory>;

const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\";
const LOOPBACK_WEBSOCKET_URL = "ws://localhost/ws";
const MAX_PAYLOAD_BYTES = 100 * 1024 * 1024;

/** Extracts a local Windows named-pipe path without accepting remote pipe syntax. */
export function localWindowsPipePath(target: string): string | undefined {
  const socketPath = target.startsWith("pipe://") ? target.slice("pipe://".length) : target;
  return socketPath.startsWith(WINDOWS_PIPE_PREFIX) &&
    socketPath.length > WINDOWS_PIPE_PREFIX.length &&
    !socketPath.includes("\0")
    ? socketPath
    : undefined;
}

/**
 * Opens a Windows named pipe for the local Paseo daemon WebSocket transport.
 */
export function createWindowsPipeTransportFactory(pipePath: string): TransportFactory {
  if (process.platform !== "win32") {
    throw new Error("Windows named pipes are only available on Windows");
  }
  if (localWindowsPipePath(pipePath) !== pipePath) {
    throw new Error("A local Windows named-pipe path is required");
  }

  return (options) => {
    const socket = new WebSocket(LOOPBACK_WEBSOCKET_URL, options.protocols, {
      headers: options.headers,
      createConnection: () => createConnection(pipePath),
      maxPayload: MAX_PAYLOAD_BYTES,
    });
    socket.binaryType = "arraybuffer";

    const openHandlers = new Set<Parameters<Transport["onOpen"]>[0]>();
    const closeHandlers = new Set<Parameters<Transport["onClose"]>[0]>();
    const errorHandlers = new Set<Parameters<Transport["onError"]>[0]>();
    const messageHandlers = new Set<Parameters<Transport["onMessage"]>[0]>();

    socket.on("open", () => {
      for (const handler of openHandlers) handler();
    });
    socket.on("close", (code, reason) => {
      const event = { code, reason: reason.toString("utf8") };
      for (const handler of closeHandlers) handler(event);
    });
    socket.on("error", (error) => {
      for (const handler of errorHandlers) handler(error);
    });
    socket.on("message", (data, isBinary) => {
      const payload = isBinary ? binaryPayload(data) : textPayload(data);
      for (const handler of messageHandlers) void handler(payload, isBinary);
    });

    return {
      supportsDrain: true,
      send(data) {
        if (socket.readyState !== WebSocket.OPEN) {
          throw new Error(`WebSocket not open (readyState=${socket.readyState})`);
        }
        return new Promise<void>((resolve, reject) => {
          socket.send(data, (error) => (error ? reject(error) : resolve()));
        });
      },
      close(code, reason) {
        if (socket.readyState === WebSocket.CONNECTING) {
          socket.terminate();
          return;
        }
        socket.close(code, reason);
      },
      onOpen(handler) {
        openHandlers.add(handler);
        return () => openHandlers.delete(handler);
      },
      onClose(handler) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      onError(handler) {
        errorHandlers.add(handler);
        return () => errorHandlers.delete(handler);
      },
      onMessage(handler) {
        messageHandlers.add(handler);
        return () => messageHandlers.delete(handler);
      },
    };
  };
}

function textPayload(data: WebSocket.RawData): string {
  if (typeof data === "string") return data;
  return Buffer.from(socketBytes(data)).toString("utf8");
}

function binaryPayload(data: WebSocket.RawData): ArrayBuffer {
  const bytes = socketBytes(data);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function socketBytes(data: WebSocket.RawData): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) {
    const buffer = Buffer.concat(data);
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}
