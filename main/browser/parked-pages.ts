const IDLE_MS = 5 * 60_000;
const WARM_LIMIT = 4;

/** Only hidden pages enter this list. Protected pages are checked again later. */
export class ParkedPages<T> {
  private readonly warm = new Map<T, number>();
  private readonly frozen = new Set<T>();
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly protectedPage: (page: T) => boolean,
    private readonly setFrozen: (page: T, frozen: boolean) => Promise<void>,
    private readonly now = Date.now,
  ) {}

  park(page: T): void {
    this.remove(page);
    this.warm.set(page, this.now());
    this.schedule();
  }

  activate(page: T): void {
    const frozen = this.frozen.has(page);
    this.remove(page);
    if (frozen) void this.setFrozen(page, false).catch(() => {
      // A page may disappear while the command is in flight.
    });
  }

  remove(page: T): void {
    this.frozen.delete(page);
    if (this.warm.delete(page) && !this.warm.size) this.cancel();
  }

  private cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    this.cancel();
    if (!this.warm.size) return;
    const oldest = this.warm.values().next().value!;
    const delay = this.warm.size > WARM_LIMIT ? 1000 : Math.max(1000, oldest + IDLE_MS - this.now());
    this.timer = setTimeout(() => this.sweep(), delay);
    this.timer.unref();
  }

  sweep(): void {
    const now = this.now();
    const candidates = [...this.warm].filter(([page]) => !this.protectedPage(page));
    let keep = candidates.length;
    for (const [page, at] of candidates) {
      if (keep <= WARM_LIMIT && now - at < IDLE_MS) break;
      this.warm.delete(page);
      this.frozen.add(page);
      keep--;
      void this.setFrozen(page, true).catch(() => {
        if (this.frozen.delete(page)) this.park(page);
      });
    }
    this.cancel();
    if (!this.warm.size) return;
    const next = this.warm.values().next().value! + IDLE_MS - now;
    this.timer = setTimeout(() => this.sweep(), next <= 0 || this.warm.size > WARM_LIMIT ? 30_000 : next);
    this.timer.unref();
  }

  dispose(): void {
    this.cancel();
    this.warm.clear();
    this.frozen.clear();
  }
}
