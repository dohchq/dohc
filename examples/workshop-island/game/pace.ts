// How often the island draws. It draws every display frame while something moves, and 30 times a second while it
// rests. On a machine too slow to draw a frame in time, it settles for 30 and 15, so input never waits behind drawing.

// A draw slower than this, on average, is too slow to keep up; faster than CALM again and it keeps up once more.
export const SLOW_MS = 14;
export const CALM_MS = 9;
// Leeway for display frames that arrive a little early.
const EARLY_MS = 4;

export class Pace {
  // The average time a draw takes, in milliseconds, weighted towards the last few.
  cost = 0;
  slow = false;
  private drawn = Number.NEGATIVE_INFINITY;

  // Milliseconds between draws: 0 draws every display frame.
  interval(active: boolean): number {
    if (active) return this.slow ? 1000 / 30 : 0;
    return this.slow ? 1000 / 15 : 1000 / 30;
  }

  // Whether a display frame at `time` should draw.
  due(time: number, active: boolean): boolean {
    const gap = this.interval(active);
    return gap === 0 || time - this.drawn >= gap - EARLY_MS;
  }

  // A frame drew at `time` and took `ms`.
  drew(time: number, ms: number): void {
    this.drawn = time;
    this.cost = this.cost ? this.cost * 0.9 + ms * 0.1 : ms;
    if (!this.slow && this.cost > SLOW_MS) this.slow = true;
    else if (this.slow && this.cost < CALM_MS) this.slow = false;
  }

  // Draw on the next display frame, whatever the pace.
  now(): void {
    this.drawn = Number.NEGATIVE_INFINITY;
  }
}
