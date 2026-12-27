import type { Thing } from "./types.ts";
import {
  LINES,
  STRAIT,
  has,
  isRegion,
  kindOf,
  type Region,
  type Spot,
  type World,
} from "./world.ts";
import type { Ground } from "./map.ts";

export const BEATS = 7;
export type Light = "night" | "lit" | "grey" | "morning";

// Facts about one settled snapshot. Progress is never stored: every load and every read derives it again.
export class Island {
  readonly things: readonly Thing[];
  readonly world: World;

  constructor(things: readonly Thing[], world: World) {
    this.things = things;
    this.world = world;
  }

  line(line: number): Thing | undefined {
    return this.things.find((thing) => thing.line === line);
  }

  // A keeper's line counts only while it still holds its own Word.
  keeps(line: number, word: string): Thing | undefined {
    const thing = this.line(line);
    return thing && kindOf(this.world, thing.word).name === word ? thing : undefined;
  }

  at(where: string): Thing[] {
    return this.things.filter((thing) => thing.where === where);
  }

  is(thing: Thing, flag: Parameters<typeof has>[1]): boolean {
    return has(kindOf(this.world, thing.word), flag);
  }

  get region(): Region {
    const where = this.line(LINES.visitor)?.where ?? "south";
    return isRegion(where) ? where : "south";
  }

  get held(): Thing | undefined {
    return this.at("pack")[0];
  }

  get lampLit(): boolean {
    return this.at("lamp").some((thing) => this.is(thing, "glows") || this.is(thing, "hot"));
  }

  get gullFed(): boolean {
    return this.at("ledge").some((thing) => this.is(thing, "tasty"));
  }

  get rockLit(): boolean {
    return this.at("ledge").some((thing) => this.is(thing, "hot"));
  }

  get gateOpen(): boolean {
    return this.keeps(LINES.key, "key")?.where === "gate";
  }

  get bankBlocked(): boolean {
    return this.at("bank").some((thing) => kindOf(this.world, thing.word).rooted);
  }

  get platforms(): Set<Spot> {
    const spots = new Set<Spot>();
    for (const water of ["stream", ...STRAIT, "bay"] as const)
      if (this.at(water).some((thing) => this.is(thing, "heavy"))) spots.add(water);
    return spots;
  }

  get ground(): Ground {
    return { gateOpen: this.gateOpen, bankBlocked: this.bankBlocked, platforms: this.platforms };
  }

  get beacon(): { readonly lit: boolean; readonly aimed: boolean; readonly guiding: boolean } {
    const lit = this.keeps(LINES.lens, "lens")?.where === "beacon";
    const aimed = this.keeps(LINES.compass, "compass")?.where === "beacon";
    return { lit, aimed, guiding: lit && aimed };
  }

  get sunUp(): boolean {
    return this.keeps(LINES.sky, "sun") !== undefined;
  }

  // Night with moonlight until the lamp; a grey dawn for a sun without a guiding beacon; morning only at the end.
  get light(): Light {
    if (this.sunUp) return this.beacon.guiding ? "morning" : "grey";
    return this.lampLit ? "lit" : "night";
  }

  get carrierExists(): boolean {
    return this.things.some(
      (thing) =>
        thing.line !== LINES.visitor && thing.line !== LINES.sky && this.is(thing, "carries"),
    );
  }

  // B1 to B7, true when each beat's condition holds.
  get beats(): readonly boolean[] {
    const region = this.region;
    const crossed = region === "yard" || region === "islet";
    const b3 = this.gateOpen;
    const b6 = this.beacon.guiding;
    return [
      this.lampLit,
      (this.platforms.has("stream") && !this.bankBlocked) || crossed,
      b3,
      b3 && this.keeps(LINES.compass, "ash") === undefined,
      STRAIT.every((spot) => this.platforms.has(spot)) || this.carrierExists || region === "islet",
      b6,
      b6 && this.sunUp,
    ];
  }

  // The first beat that is false while the next one is false too, 1 to 7, or 8 when the game is finished.
  // A false beat whose successor holds was passed and came undone: it earns an "again" line, not the keeper's focus.
  get current(): number {
    const beats = this.beats;
    for (let index = 0; index < BEATS; index++)
      if (!beats[index] && !beats[index + 1]) return index + 1;
    return BEATS + 1;
  }

  // Passed beats that came undone, for "again" lines.
  get undone(): number[] {
    const current = this.current;
    return this.beats.flatMap((holds, index) => (!holds && index + 1 < current ? [index + 1] : []));
  }
}
