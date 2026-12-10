// Where the island is played. The dohc window runs on a computer, so a phone or tablet is away from it: there's no
// History beside Things, no world.json to approve, and no work summary, and crates come in on the computer.
const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
export const AWAY =
  /\b(iPhone|iPad|iPod|Android)\b/.test(agent) ||
  (/\bMacintosh\b/.test(agent) && typeof navigator !== "undefined" && navigator.maxTouchPoints > 1);
// A finger: taps where a mouse clicks, and no keys or hover.
export const TOUCH =
  AWAY || (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches);

// The keeper's words for a finger. Keys go, and a click is a tap.
const FOR_TOUCH: readonly (readonly [RegExp, string])[] = [
  [/ Arrow keys and E work too\./g, ""],
  [/ Or point at it and press R\./g, ""],
  [/,? and press E\./g, ", and tap Put down."],
  [/\bPress R\b/g, "Tap Rewrite"],
  [/\bclick\b/g, "tap"],
  [/\bClick\b/g, "Tap"],
  [/\bclicks\b/g, "taps"],
  [/\bpress (?=[A-Z])/g, "tap "],
  [/\bPress (?=[A-Z])/g, "Tap "],
];
// On a phone, lines that send you to the dohc window say it's on the computer, and History's Undo edit is writing the
// word back. The keys are the keeper's lines as written; the example's test holds them to that.
export const AWAY_LINES: Readonly<Record<string, string>> = {
  "Ah, awake. This is Workshop Island, a game inside dohc, on your computer.":
    "Ah, awake. This is Workshop Island, a game inside dohc.",
  "Open Things. It opens beside the island.":
    "Open Things. It opens over the island. Back comes back here.",
  "Things opens beside the island. New record, a Word, Create record.":
    "Things opens over the island. The + for a new record, a Word, then Create.",
  "Press New record, type torch in Word, then press Create record.":
    "Tap + for a new record, type torch in Word, then tap Create.",
  "Open the History of Things.": "History is in dohc on your computer. Here, open Things.",
  "Find where line 7, the compass, became ash. Press Undo edit on that change.":
    "Find line 7, the compass, now ash, and write it back as compass.",
  "Open History beside Things. Look for the island's own changes.":
    "On your computer, History sits beside Things. Here, look in Things for what turned to ash.",
  "Undo edit on the compass's line. Line 7, if you must know.":
    "Write the compass's line back as compass. Line 7, if you must know.",
  "Open world.json, in the island's folder.":
    "This part is on your computer: open world.json there, in the island's folder.",
  "Or Wren's robot, Tock, by the lighthouse, can ask your agent to do it.":
    "Or on your computer, Wren's robot, Tock, by the lighthouse, can ask your agent to do it.",
  "That's Tock. Wren built it. It's never once switched on.":
    "That's Tock. Wren built it. It wakes on your computer, where your agent is.",
  "In world.json, take heavy off bell and approve. A sunk bell rises to a hungry gull.":
    "On your computer, in world.json, take heavy off bell and approve. A sunk bell rises to a hungry gull.",
  "Press Source changed · Review above the island, then Approve changes.":
    "Then Source changed · Review above the island there, and Approve changes.",
  "What words do is in world.json, in the island's folder. Change one, then approve.":
    "What words do is in world.json, in the island's folder on your computer. Change one there, then approve.",
  "Find stone. Set floats to true. Then approve the change above the island.":
    "Find stone. Set floats to true. Then approve the change in dohc on your computer.",
  "Morning. There's home: the rest of dohc, in your sidebar. All of this works there too.":
    "Morning. There's home: the rest of dohc, on Home. All of this works there too.",
  "Laws live in world.json. Take heavy off bell, then approve it.":
    "Laws live in world.json, on your computer. Take heavy off bell there, then approve it.",
  "Once it's up there, make it a bottle again. Or Undo edit in History.":
    "Once it's up there, make it a bottle again.",
  "A map, a nest and a bottle. Wren's note: my helper packs the crates after me. I asked it for a light for the mast, nothing else. What it changed is in History.":
    "A map, a nest and a bottle. Wren's note: my helper packs the crates after me. I asked it for a light for the mast, nothing else. Watch what it changes.",
  "Look in History. Each row opens with a click, and shows the word a line had before.":
    "The helper changed two words. Each was something else as Wren packed it.",
  "You got there before the helper. Nothing in History says pack.":
    "You got there before the helper. It changed nothing.",
  "The helper's rows say pack, and both made a light. A mast's light has to float. Undo edit puts the other back, and counts as a change.":
    "Both of the helper's words made a light. A mast's light has to float. Write the other back as it was packed. That counts as a change. Then look at the nest.",
  "Undo edit on the pack row whose word was map: it rises and floats home. Then the nest: Undo edit on the rewrite row whose word was nest, or write the sticks as a nest.":
    "Write the lens as a map again: it rises and floats home. Then write the sticks as a nest.",
  "A lantern floats, so it can ride a mast. A lens is heavy: it sinks. Undo edit on the pack row whose word was map.":
    "A lantern floats, so it can ride a mast. A lens is heavy: it sinks. Write the lens as a map again.",
  "That Undo took back the lantern, the light that floats. The bottle's a bottle again.":
    "That took back the lantern, the light that floats. The bottle's a bottle again.",
};
export const phoneWords = (text: string): string => {
  const line = AWAY ? (AWAY_LINES[text] ?? text) : text;
  return TOUCH ? FOR_TOUCH.reduce((each, [from, to]) => each.replace(from, to), line) : line;
};

// What the island says on a phone where the computer has to do it.
export const ON_COMPUTER = {
  history: "History opens in dohc on your computer. Here, write the word back in Things.",
  things: "Things is in Island ledger, on Home.",
  crates: (crate: number): readonly string[] => [
    "Wren's crates come in on your computer.",
    `Crate ${crate} comes the morning after you finish work there. Open the island there, and it's on the beach here too.`,
  ],
  stale:
    "This crate opened under laws the island here doesn't have. Update the island on this phone, or play it on your computer.",
} as const;
