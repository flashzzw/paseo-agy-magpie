/**
 * Local Gemini HTTP bridge for the Antigravity ACP child process.
 * Pure Node 24 TypeScript with zero third-party dependencies.
 */
import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { rewriteGeminiRequest } from "./gemini.ts";

const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const MAX_BODY = 64 * 1024 * 1024;
const MAX_EVENT = 8 * 1024 * 1024;
const HEARTBEAT = Buffer.from(": keepalive\n\n", "ascii");
const ERROR_NAMES: Readonly<Record<number, string>> = {
  400: "INVALID_ARGUMENT",
  401: "UNAUTHENTICATED",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
  408: "DEADLINE_EXCEEDED",
  429: "RESOURCE_EXHAUSTED",
  500: "INTERNAL",
  502: "UNAVAILABLE",
  503: "UNAVAILABLE",
  504: "DEADLINE_EXCEEDED",
  524: "DEADLINE_EXCEEDED",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function httpStatus(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599 ? value : 502;
}

export class UpstreamError {
  readonly status: number;
  readonly reason: string;
  readonly upstream: Record<string, unknown> | null;
  readonly message: string | null;

  constructor(
    status: number,
    reason: string,
    options: { upstream?: Record<string, unknown> | null; message?: string | null } = {},
  ) {
    this.status = status;
    this.reason = reason;
    this.upstream = options.upstream ?? null;
    this.message = options.message ?? null;
  }

  payload(): Buffer {
    const payload: Record<string, unknown> = { ...(this.upstream ?? {}) };
    const existingError = isPlainObject(payload.error) ? payload.error : {};
    const error: Record<string, unknown> = { ...existingError };
    if ("code" in error && error.code !== this.status && !("upstreamCode" in error)) {
      error.upstreamCode = error.code;
    }
    error.code = this.status;
    if (!("status" in error) || error.status === undefined) {
      error.status = ERROR_NAMES[this.status] ?? "UNKNOWN";
    }
    if (typeof error.message !== "string") {
      error.message = this.message ?? `Magpie gateway: ${this.reason} (HTTP ${this.status})`;
    }
    payload.error = error;
    return Buffer.from(JSON.stringify(payload), "utf8");
  }
}

export function geminiError(payload: unknown, status?: number): UpstreamError | null {
  if (!isPlainObject(payload) || !isPlainObject(payload.error)) {
    return null;
  }
  const code = status === undefined ? payload.error.code : status;
  return new UpstreamError(httpStatus(code), "upstream error", { upstream: payload });
}

export function sseError(event: Buffer): UpstreamError | null {
  const lines = event.toString("utf8").split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ +/, ""));
    }
  }
  const candidate = (dataLines.length > 0 ? dataLines.join("\n") : event.toString("utf8").trimStart());
  if (!candidate.startsWith("{")) {
    return null;
  }
  try {
    return geminiError(JSON.parse(candidate));
  } catch {
    return null;
  }
}

function constantTimeEquals(actual: string, expected: string): boolean {
  const left = Buffer.from(actual, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function parseLocalPath(rawUrl: string): { path: string; pathname: string } | null {
  // Reject absolute-form URLs or malformed targets.
  if (!rawUrl.startsWith("/")) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, "http://127.0.0.1");
  } catch {
    return null;
  }
  if (parsed.origin !== "http://127.0.0.1") return null;
  return { path: rawUrl, pathname: parsed.pathname };
}

function isAllowedEndpoint(pathname: string): boolean {
  return (
    pathname === "/v1/models" ||
    pathname.startsWith("/v1/models/") ||
    pathname === "/v1beta/models" ||
    pathname.startsWith("/v1beta/models/")
  );
}

