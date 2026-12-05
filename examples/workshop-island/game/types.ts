// One line of the ledger as the app reads it. `where` is a spot, or a region for the visitor line, or "sky".
export interface Thing {
  readonly line: number;
  readonly word: string;
  readonly where: string;
  readonly version: number;
}

export type Law =
  | "nest"
  | "fire"
  | "out"
  | "doused"
  | "draught"
  | "water"
  | "rising"
  | "high"
  | "gull"
  | "sea"
  // Writes the visitor causes directly: picking up, putting down, throwing, crossing, boarding.
  | "visitor";

// One write the app sends. A move carries the version and Where the app saw, so a stale move is refused.
export type Write =
  | {
      readonly kind: "move";
      readonly line: number;
      readonly version: number;
      readonly from: string;
      readonly to: string;
      readonly law: Law;
    }
  | {
      readonly kind: "rewrite";
      readonly line: number;
      readonly version: number;
      readonly word: string;
      readonly law: Law;
    };

// The part of the visitor that lives outside the ledger and that a law can see.
export interface PlayerState {
  // Standing on a platform in the bay or the strait, or crossing the strait by boat. The stream doesn't count.
  readonly onOpenWater: boolean;
}

export const ON_LAND: PlayerState = { onOpenWater: false };

// Applies a write to a snapshot the way the operations would, for prediction and tests.
export function applyWrite(things: readonly Thing[], write: Write): Thing[] {
  return things.map((thing) => {
    if (thing.line !== write.line) return thing;
    return write.kind === "move"
      ? { ...thing, where: write.to }
      : { ...thing, word: write.word, version: thing.version + 1 };
  });
}
