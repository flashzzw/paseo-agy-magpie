import { afterEach, describe, expect, it, vi } from "vitest";
import { CatalogWatcher } from "./watcher";

afterEach(() => {
  vi.useRealTimers();
});

describe("CatalogWatcher", () => {
  it("runs immediately when requested and reschedules at the configured interval", async () => {
    vi.useFakeTimers();
    const ticks: boolean[] = [];
    const watcher = new CatalogWatcher({
      runTick: async (force) => {
        ticks.push(force);
        return { ran: true, refreshed: false, error: null };
      },
    });

    watcher.configure({ autoRefreshEnabled: true, refreshIntervalSeconds: 30 }, { immediate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(ticks).toEqual([false]);

    await vi.advanceTimersByTimeAsync(29_000);
    expect(ticks).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(ticks).toHaveLength(2);

    await watcher.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ticks).toHaveLength(2);
  });

  it("backs off quickly on errors and stops scheduling when disabled", async () => {
    vi.useFakeTimers();
    let count = 0;
    const watcher = new CatalogWatcher({
      runTick: async () => {
        count += 1;
        return { ran: true, refreshed: false, error: count === 1 ? "offline" : null };
      },
    });

    watcher.configure({ autoRefreshEnabled: true, refreshIntervalSeconds: 60 }, { immediate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(count).toBe(1);

    // Retries after 1s rather than waiting the full 60s.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(count).toBe(2);

    // Disabling cancels pending timers.
    watcher.configure({ autoRefreshEnabled: false, refreshIntervalSeconds: 60 });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(count).toBe(2);

    // One-shot nudge runs once without restarting periodic polling.
    watcher.nudge(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(count).toBe(3);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(count).toBe(3);

    await watcher.stop();
  });
});
