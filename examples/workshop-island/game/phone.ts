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
  [/ Or hover over it and press R\./g, ""],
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
  "Open Things beside the island.":
    "Open Things. It opens over the island, and Back brings you right back.",
  "Click New record, type torch in Word, then press Enter.":
    "Tap + for a new record, type torch in Word, then tap Create.",
  "Click the record title, change its Word to stone, then press Enter.":
    "Change its Word to stone.",
  "In Things, click New record, type a bright Word, then press Enter.":
    "Things opens over the island. Tap +, type a bright Word, then tap Create.",
  "Open History for Things.": "History is on your computer. On your phone, open Things instead.",
  "Find where line 7 (the compass) became ash, and click Undo edit.":
    "Find line 7 (the compass), now ash, and change its Word back to compass.",
  "Open History beside Things and look for the island's own edit.":
    "History sits beside Things on your computer. Here, look in Things for what turned to ash.",
  "Click Undo edit on the compass (line 7) to bring it back.":
    "Change line 7 (the compass) back to compass to restore it.",
  "Open world.json in the island's folder.":
    "This step happens on your computer: open world.json in the island's folder there.",
  "Or ask Tock, Wren's robot by the lighthouse, to have your agent edit it for you.":
    "Or on your computer, ask Tock by the lighthouse to have your agent edit it for you.",
  "That's Tock, Wren's little robot. It hasn't switched on in ages.":
    "That's Tock, Wren's little robot. It wakes up on your computer, where your agent lives.",
  'Remove "heavy" from bell in world.json and approve. A sunk bell rises to a hungry gull.':
    'On your computer, remove "heavy" from bell in world.json and approve. A sunk bell rises to a hungry gull.',
  "Click Source changed · Review above the island, then Approve changes.":
    "On your computer, select Source changed · Review above the island, then Approve changes.",
  "Every word's rules live in world.json. Edit a rule, then approve the change.":
    "Every word's rules live in world.json on your computer. Edit a rule there, then approve it.",
  'In world.json, find stone and set "floats": true. Then approve above the island.':
    'In world.json on your computer, find stone and set "floats": true, then approve it there.',
  "Morning! And there's home: the rest of dohc, right in your sidebar.":
    "Morning! The rest of dohc is waiting on Home.",
  "Rules live in world.json. Remove heavy from bell, then approve the change.":
    "Rules live in world.json on your computer. Remove heavy from bell there, then approve it.",
  "Once it's up on Gull Rock, turn it back into bottle, or hit Undo edit in History.":
    "Once it's up on Gull Rock, turn it back into bottle!",
  'A map, a nest, and a bottle. Wren\'s note: "My helper packs crates after me. I only asked for a mast light, nothing else! Check History to see what it changed."':
    'A map, a nest, and a bottle. Wren\'s note: "My helper packs crates after me. I only asked for a mast light, nothing else! Watch what it changes."',
  "Open History! Click any row to see what Word a record had before.":
    "The helper changed two words! Each one started out as something else when Wren packed it.",
  "The helper's edits say pack, and both made lights. A mast light needs to float! Use Undo edit to revert the wrong one (each undo counts as 1 change).":
    "Both of the helper's edits made lights, and a mast light needs to float! Change the wrong one back to what Wren packed, then check the nest.",
  "Click Undo edit on the pack row that was map so it floats ashore. Then restore the nest: Undo edit on the rewrite row that was nest, or turn the sticks back into nest.":
    "Change the lens back to map so it floats ashore, then change the sticks back to nest!",
  "A lantern floats for the mast, while a lens is heavy and sinks. Undo edit on the pack row that used to be map instead!":
    "A lantern floats for the mast, while a lens is heavy and sinks. Change the lens back to map instead!",
};
export const phoneWords = (text: string): string => {
  const line = AWAY ? (AWAY_LINES[text] ?? text) : text;
  return TOUCH ? FOR_TOUCH.reduce((each, [from, to]) => each.replace(from, to), line) : line;
};

// What the island says on a phone where the computer has to do it.
export const ON_COMPUTER = {
  history:
    "History is in dohc on your computer. On your phone, just change the Word back in Things!",
  things: "You'll find Things inside Island ledger on Home.",
  crates: (crate: number): readonly string[] => [
    "Wren's crates arrive on your computer.",
    `Crate ${crate} washes up the morning after you finish work there. Open the island on your computer and it'll show up here too!`,
  ],
  stale:
    "This crate opened with different world.json rules. Update the island on this phone, or finish it on your computer.",
} as const;
