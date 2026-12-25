// @vitest-environment jsdom
// Two people delete the same line at once, as people do: they select its text, press Backspace,
// and press Backspace again on the emptied line. Each change reaches the other person on its own,
// in the order it was made, at every possible moment, and each key acts on what that person's
// editor shows when it is pressed.
import { afterEach, expect, it } from "vitest";
import { exchange, note, person, stopEveryone, type Person } from "./bodySequenceTestSupport.js";

afterEach(stopEveryone);

const ABOVE = "The line above ends in w18q";
const GONE = "GONE29 is here to be deleted";
const BELOW = "The line below";

/** Backspace as a browser takes it: the editor's command, or else the letter before the caret goes. */
function backspace(at: Person): void {
  if (at.press("Backspace")) return;
  const { $head, empty } = at.view.state.selection;
  if (empty && $head.parentOffset > 0)
    at.view.dispatch(at.view.state.tr.delete($head.pos - 1, $head.pos));
}

/** One person's steps. Each returns false when what the person sees ends the deletion. */
function deletes(at: Person): (() => boolean)[] {
  return [
    () => {
      const lines = at.lines();
      const line = lines.findIndex((text) => text.includes("GONE29"));
      if (line < 0) return false;
      at.select([line, 0], [line, lines[line]!.length]);
      return true;
    },
    () => {
      const { from, to } = at.view.state.selection;
      if (!at.view.state.doc.textBetween(from, to).includes("GONE29")) return false;
      backspace(at);
      return true;
    },
    () => {
      if (at.view.state.selection.$head.parent.content.size > 0) return false;
      backspace(at);
      return true;
    },
  ];
}

/** A turn: the first or second person takes a step, or their oldest change not yet sent reaches the other. */
type Turn =
  | "first steps"
  | "second steps"
  | "first's next change arrives"
  | "second's next change arrives";

function play(turns: readonly Turn[]) {
  const baseline = note(ABOVE, GONE, BELOW);
  const first = person(baseline, 10);
  const second = person(baseline, 20);
  const steps = new Map([
    [first, deletes(first)],
    [second, deletes(second)],
  ]);
  const step = (at: Person) => {
    const left = steps.get(at)!;
    if (!left.shift()!()) left.length = 0;
  };
  for (const turn of turns) {
    if (turn === "first steps") step(first);
    else if (turn === "second steps") step(second);
    else if (turn === "first's next change arrives") second.receive(first.sent.shift()!);
    else first.receive(second.sent.shift()!);
  }
  const next: Turn[] = [];
  if (steps.get(first)!.length) next.push("first steps");
  if (steps.get(second)!.length) next.push("second steps");
  if (first.sent.length) next.push("first's next change arrives");
  if (second.sent.length) next.push("second's next change arrives");
  return { first, second, next };
}

it("keeps every letter of the lines around a line two people delete at once, in every order", () => {
  const wrong: { turns: readonly Turn[]; lines: string[] }[] = [];
  let orders = 0;
  const walk = (turns: readonly Turn[]) => {
    const { first, second, next } = play(turns);
    if (next.length === 0) {
      orders += 1;
      exchange(first, second);
      first.expectMirror();
      second.expectMirror();
      expect(second.lines()).toEqual(first.lines());
      if (first.lines().join("\n") !== [ABOVE, BELOW].join("\n"))
        wrong.push({ turns, lines: first.lines() });
    }
    stopEveryone();
    for (const turn of next) walk([...turns, turn]);
  };
  // Both have emptied the line before either hears of it. In every other order, one person sees the
  // line already gone and stops.
  walk(["first steps", "first steps", "second steps", "second steps"]);
  expect(wrong).toEqual([]);
  expect(orders).toBe(80);
});
