import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { localConnectionTarget, withLocalPaseo } from "./connection";
import { localWindowsPipePath } from "./windows-pipe";

const pipe = String.raw`\\.\pipe\paseo-dev`;

describe("localConnectionTarget", () => {
  it.each([
    ["localhost:4545", "localhost:4545"],
    ["tcp://LOCALHOST:80", "localhost:80"],
    ["localhost:4545/", "localhost:4545"],
    ["[0:0:0:0:0:0:0:1]:4545", "[::1]:4545"],
    ["127.0.0.1:65535", "127.0.0.1:65535"],
    ["tcp://0.0.0.0:4545", "127.0.0.1:4545"],
    ["[::]:4545", "[::1]:4545"],
    ["[::1]:4545", "[::1]:4545"],
    ["/tmp/paseo.sock", "unix:///tmp/paseo.sock"],
    ["unix:///tmp/paseo.sock", "unix:///tmp/paseo.sock"],
    [pipe, pipe],
    [`pipe://${pipe}`, `pipe://${pipe}`],
  ])("normalizes %s", (listen, target) => {
    expect(localConnectionTarget(listen)).toBe(target);
  });

  it.each([
    "example.test:4545", "192.168.1.2:4545", "localhost", "127.0.0.1:0", "127.0.0.1:65536",
    "user:pass@localhost:4545", "localhost:4545/path", "localhost:4545?query", "localhost:4545#frag",
    "unix://example.test/paseo.sock", "unix:///", "unix:///tmp/paseo\0.sock",
    String.raw`\\remote\pipe\paseo`,
  ])("rejects %s", (listen) => {
    expect(() => localConnectionTarget(listen)).toThrow();
  });
});

describe("localWindowsPipePath", () => {
  it("accepts plain local names and pipe URLs", () => {
    expect(localWindowsPipePath(pipe)).toBe(pipe);
    expect(localWindowsPipePath(`pipe://${pipe}`)).toBe(pipe);
  });

  it.each(["", "\\\\.\\pipe\\", `${pipe}\0other`, String.raw`\\remote\pipe\paseo`, "pipe://example.test/paseo"])(
    "rejects %s", (target) => expect(localWindowsPipePath(target)).toBeUndefined(),
  );
});

it("warns with the phase and returns a generic failure without including the credential", async () => {
  const home = mkdtempSync(join(tmpdir(), "agy-magpie-connection-"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const work = vi.fn();
  try {
    writeFileSync(join(home, "paseo.pid"), JSON.stringify({
      pid: 1, startedAt: "test", listen: "localhost:4545", serverId: "test",
    }));
    writeFileSync(join(home, "local-credential"), "private-test-credential");
    await expect(withLocalPaseo(home, work)).rejects.toThrow("无法连接本机 Paseo 服务，稍后将自动重试");
    expect(warn).toHaveBeenCalledExactlyOnceWith("[agy-magpie] local Paseo connection failed:", "无法读取或验证本机凭据");
    expect(work).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
});
