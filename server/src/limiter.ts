/**
 * Minimal async semaphore. Caps how many Chromium instances run at once
 * (scheduler + wizard endpoints share the same budget), which keeps memory
 * bounded on small containers (Railway, Render, etc.).
 */
export class Semaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>(resolve => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  get pending(): number {
    return this.queue.length;
  }
}

export const browserSlots = new Semaphore(Math.max(1, Number(process.env.MAX_BROWSERS || 2)));
