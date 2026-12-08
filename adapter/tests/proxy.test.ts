import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { LocalGateway, sseError, UpstreamError } from "../proxy.ts";

const servers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const item = servers.pop()!;
    await item.close().catch(() => {});
  }
});

async function startUpstream(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  });
  const port = (server.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}/upstream`;
}

async function startProxy(
  gatewayUrl: string,
  options: { timeoutSeconds?: number; heartbeatSeconds?: number; level?: string | null } = {},
): Promise<{ port: number; gateway: LocalGateway }> {
  const gateway = new LocalGateway({
    gatewayUrl,
    upstreamToken: "upstream-secret",
    localToken: "local-secret",
    levelFor: () => (options.level === undefined ? "high" : options.level),
    heartbeatSeconds: options.heartbeatSeconds ?? 0.05,
    timeoutSeconds: options.timeoutSeconds ?? 5,
    log: () => {},
  });
  const port = await gateway.start();
  servers.push({ close: () => gateway.close() });
  return { port, gateway };
}

function sendRawHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}

describe("adapter/proxy", () => {
  it("parses SSE embedded Gemini error frames and normalizes UpstreamError payloads", () => {
    const err = sseError(Buffer.from('data: {"error":{"code":429,"message":"rate limit"}}\n\n', "utf8"));
    expect(err?.status).toBe(429);
    const parsed = JSON.parse(err!.payload().toString("utf8"));
    expect(parsed.error).toMatchObject({ code: 429, status: "RESOURCE_EXHAUSTED", message: "rate limit" });

    const nonError = sseError(Buffer.from('data: {"candidates":[]}\n\n', "utf8"));
    expect(nonError).toBeNull();

    const mapped = new UpstreamError(502, "bad gateway", { upstream: { error: { code: 999 } } });
    const mappedJson = JSON.parse(mapped.payload().toString("utf8"));
    expect(mappedJson.error).toMatchObject({ code: 502, upstreamCode: 999, status: "UNAVAILABLE" });
  });

  it("enforces local Bearer auth, allowed paths, and relays SSE with keepalive and thinkingLevel rewrite", async () => {
    let capturedAuth = "";
    let capturedBody = "";
    const upstreamUrl = await startUpstream(async (req, res) => {
      capturedAuth = String(req.headers.authorization ?? "");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      capturedBody = Buffer.concat(chunks).toString("utf8");
      if (req.url?.includes(":streamGenerateContent")) {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        await new Promise((r) => setTimeout(r, 90));
        res.write('data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\r\n\r\n');
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const { port } = await startProxy(upstreamUrl, { heartbeatSeconds: 0.03 });

    // Unauthorized request is rejected with 401.
    const unauth = await fetch(`http://127.0.0.1:${port}/v1beta/models`);
    expect(unauth.status).toBe(401);

    // Unknown endpoint is rejected with 404.
    const notFound = await fetch(`http://127.0.0.1:${port}/admin`, {
      headers: { Authorization: "Bearer local-secret" },
    });
    expect(notFound.status).toBe(404);

    // Streaming request flushes heartbeats, rewrites thinkingLevel, and relays raw SSE.
    const streamRes = await fetch(`http://127.0.0.1:${port}/v1beta/models/m%2Fpro:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: {
        Authorization: "Bearer local-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "ping" }] }],
        generationConfig: { thinkingConfig: { thinkingBudget: 128 } },
      }),
    });
    expect(streamRes.status).toBe(200);
    const bodyText = await streamRes.text();
    expect(bodyText).toContain(": keepalive\n\n");
    expect(bodyText).toContain('data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\r\n\r\n');
    expect(capturedAuth).toBe("Bearer upstream-secret");
    expect(JSON.parse(capturedBody).generationConfig.thinkingConfig).toEqual({ thinkingLevel: "HIGH" });
  });

  it("wraps valid upstream JSON responses into SSE frames on :streamGenerateContent", async () => {
    const upstreamUrl = await startUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ candidates: [{ finishReason: "STOP" }] }));
    });
    const { port } = await startProxy(upstreamUrl);
    const res = await fetch(`http://127.0.0.1:${port}/v1beta/models/m:streamGenerateContent`, {
      method: "POST",
      headers: { Authorization: "Bearer local-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('data: {"candidates":[{"finishReason":"STOP"}]}\n\n');
  });

  it("delivers truncated chunked bare JSON error frame (no 0\\r\\n\\r\\n terminator) on upstream stream failure", async () => {
    const upstreamUrl = await startUpstream((_req, res) => {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: 429, message: "quota exceeded" } }));
    });
    const { port } = await startProxy(upstreamUrl, { heartbeatSeconds: 5 });

    const payload = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] });
    const raw = await sendRawHttp(
      port,
      [
        "POST /v1beta/models/m:streamGenerateContent?alt=sse HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Authorization: Bearer local-secret",
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(payload)}`,
        "Connection: close",
        "",
        payload,
      ].join("\r\n"),
    );

    expect(raw).toContain("HTTP/1.1 200 OK");
    expect(raw.toLowerCase()).toContain("transfer-encoding: chunked");
    expect(raw).toContain(": keepalive\n\n");
    expect(raw).toContain('"quota exceeded"');
    // Must NOT include bare `data:` before error JSON, and must NOT emit final chunked terminator `0\r\n\r\n`.
    expect(raw).not.toContain('data: {"error"');
    expect(raw.endsWith("0\r\n\r\n")).toBe(false);
  });

  it("aborts upstream immediately when the client disconnects mid-stream", async () => {
    let upstreamClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      upstreamClosed = resolve;
    });

    const upstreamUrl = await startUpstream((req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": waiting\n\n");
      req.once("close", () => upstreamClosed());
    });
    const { port } = await startProxy(upstreamUrl, { heartbeatSeconds: 5 });

    const payload = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "cancel me" }] }] });
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(
        [
          "POST /v1beta/models/m:streamGenerateContent HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Authorization: Bearer local-secret",
          "Content-Type: application/json",
          `Content-Length: ${Buffer.byteLength(payload)}`,
          "",
          payload,
        ].join("\r\n"),
      );
    });
    await new Promise<void>((resolve) => socket.once("data", () => resolve()));
    socket.destroy();
    await closedPromise;
  }, 5_000);

  it("emits 504 DEADLINE_EXCEEDED when upstream exceeds total timeout", async () => {
    const upstreamUrl = await startUpstream((_req, _res) => {
      // Never respond.
    });
    const { port } = await startProxy(upstreamUrl, { timeoutSeconds: 0.15, heartbeatSeconds: 5 });

    const res = await fetch(`http://127.0.0.1:${port}/v1beta/models/m:generateContent`, {
      method: "POST",
      headers: { Authorization: "Bearer local-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "slow" }] }] }),
    });
    expect(res.status).toBe(504);
    const json = (await res.json()) as { error: { code: number; status: string } };
    expect(json.error).toMatchObject({ code: 504, status: "DEADLINE_EXCEEDED" });
  });

  it.each([200, 503])("delivers a streaming timeout after upstream HTTP %i headers with a stalled body", async (status) => {
    const upstreamUrl = await startUpstream((_req, res) => {
      res.writeHead(status, { "Content-Type": status === 200 ? "text/event-stream" : "application/json" });
      res.write(status === 200 ? ": waiting\n\n" : '{"error":');
    });
    const { port } = await startProxy(upstreamUrl, { timeoutSeconds: 0.1 });
    const payload = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "slow" }] }] });
    const response = await sendRawHttp(port, [
      "POST /v1beta/models/m:streamGenerateContent HTTP/1.1",
      `Host: 127.0.0.1:${port}`,
      "Authorization: Bearer local-secret",
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(payload)}`,
      "Connection: close", "", payload,
    ].join("\r\n"));
    expect(response).toContain('"code":504');
    expect(response).toContain('"status":"DEADLINE_EXCEEDED"');
    expect(response.endsWith("0\r\n\r\n")).toBe(false);
  }, 2_000);
});