async function readLocalBody(req: http.IncomingMessage): Promise<Buffer> {
  const rawLength = req.headers["content-length"];
  const lengthStr = Array.isArray(rawLength) ? rawLength[0] : rawLength;
  if (!lengthStr || !/^\d+$/.test(lengthStr)) {
    throw new Error("Invalid body length");
  }
  const expected = Number(lengthStr);
  if (!Number.isInteger(expected) || expected <= 0 || expected > MAX_BODY) {
    throw new Error("Invalid body length");
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > MAX_BODY) {
      throw new Error("Body too large");
    }
    chunks.push(buf);
  }
  if (total !== expected) {
    throw new Error("Incomplete request body");
  }
  return Buffer.concat(chunks, total);
}

function collectDynamicHopHeaders(rawConnection: string | string[] | undefined): Set<string> {
  const dynamic = new Set<string>();
  const values = Array.isArray(rawConnection) ? rawConnection : rawConnection ? [rawConnection] : [];
  for (const value of values) {
    for (const part of value.split(",")) {
      const token = part.trim().toLowerCase();
      if (token) dynamic.add(token);
    }
  }
  return dynamic;
}

function filterRequestHeaders(
  incoming: http.IncomingHttpHeaders,
  upstreamToken: string,
): Record<string, string | string[]> {
  const dynamic = collectDynamicHopHeaders(incoming.connection);
  const omit = new Set([
    ...HOP_HEADERS,
    ...dynamic,
    "host",
    "authorization",
    "x-api-key",
    "x-goog-api-key",
    "content-length",
    "accept-encoding",
  ]);
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    if (!omit.has(name.toLowerCase())) {
      headers[name] = value;
    }
  }
  headers.Authorization = `Bearer ${upstreamToken}`;
  headers["Accept-Encoding"] = "identity";
  return headers;
}

function filterResponseHeaders(rawHeaders: readonly string[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  const dynamic = new Set<string>();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const key = rawHeaders[i]!;
    const value = rawHeaders[i + 1]!;
    if (key.toLowerCase() === "connection") {
      for (const item of value.split(",")) {
        const token = item.trim().toLowerCase();
        if (token) dynamic.add(token);
      }
    }
  }
  const omit = new Set([...HOP_HEADERS, ...dynamic, "content-length", "date", "server"]);
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const key = rawHeaders[i]!;
    const value = rawHeaders[i + 1]!;
    if (!omit.has(key.toLowerCase())) {
      pairs.push([key, value]);
    }
  }
  return pairs;
}

async function readUpstreamBody(res: http.IncomingMessage, allowPartialOnError: boolean): Promise<Buffer> {
  return await new Promise<Buffer>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    res.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > MAX_BODY) {
        res.destroy();
        finish(() => rejectPromise(new Error("Upstream body too large")));
        return;
      }
      chunks.push(buf);
    });
    res.on("end", () => {
      if (!res.complete && !allowPartialOnError) {
        finish(() => rejectPromise(new Error("Incomplete upstream body")));
        return;
      }
      finish(() => resolvePromise(Buffer.concat(chunks, total)));
    });
    res.on("aborted", () => {
      if (allowPartialOnError) {
        finish(() => resolvePromise(Buffer.concat(chunks, total)));
      } else {
        finish(() => rejectPromise(new Error("Upstream response aborted")));
      }
    });
    res.on("error", (err) => {
      finish(() => rejectPromise(err));
    });
  });
}

