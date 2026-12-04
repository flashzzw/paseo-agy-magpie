import type { AgyMagpieSettings } from "../shared/settings";

const STARTUP_RETRY_MS = [1_000, 3_000, 10_000] as const;

function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const candidate = (timer as { unref?: unknown }).unref;
    if (typeof candidate === "function") {
      candidate.call(timer);
    }
  }
}

export interface WatcherOptions {
  runTick: (forceRefresh: boolean) => Promise<{ ran: boolean; refreshed: boolean; error: string | null }>;
  onError?: (error: unknown) => void;
}

/**
 * Periodically checks for Magpie catalog changes and refreshes Paseo's built-in
 * Antigravity provider while managed mode and auto-refresh are enabled.
 */
export class CatalogWatcher {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private enabled = false;
  private intervalMs = 60_000;
  private generation = 0;
  private consecutiveFailures = 0;
  private inFlight = Promise.resolve();

  constructor(private readonly options: WatcherOptions) {}

  configure(settings: Pick<AgyMagpieSettings, "autoRefreshEnabled" | "refreshIntervalSeconds">, options: { immediate?: boolean; forceRefresh?: boolean } = {}): void {
    if (this.stopped) return;
    this.enabled = settings.autoRefreshEnabled;
    this.intervalMs = Math.max(15, settings.refreshIntervalSeconds) * 1000;
    this.generation += 1;
    this.consecutiveFailures = 0;
    this.clearTimer();

    if (!this.enabled) return;
    if (options.immediate) {
      this.trigger(this.generation, Boolean(options.forceRefresh));
    } else {
      this.schedule(this.generation, this.intervalMs);
    }
  }

  /** Nudges an out-of-band check (e.g. right after settings change while already managed). */
  nudge(forceRefresh = false): void {
    if (this.stopped) return;
    this.generation += 1;
    this.consecutiveFailures = 0;
    this.clearTimer();
    this.trigger(this.generation, forceRefresh);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.enabled = false;
    this.generation += 1;
    this.clearTimer();
    await this.inFlight;
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(generation: number, delayMs: number): void {
    if (this.stopped || !this.enabled || generation !== this.generation) return;
    this.clearTimer();
    const timer = setTimeout(() => {
      this.timer = undefined;
      this.trigger(generation, false);
    }, delayMs);
    unrefTimer(timer);
    this.timer = timer;
  }

  private trigger(generation: number, forceRefresh: boolean): void {
    this.inFlight = this.inFlight.then(async () => {
      if (this.stopped || generation !== this.generation) return;
      let failed = false;
      try {
        const result = await this.options.runTick(forceRefresh);
        if (result.error) failed = true;
      } catch (error) {
        failed = true;
        this.options.onError?.(error);
      }

      if (this.stopped || !this.enabled || generation !== this.generation) return;
      if (failed) {
        const retryDelay = STARTUP_RETRY_MS[this.consecutiveFailures] ?? this.intervalMs;
        this.consecutiveFailures += 1;
        this.schedule(generation, Math.min(retryDelay, this.intervalMs));
      } else {
        this.consecutiveFailures = 0;
        this.schedule(generation, this.intervalMs);
      }
    });
  }
}
