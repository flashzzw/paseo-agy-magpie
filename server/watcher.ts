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
  runTick: (forceRefresh: boolean) => Promise<{
    ran: boolean;
    refreshed: boolean;
    error: string | null;
    suspend?: boolean;
  }>;
  onError?: (error: unknown) => void;
}

export interface WatcherPolicy {
  managed: boolean;
  externallyOverridden: boolean;
  autoRefreshEnabled: boolean;
  refreshIntervalSeconds: number;
}

export interface WatcherSyncOptions {
  immediate?: boolean;
  forceRefresh?: boolean;
  syncOnceWhenDisabled?: boolean;
}

/**
 * Periodically checks for Magpie catalog changes and refreshes Paseo's built-in
 * Antigravity provider while managed mode and auto-refresh are enabled.
 */
export class CatalogWatcher {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private eligible = false;
  private periodic = false;
  private intervalMs = 60_000;
  private generation = 0;
  private consecutiveFailures = 0;
  private inFlight = Promise.resolve();

  constructor(private readonly options: WatcherOptions) {}

  sync(policy: WatcherPolicy, options: WatcherSyncOptions = {}): void {
    if (this.stopped) return;
    this.eligible = policy.managed && !policy.externallyOverridden;
    this.periodic = this.eligible && policy.autoRefreshEnabled;
    this.intervalMs = Math.max(15, policy.refreshIntervalSeconds) * 1000;
    this.resetSchedule();

    if (!this.eligible) return;
    if (this.periodic ? options.immediate : options.syncOnceWhenDisabled) {
      this.trigger(this.generation, Boolean(options.forceRefresh));
    } else if (this.periodic) {
      this.schedule(this.generation, this.intervalMs);
    }
  }

  /** Nudges an out-of-band check (e.g. right after settings change while already managed). */
  nudge(forceRefresh = false): void {
    if (this.stopped || !this.eligible) return;
    this.resetSchedule();
    this.trigger(this.generation, forceRefresh);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.eligible = false;
    this.periodic = false;
    this.resetSchedule();
    await this.inFlight;
  }

  private resetSchedule(): void {
    this.generation += 1;
    this.consecutiveFailures = 0;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(generation: number, delayMs: number): void {
    if (this.stopped || !this.periodic || generation !== this.generation) return;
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
        if (result.suspend && generation === this.generation) {
          this.eligible = false;
          this.periodic = false;
          this.resetSchedule();
          return;
        }
        failed = result.error !== null;
      } catch (error) {
        failed = true;
        try {
          this.options.onError?.(error);
        } catch {
          // A failing error reporter should not interrupt retries.
        }
      }

      if (this.stopped || !this.periodic || generation !== this.generation) return;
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
