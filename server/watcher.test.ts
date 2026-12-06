import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CatalogWatcher } from "./watcher";

const policy = { managed: true, externallyOverridden: false, autoRefreshEnabled: true, refreshIntervalSeconds: 30 };
const success = { ran: true, refreshed: false, error: null };
let watcher: CatalogWatcher;

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await watcher.stop();
  vi.useRealTimers();
});

it("waits one interval by default, runs immediately on demand and supports a forced nudge", async () => {
  const runTick = vi.fn(async (_force: boolean) => success);
  watcher = new CatalogWatcher({ runTick });
  watcher.sync(policy);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(runTick).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(runTick.mock.calls).toEqual([[false]]);

  watcher.sync(policy, { immediate: true });
  await vi.advanceTimersByTimeAsync(0);
  watcher.nudge(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(runTick.mock.calls).toEqual([[false], [false], [true]]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(runTick.mock.calls.at(-1)).toEqual([false]);
});

it.each([{ managed: false }, { externallyOverridden: true }])("cancels a pending generation for %o", async (flags) => {
  const runTick = vi.fn(async () => success);
  watcher = new CatalogWatcher({ runTick });
  watcher.sync(policy, { immediate: true });
  watcher.sync({ ...policy, ...flags }, { immediate: true, syncOnceWhenDisabled: true });
  watcher.nudge(true);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(runTick).not.toHaveBeenCalled();
});

it("runs only one tick when auto refresh is disabled and a one-shot is requested", async () => {
  const runTick = vi.fn(async () => ({ ...success, error: "offline" }));
  watcher = new CatalogWatcher({ runTick });
  const disabled = { ...policy, autoRefreshEnabled: false };
  watcher.sync(disabled, { immediate: true });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(runTick).not.toHaveBeenCalled();

  watcher.sync(disabled, { syncOnceWhenDisabled: true, forceRefresh: true });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(runTick).toHaveBeenCalledExactlyOnceWith(true);
});

it("retries with 1s, 3s and 10s delays, falls back to the configured interval and resets when healthy", async () => {
  const times: number[] = [];
  vi.setSystemTime(0);
  const onError = vi.fn();
  watcher = new CatalogWatcher({
    async runTick() {
      times.push(Date.now());
      if (times.length === 2) throw new Error("offline");
      return times.length === 5 ? success : { ...success, error: "offline" };
    },
    onError,
  });
  watcher.sync({ ...policy, refreshIntervalSeconds: 15 }, { immediate: true });
  await vi.advanceTimersByTimeAsync(44_000);
  expect(times).toEqual([0, 1_000, 4_000, 14_000, 29_000, 44_000]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(times.at(-1)).toBe(45_000);
  expect(onError).toHaveBeenCalledOnce();
});

it("suspends the periodic timer when a tick detects external override", async () => {
  const runTick = vi.fn(async () => ({ ...success, ran: false, suspend: true }));
  watcher = new CatalogWatcher({ runTick });
  watcher.sync(policy, { immediate: true });
  await vi.advanceTimersByTimeAsync(120_000);
  watcher.nudge();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(runTick).toHaveBeenCalledOnce();
});

it("drops stale queued ticks and stops only after the active tick finishes", async () => {
  let finish!: (value: typeof success) => void;
  const runTick = vi.fn(() => new Promise<typeof success>((resolve) => { finish = resolve; }));
  watcher = new CatalogWatcher({ runTick });
  watcher.sync(policy, { immediate: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(runTick).toHaveBeenCalledOnce();
  watcher.nudge();
  watcher.sync({ ...policy, managed: false });

  const stopped = vi.fn();
  const completion = watcher.stop().then(stopped);
  await vi.advanceTimersByTimeAsync(0);
  expect(stopped).not.toHaveBeenCalled();
  finish(success);
  await completion;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(stopped).toHaveBeenCalledOnce();
  expect(runTick).toHaveBeenCalledOnce();
});
