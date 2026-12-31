import assert from "node:assert/strict";
import { it } from "vitest";
import { changedWording } from "./rippleWords";

function span(text: string, phrase: string) {
  const from = text.indexOf(phrase);
  assert.ok(from >= 0);
  return { from, to: from + phrase.length };
}

it("offers each cue in a run sheet and anchors both sides after longer edits", () => {
  const then = "- 🎤 Crew 3 PM\n- Doors 4 PM, show 5 PM\n- Curfew 9:30 PM";
  const now = "- 🎤 Crew 10 AM\n- Doors 11 AM, show 1 PM\n- Curfew 10:45 PM";
  const changes = [
    ["3 PM", "10 AM"],
    ["4 PM", "11 AM"],
    ["5 PM", "1 PM"],
    ["9:30 PM", "10:45 PM"],
  ];
  const choices = changedWording.choices(then, now);
  assert.deepEqual(
    choices.map(({ before, after }) => [before, after]),
    changes,
  );
  for (const choice of choices) {
    assert.equal(choice.from, then.indexOf(choice.before));
    assert.equal(choice.latestFrom ?? choice.from, now.indexOf(choice.after));
    assert.deepEqual(changedWording(then, now, span(then, choice.before)), choice);
  }
});

it("lets a selection isolate one change without guessing which time to search for", () => {
  const then = "Doors 4 PM, show 5 PM";
  const now = "Doors 6 PM, show 7 PM";
  assert.equal(changedWording(then, now), undefined);
  assert.deepEqual(changedWording(then, now, span(then, "4 PM")), {
    from: 6,
    before: "4 PM",
    after: "6 PM",
  });
  assert.deepEqual(changedWording(then, now, span(then, "show 5 PM")), {
    from: 12,
    before: "show 5 PM",
    after: "show 7 PM",
  });
  assert.equal(changedWording(then, now, span(then, "4 PM, show 5 PM")), undefined);
  assert.equal(changedWording(then, now, span(then, "4")), undefined);

  const repeated = "Doors 4 PM, show 4 PM";
  const show = { from: repeated.lastIndexOf("4 PM"), to: repeated.length };
  assert.deepEqual(changedWording(repeated, "Doors 11 AM, show 7 PM", show), {
    before: "4 PM",
    after: "7 PM",
    from: show.from,
    latestFrom: show.from + 1,
  });
});

it("requires both selections when rows move, and rejects partial words and bare numbers", () => {
  const then = "Doors 4 PM\nShow 5 PM";
  const now = "Show 7 PM\nDoors 11 AM";
  const doors = span(then, "4 PM");
  assert.deepEqual(changedWording.choices(then, now), []);
  assert.equal(changedWording(then, now, doors), undefined);
  assert.deepEqual(changedWording(then, now, doors, span(now, "11 AM")), {
    from: doors.from,
    latestFrom: now.indexOf("11 AM"),
    before: "4 PM",
    after: "11 AM",
  });
  assert.equal(changedWording(then, now, doors, span(now, "1 AM")), undefined);
  assert.equal(changedWording(then, now, doors, span(now, "11")), undefined);
  assert.equal(changedWording(then, now, span(then, "4 PM\nShow"), span(now, "11 AM")), undefined);
  assert.deepEqual(changedWording.choices(then, "Crew 2 PM\n" + now), []);
  assert.deepEqual(changedWording.choices("Doors 4 PM, show 5 PM", "Show 7 PM, doors 6 PM"), []);
  assert.deepEqual(
    changedWording.choices("Doors at 4 PM\nShow at 5 PM", "Show at 7 PM\nDoors at 6 PM"),
    [],
  );
});

it("keeps a shorter name intact and splits times even when both AM and PM change", () => {
  assert.deepEqual(changedWording("Meet at South Pier", "Meet at LA"), {
    from: 8,
    before: "South Pier",
    after: "LA",
  });
  assert.deepEqual(changedWording.choices("5 PM, 6 PM", "10 AM, 11 AM"), [
    { before: "5 PM", after: "10 AM", from: 0 },
    { before: "6 PM", after: "11 AM", from: 6, latestFrom: 7 },
  ]);
  assert.deepEqual(changedWording.choices("Doors 4:30 PM, show 5 pm", "Doors 4:30 AM, show 5 am"), [
    { before: "4:30 PM", after: "4:30 AM", from: 6 },
    { before: "5 pm", after: "5 am", from: 20 },
  ]);
});