async function consumeUpstreamSse(
  res: http.IncomingMessage,
  onEvent: (event: Buffer) => void,
  signal: AbortSignal,
): Promise<UpstreamError | null> {
  let pending = Buffer.alloc(0);
  const currentEventChunks: Buffer[] = [];
  let currentEventLength = 0;

  const flushLine = (line: Buffer): UpstreamError | null => {
    currentEventLength += line.length;
    if (currentEventLength > MAX_EVENT) {
      throw new Error("SSE event too large");
    }
    currentEventChunks.push(line);
    const isBlankLine =
      (line.length === 1 && line[0] === 0x0a) ||
      (line.length === 2 && line[0] === 0x0d && line[1] === 0x0a);
    if (isBlankLine) {
      const event = Buffer.concat(currentEventChunks, currentEventLength);
      currentEventChunks.length = 0;
      currentEventLength = 0;
      const err = sseError(event);
      if (err) {
        return err;
      }
      onEvent(event);
    }
    return null;
  };

  for await (const chunk of res) {
    if (signal.aborted) {
      return null;
    }
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    const combined = pending.length > 0 ? Buffer.concat([pending, buf]) : buf;
    let offset = 0;
    while (offset < combined.length) {
      const nlIndex = combined.indexOf(0x0a, offset);
      if (nlIndex === -1) break;
      const line = combined.subarray(offset, nlIndex + 1);
      offset = nlIndex + 1;
      const err = flushLine(line);
      if (err) {
        return err;
      }
    }
    pending = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
    if (currentEventLength + pending.length > MAX_EVENT) {
      throw new Error("SSE event too large");
    }
  }

  if (signal.aborted) {
    return null;
  }
  if (!res.complete) {
    throw new Error("Incomplete SSE stream");
  }
  if (pending.length > 0 || currentEventLength > 0) {
    throw new Error("Incomplete SSE event");
  }
  return null;
}

class RequestTimeoutError extends Error {
  constructor() {
    super("Upstream deadline expired");
    this.name = "RequestTimeoutError";
  }
}

class ClientCanceledError extends Error {
  constructor() {
    super("Client disconnected");
    this.name = "ClientCanceledError";
  }
}

class ProtocolValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolValueError";
  }
}

export interface LocalGatewayOptions {
  gatewayUrl: string;
  upstreamToken: string;
  localToken: string;
  levelFor: (modelId: string) => string | null;
  heartbeatSeconds?: number;
  timeoutSeconds?: number;
  log?: (line: string) => void;
}

export class LocalGateway {
  private readonly gateway: URL;
  private readonly upstreamToken: string;
  private readonly localToken: string;
  private readonly levelFor: (modelId: string) => string | null;
  private readonly heartbeatMs: number;
  private readonly timeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly server: http.Server;
  private readonly activeControllers = new Set<AbortController>();
  private boundPort: number | null = null;
  private closing = false;

