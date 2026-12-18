import { expect, it } from "vitest";
import { passPlan } from "./servicePassOrder";

const notes = Array.from({ length: 26 }, (_, index) => `note-${String(index)}`);

it("gives wanted notes at most half a pass, so the turn still reaches every note", () => {
  const inTurn: string[] = [];
  let from = 0;
  for (let pass = 0; pass < 7; pass++) {
    const plan = passPlan(notes, from, 8, () => true);
    const wantedVisits: string[] = [];
    for (let next = plan.next(); next; next = plan.next()) {
      if (next.turn === undefined) wantedVisits.push(next.target);
      else {
        inTurn.push(next.target);
        from = next.turn;
      }
    }
    expect(wantedVisits).toEqual(notes.slice(0, 4));
  }
  expect(new Set([...inTurn, ...notes.slice(0, 4)])).toEqual(new Set(notes));
});
