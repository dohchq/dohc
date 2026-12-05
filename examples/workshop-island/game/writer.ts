import { nextReaction } from "./laws.ts";
import { applyWrite, type PlayerState, type Thing, type Write } from "./types.ts";
import type { World } from "./world.ts";

export interface Backend {
  send(write: Write): Promise<void>;
  read(): Promise<Thing[]>;
}

export interface WriterEvents {
  // A write landed and the ledger was read again.
  committed(things: Thing[], write: Write): void;
  // The ledger refused a write (usually the person changed that line in the table first), or a read failed.
  refused(write: Write | null, error: unknown): void;
  // The queue is empty and the island is settled on the latest read.
  idle(things: Thing[]): void;
}

// The island's only writer. It sends one write at a time: the visitor's own actions first, then whatever the laws
// say next about the freshest read. A plan drawn for animation never decides a write.
export class Writer {
  private latest: Thing[];
  private readonly queue: Write[] = [];
  private running = false;
  // A refused law write waits for a new read or a visitor action, so a refusal can't spin.
  private stalled = false;
  private readonly world: World;
  private readonly backend: Backend;
  private readonly events: WriterEvents;
  private readonly player: () => PlayerState;

  constructor(options: {
    readonly things: Thing[];
    readonly world: World;
    readonly backend: Backend;
    readonly events: WriterEvents;
    readonly player: () => PlayerState;
  }) {
    this.latest = options.things;
    this.world = options.world;
    this.backend = options.backend;
    this.events = options.events;
    this.player = options.player;
  }

  get busy(): boolean {
    return this.running || this.queue.length > 0;
  }

  get things(): Thing[] {
    return this.latest;
  }

  // The visitor did something. It is checked against the freshest read when its turn comes.
  act(write: Write): void {
    this.stalled = false;
    this.queue.push(write);
    void this.pump();
  }

  // A read from outside the writer, such as the live query after a change in the table.
  observe(things: Thing[]): void {
    if (this.running) return;
    this.latest = things;
    this.stalled = false;
    void this.pump();
  }

  // The visitor stepped somewhere a law cares about, such as onto open water.
  nudge(): void {
    void this.pump();
  }

  private next(): Write | null {
    while (this.queue.length) {
      const wanted = this.queue.shift()!;
      const current = this.latest.find((thing) => thing.line === wanted.line);
      if (!current) continue;
      // A visitor action drawn against an older picture still applies if its line hasn't changed.
      if (wanted.kind === "move" && current.where !== wanted.from) continue;
      return { ...wanted, version: current.version };
    }
    return this.stalled ? null : nextReaction(this.latest, this.world, this.player());
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let write = this.next(); write; write = this.next()) {
        const expected = applyWrite(this.latest, write);
        try {
          await this.backend.send(write);
        } catch (error) {
          this.queue.length = 0;
          this.events.refused(write, error);
          this.latest = await this.backend.read();
          if (write.law !== "visitor") this.stalled = true;
          continue;
        }
        this.latest = await this.backend.read();
        this.events.committed(this.latest, write);
        // Someone else changed the ledger meanwhile: whatever the visitor queued was planned on a picture that's gone.
        if (!sameLedger(expected, this.latest)) this.queue.length = 0;
      }
    } catch (error) {
      this.queue.length = 0;
      this.events.refused(null, error);
      return;
    } finally {
      this.running = false;
    }
    if (this.queue.length) return void this.pump();
    this.events.idle(this.latest);
  }
}

export function sameLedger(a: readonly Thing[], b: readonly Thing[]): boolean {
  if (a.length !== b.length) return false;
  const byLine = new Map(b.map((thing) => [thing.line, thing]));
  return a.every((thing) => {
    const other = byLine.get(thing.line);
    return other !== undefined && other.word === thing.word && other.where === thing.where;
  });
}