  constructor(options: LocalGatewayOptions) {
    this.gateway = new URL(options.gatewayUrl);
    this.upstreamToken = options.upstreamToken;
    this.localToken = options.localToken;
    this.levelFor = options.levelFor;
    this.heartbeatMs = Math.max(10, (options.heartbeatSeconds ?? 10) * 1000);
    this.timeoutMs = Math.max(10, (options.timeoutSeconds ?? 300) * 1000);
    this.log = options.log ?? ((line) => process.stderr.write(`[agy-magpie] ${line}\n`));
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  get port(): number {
    if (this.boundPort === null) {
      throw new Error("LocalGateway has not started");
    }
    return this.boundPort;
  }

  async start(): Promise<number> {
    if (this.boundPort !== null) return this.boundPort;
    await new Promise<void>((resolvePromise, rejectPromise) => {
      this.server.once("error", rejectPromise);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.removeListener("error", rejectPromise);
        const addr = this.server.address() as AddressInfo | null;
        if (!addr || typeof addr === "string") {
          rejectPromise(new Error("Failed to bind local gateway port"));
          return;
        }
        this.boundPort = addr.port;
        resolvePromise();
      });
    });
    return this.boundPort!;
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
    if (this.boundPort === null) return;
    await new Promise<void>((resolvePromise) => {
      this.server.close(() => resolvePromise());
      this.server.closeAllConnections?.();
    });
  }

  private reply(
    res: http.ServerResponse,
    status: number,
    headers: Array<[string, string]>,
    body: Buffer,
  ): void {
    if (res.writableEnded || res.destroyed) return;
    res.statusCode = status;
    for (const [key, value] of headers) {
      const existing = res.getHeader(key);
      if (existing === undefined) {
        res.setHeader(key, value);
      } else if (Array.isArray(existing)) {
        res.setHeader(key, [...existing, value]);
      } else {
        res.setHeader(key, [String(existing), value]);
      }
    }
    res.setHeader("Content-Length", String(body.length));
    res.setHeader("Connection", "close");
    res.end(body);
  }

  private replyError(res: http.ServerResponse, error: UpstreamError): void {
    this.reply(res, error.status, [["Content-Type", "application/json"]], error.payload());
  }

  /**
   * AGY reads a bare JSON error line and requires an incomplete HTTP chunked stream
   * (no final `0\r\n\r\n` terminator) to treat a post-header SSE failure as an error.
   */
  private deliverStreamError(res: http.ServerResponse, error: UpstreamError): void {
    if (res.destroyed || res.writableEnded) return;
    const chunk = Buffer.concat([error.payload(), Buffer.from("\n\n", "ascii")]);
    res.write(chunk, () => {
      res.socket?.end();
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.on("error", () => {});
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "POST") {
      this.replyError(res, new UpstreamError(405, "unsupported method"));
      return;
    }

    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (!constantTimeEquals(authHeader, `Bearer ${this.localToken}`)) {
      this.replyError(res, new UpstreamError(401, "invalid local credential"));
      return;
    }

    const parsedPath = parseLocalPath(req.url ?? "");
    if (!parsedPath) {
      this.replyError(res, new UpstreamError(400, "invalid local endpoint"));
      return;
    }
    if (!isAllowedEndpoint(parsedPath.pathname)) {
      this.replyError(res, new UpstreamError(404, "unknown local endpoint"));
      return;
    }

    let body: Buffer | null = null;
    if (method === "POST") {
      try {
        const rawBody = await readLocalBody(req);
        const parsed: unknown = JSON.parse(rawBody.toString("utf8"));
        if (!isPlainObject(parsed)) {
          throw new Error("Invalid request body");
        }
        body = rewriteGeminiRequest(parsedPath.path, rawBody, this.levelFor);
      } catch {
        this.replyError(res, new UpstreamError(400, "invalid Gemini request"));
        return;
      }
    }

    if (this.closing) {
      this.replyError(res, new UpstreamError(503, "local gateway is closing"));
      return;
    }

    const streaming = method === "POST" && parsedPath.pathname.endsWith(":streamGenerateContent");
    const headers = filterRequestHeaders(req.headers, this.upstreamToken);
    if (body !== null) {
      headers["Content-Length"] = String(body.length);
    }

    const started = performance.now();
    const controller = new AbortController();
    this.activeControllers.add(controller);

    let upstreamStatus: number | null = null;
    let headersMs: number | null = null;
    let reason = "client_canceled";
    let timedOut = false;
    let clientClosed = false;
    let upstreamReq: http.ClientRequest | null = null;
    const destroyUpstream = () => {
      upstreamReq?.destroy();
    };
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      destroyUpstream();
    }, this.timeoutMs);
    timeoutTimer.unref?.();

    const onClientClose = () => {
      if (!res.writableEnded) {
        clientClosed = true;
        controller.abort();
        destroyUpstream();
      }
    };
    res.once("close", onClientClose);

    try {
      if (streaming) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Transfer-Encoding": "chunked",
          "Cache-Control": "no-cache",
          Connection: "close",
        });
        res.write(HEARTBEAT);
        heartbeatTimer = setInterval(() => {
          if (!res.destroyed && !res.writableEnded && !controller.signal.aborted) {
            res.write(HEARTBEAT);
          }
        }, this.heartbeatMs);
        heartbeatTimer.unref?.();
      }

      const upstreamRes = await this.openUpstream(
        method,
        parsedPath.path,
        headers,
        body,
        started,
        controller.signal,
        (created) => {
          upstreamReq = created;
        },
        () => timedOut,
        () => clientClosed,
      );

      upstreamStatus = upstreamRes.statusCode ?? null;
      headersMs = Math.round(performance.now() - started);

      if (streaming) {
        reason = await this.relayStream(upstreamRes, res, controller.signal, () => {
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
        });
        if (controller.signal.aborted) {
          throw timedOut ? new RequestTimeoutError() : new ClientCanceledError();
        }
      } else {
        const statusCode = upstreamRes.statusCode ?? 502;
        const responseBody = await readUpstreamBody(upstreamRes, statusCode >= 400);
        if (controller.signal.aborted) {
          throw timedOut ? new RequestTimeoutError() : new ClientCanceledError();
        }
        this.reply(res, statusCode, filterResponseHeaders(upstreamRes.rawHeaders), responseBody);
        reason = statusCode < 400 ? "success" : "upstream_error";
      }
    } catch (error) {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (timedOut || error instanceof RequestTimeoutError) {
        reason = "upstream_timeout";
        const err = new UpstreamError(504, "upstream timeout");
        if (streaming) this.deliverStreamError(res, err);
        else this.replyError(res, err);
      } else if (clientClosed || error instanceof ClientCanceledError || this.closing) {
        reason = "client_canceled";
        if (!streaming && this.closing) {
          this.replyError(res, new UpstreamError(503, "local gateway is closing"));
        } else if (streaming && this.closing) {
          res.socket?.end();
        } else {
          res.destroy();
        }
      } else if (error instanceof ProtocolValueError) {
        reason = "upstream_error";
        const err = new UpstreamError(502, "invalid upstream response");
        if (streaming) this.deliverStreamError(res, err);
        else this.replyError(res, err);
      } else {
        reason = "upstream_error";
        const err = new UpstreamError(502, "upstream transport failed");
        if (streaming) this.deliverStreamError(res, err);
        else this.replyError(res, err);
      }
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      clearTimeout(timeoutTimer);
      res.removeListener("close", onClientClose);
      controller.abort();
      destroyUpstream();
      this.activeControllers.delete(controller);
      const elapsedMs = Math.round(performance.now() - started);
      this.log(
        `stream=${streaming} status=${upstreamStatus ?? "none"} upstream_headers_ms=${headersMs ?? "none"} elapsed_ms=${elapsedMs} result=${reason}`,
      );
    }
  }

  private openUpstream(
    method: string,
    localPath: string,
    headers: Record<string, string | string[]>,
    body: Buffer | null,
    started: number,
    signal: AbortSignal,
    onRequest: (req: http.ClientRequest) => void,
    isTimedOut: () => boolean,
    isClientClosed: () => boolean,
  ): Promise<http.IncomingMessage> {
    const remainingMs = this.timeoutMs - (performance.now() - started);
    if (remainingMs <= 0) {
      return Promise.reject(new RequestTimeoutError());
    }
    const basePath = this.gateway.pathname.replace(/\/+$/, "");
    const targetPath = `${basePath}${localPath}`;
    const isHttps = this.gateway.protocol === "https:";
    const client = isHttps ? https : http;
    const port = this.gateway.port ? Number(this.gateway.port) : isHttps ? 443 : 80;
    const connectTimeoutMs = Math.min(10_000, Math.max(10, remainingMs));

    return new Promise<http.IncomingMessage>((resolvePromise, rejectPromise) => {
      if (signal.aborted) {
        rejectPromise(isTimedOut() ? new RequestTimeoutError() : new ClientCanceledError());
        return;
      }

      let settled = false;
      let connectTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        signal.removeEventListener("abort", onAbort);
        fn();
      };

      const req = client.request(
        {
          protocol: this.gateway.protocol,
          hostname: this.gateway.hostname.replace(/^\[|\]$/g, ""),
          port,
          method,
          path: targetPath,
          headers,
          agent: false,
        },
        (upstreamRes) => {
          finish(() => resolvePromise(upstreamRes));
        },
      );
      onRequest(req);

      const onAbort = () => {
        req.destroy();
        finish(() => {
          rejectPromise(isTimedOut() ? new RequestTimeoutError() : new ClientCanceledError());
        });
      };
      signal.addEventListener("abort", onAbort, { once: true });

      connectTimer = setTimeout(() => {
        req.destroy();
        finish(() => rejectPromise(new RequestTimeoutError()));
      }, connectTimeoutMs);
      connectTimer.unref?.();

      req.on("socket", (socket) => {
        const clearConnectTimer = () => {
          if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = null;
          }
        };
        if (isHttps) {
          socket.once("secureConnect", clearConnectTimer);
        } else {
          socket.once("connect", clearConnectTimer);
        }
      });

      req.on("error", (err) => {
        finish(() => {
          if (isTimedOut()) rejectPromise(new RequestTimeoutError());
          else if (isClientClosed() || signal.aborted) rejectPromise(new ClientCanceledError());
          else rejectPromise(err);
        });
      });

      if (body !== null) {
        req.write(body);
      }
      req.end();
    });
  }

  private async relayStream(
    upstreamRes: http.IncomingMessage,
    res: http.ServerResponse,
    signal: AbortSignal,
    stopHeartbeats: () => void,
  ): Promise<string> {
    const status = upstreamRes.statusCode ?? 502;
    if (status !== 200) {
      const body = await readUpstreamBody(upstreamRes, true);
      if (signal.aborted) return "client_canceled";
      let parsedError: UpstreamError | null = null;
      try {
        parsedError = geminiError(JSON.parse(body.toString("utf8")), status);
      } catch {
        parsedError = null;
      }
      stopHeartbeats();
      this.deliverStreamError(
        res,
        parsedError ??
          new UpstreamError(httpStatus(status), "upstream error", {
            message: body.toString("utf8"),
          }),
      );
      return "upstream_error";
    }

    const encoding = String(upstreamRes.headers["content-encoding"] ?? "identity").toLowerCase();
    if (encoding !== "identity") {
      upstreamRes.resume();
      throw new ProtocolValueError("Unexpected content encoding");
    }

    const rawContentType = String(upstreamRes.headers["content-type"] ?? "");
    const mime = rawContentType.split(";", 1)[0]!.trim().toLowerCase();

    if (mime === "text/event-stream") {
      let embeddedError: UpstreamError | null;
      try {
        embeddedError = await consumeUpstreamSse(
          upstreamRes,
          (event) => {
            if (!res.destroyed && !res.writableEnded && !signal.aborted) {
              res.write(event);
            }
          },
          signal,
        );
      } catch (err) {
        if (signal.aborted) throw err;
        throw new ProtocolValueError(err instanceof Error ? err.message : "Invalid SSE stream");
      }
      if (signal.aborted) return "client_canceled";
      stopHeartbeats();
      if (embeddedError) {
        upstreamRes.destroy();
        this.deliverStreamError(res, embeddedError);
        return "upstream_error";
      }
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
      return "success";
    }

    if (mime === "" || mime === "application/json") {
      const body = await readUpstreamBody(upstreamRes, false);
      if (signal.aborted) return "client_canceled";
      let payload: unknown;
      try {
        payload = JSON.parse(body.toString("utf8"));
      } catch {
        throw new ProtocolValueError("Invalid upstream JSON");
      }
      const err = geminiError(payload);
      stopHeartbeats();
      if (err) {
        this.deliverStreamError(res, err);
        return "upstream_error";
      }
      if (!isPlainObject(payload) || (!("candidates" in payload) && !("promptFeedback" in payload))) {
        throw new ProtocolValueError("Missing Gemini result");
      }
      if (!res.destroyed && !res.writableEnded) {
        const frame = Buffer.concat([
          Buffer.from("data: ", "ascii"),
          Buffer.from(JSON.stringify(payload), "utf8"),
          Buffer.from("\n\n", "ascii"),
        ]);
        res.write(frame);
        res.end();
      }
      return "success";
    }

    upstreamRes.resume();
    throw new ProtocolValueError("Unsupported upstream content type");
  }
}
