import type { WorkArrival } from "dohc/app";
import { AREAS, CHAPTER, CRATES, alike, type Opened } from "./crates.ts";
import type { Tile } from "./map.ts";
import type { Island } from "./progress.ts";
import type { Motion } from "./scene.ts";
import type { Thing, Write } from "./types.ts";
import { FLOORS, LAND, LINES, STRAIT, has, isFloor, isShore, kindOf, type World } from "./world.ts";

// The keeper: where they wait in each beat, what they say, and the hints H climbs through. Dry and warm, under
// 90 characters a line, and a dohc control is always named the way dohc names it.

// What the panel lists for a beat: a step, the button that opens what it names, and when the island shows it done.
export interface Step {
  readonly text: string;
  // Opens Things beside the island, its History, or one record; or a file in the island's own folder.
  readonly open?: {
    readonly label: string;
    readonly history?: true;
    readonly record?: number;
    readonly file?: string;
  };
  readonly done?: (island: Island) => boolean;
  // A puzzle's answer, one press away behind Hint.
  readonly answer?: string;
}

export interface Beat {
  readonly at: Tile;
  readonly intro: readonly string[];
  readonly goal: string;
  readonly steps: readonly Step[];
  // What the beat shows about dohc.
  readonly about?: string;
  // The job Tock can pass to the owner's agent instead.
  readonly ask?: string;
  readonly hints: readonly string[];
  readonly again: string;
  // The first hint H gives, when the island already shows an earlier step done.
  readonly hintFrom?: (island: Island) => number;
}

const bright = (island: Island, thing: Thing) =>
  island.is(thing, "glows") || island.is(thing, "hot");

export function lightChoices(world: World): string[] {
  const choices = new Map<string, string>();
  for (const word of ["torch", "lantern", "moon", ...world.words.keys()]) {
    const kind = kindOf(world, word);
    if (
      word.length <= 24 &&
      !choices.has(kind.name) &&
      (has(kind, "glows") || has(kind, "hot")) &&
      !(has(kind, "hot") && has(kind, "brief"))
    )
      choices.set(kind.name, word);
    if (choices.size === 3) break;
  }
  return [...choices.values()];
}

export function firstLight(island: Island) {
  const held = island.held;
  if (held && bright(island, held)) return held;
  return island.things.find(
    (thing) => ["beach", "cove", "barrel", "bank"].includes(thing.where) && bright(island, thing),
  );
}

// Mark physical actions only while the player learns to pick up and put down.
export function waypoint(island: Island): { line: number } | { spot: "lamp" | "stream" } | null {
  const held = island.held;
  if (island.current === 1) {
    if (held) return bright(island, held) ? { spot: "lamp" } : null;
    const light = firstLight(island);
    return light ? { line: light.line } : null;
  }
  if (island.current !== 2) return null;
  if (island.bankBlocked) {
    const tree = island.at("bank").find((item) => kindOf(island.world, item.word).rooted);
    return tree ? { line: tree.line } : null;
  }
  if (held) return island.is(held, "heavy") ? { spot: "stream" } : null;
  const stone = island.at("bank").find((item) => island.is(item, "heavy"));
  return stone ? { line: stone.line } : null;
}

export const BEATS: Readonly<Record<number, Beat>> = {
  1: {
    at: { x: 14, y: 28 },
    intro: ["My lamp went out! Write something bright and the sea will bring it to us."],
    goal: "Light the lamp.",
    steps: [
      { text: "Open Things beside the island.", open: { label: "Open Things" } },
      {
        text: "Click New record, type torch in Word, then press Enter.",
        done: (island) => !!firstLight(island),
      },
      {
        text: "Click the light to pick it up. Arrow keys and E work too.",
        done: (island) => !!island.held && bright(island, island.held),
      },
      { text: "Click the lamp by the lighthouse door." },
    ],
    about: "Each record in the Things Collection becomes an object on the island.",
    hints: [
      "Choose a light, then open Things to make it real.",
      "In Things, click New record, type a bright Word, then press Enter.",
      "Carry your light to the lamp by the lighthouse door.",
    ],
    again: "Hey, my lamp went out again!",
    hintFrom: (island) => (firstLight(island) ? 2 : 0),
  },
  2: {
    at: { x: 21, y: 20 },
    intro: [
      "Last night's storm dropped a tree on the path. Lucky for us, it's just a record.",
      "Change its Word in Things, and boom: no more tree.",
    ],
    goal: "Clear the tree and cross the stream.",
    steps: [
      {
        text: "Click the fallen tree to open its record.",
        open: { label: "Open tree", record: LINES.tree },
      },
      {
        text: "Click the record title, change its Word to stone, then press Enter.",
        done: (island) => !island.bankBlocked,
      },
      {
        text: "Pick up the stone, then click the stream to make a crossing.",
        done: (island) => island.platforms.has("stream"),
      },
    ],
    about: "Edit a record once, and every app reading it updates right away.",
    hints: [
      "Click the tree to open its record. Or hover over it and press R.",
      "Change the tree's Word to something else. Next up: crossing the stream.",
      "Drop something heavy in the stream. It won't wash away, so you can walk across.",
    ],
    again: "Looks like the way north is blocked again.",
    hintFrom: (island) => (island.bankBlocked ? 0 : 2),
  },
  3: {
    at: { x: 34, y: 12 },
    intro: [
      "The workshop gate's locked, and that sneaky gull stashed my key on Gull Rock.",
      "We can't swim there, but the key's a record. What if it suddenly got heavy?",
    ],
    goal: "Get the key and unlock the workshop.",
    steps: [
      { text: "Open the key's record.", open: { label: "Open key", record: LINES.key } },
      {
        text: "Change its Word to something heavy so it breaks the nest and sinks.",
        done: (island) => !["nest", "ledge"].includes(island.line(LINES.key)?.where ?? "nest"),
        answer: "Change it to stone so it breaks the nest and sinks.",
      },
      {
        text: "Change its Word to something that floats so it drifts ashore.",
        done: (island) =>
          !["nest", "ledge", "bay", "bay-floor"].includes(island.line(LINES.key)?.where ?? "nest"),
        answer: "Change it to plank so it floats ashore.",
      },
      { text: "Change it back to key, carry it to the gate, and press E." },
    ],
    about: "Every edit is saved in order, so the island can play out each reaction.",
    hints: [
      "You can't walk out to Gull Rock, but you can edit the key from anywhere.",
      "Something heavy will break the nest. Then something that floats will drift ashore.",
      "Turn the key into stone, then into plank. Once it's on the beach, make it a key.",
    ],
    again: "The workshop gate's locked again. It needs its key.",
  },
  4: {
    at: { x: 36, y: 16 },
    intro: [
      "Wait, my compass just turned to ash! Was that you? Let's check.",
      "Good thing dohc tracks every edit in History, who made it, and how to undo it.",
    ],
    goal: "Restore the compass.",
    steps: [
      { text: "Open History for Things.", open: { label: "Open History", history: true } },
      { text: "Find where line 7 (the compass) became ash, and click Undo edit." },
    ],
    about: "History tracks every change to a Collection and who made it, with one-click undo.",
    hints: [
      "Things has a History that shows every edit and who made it.",
      "Open History beside Things and look for the island's own edit.",
      "Click Undo edit on the compass (line 7) to bring it back.",
    ],
    again: "Oh no, my compass is ash again!",
  },
  5: {
    at: { x: 25, y: 11 },
    intro: [
      "The stepping stones across the strait all sank. Shocking, right? Stones don't float.",
      "Good thing every word's physics live in world.json, right in this app's folder.",
      "Edit the rule, approve the change in dohc, and the island plays by your new physics.",
      "Or ask Tock, Wren's robot by the lighthouse, to have your agent edit it for you.",
    ],
    goal: "Make a way across the strait.",
    steps: [
      {
        text: "Open world.json in the island's folder.",
        open: { label: "Open world.json", file: "world.json" },
      },
      { text: 'Under stone, change "floats": false to true.' },
      { text: "Click Source changed · Review above the island, then Approve changes." },
    ],
    about: "Apps are just folders of files you own. Edit a file, approve it, and the app updates.",
    ask: `In Workshop Island's folder, open world.json and set "floats" to true under stone. Then I'll approve the change.`,
    hints: [
      "Every word's rules live in world.json. Edit a rule, then approve the change.",
      'In world.json, find stone and set "floats": true. Then approve above the island.',
      "Or add a new word that carries you across. There's a raft example at the top.",
    ],
    again: "Looks like our way across the strait is gone again.",
  },
  6: {
    at: { x: 25, y: 11 },
    intro: [
      "Now the beacon needs its lens and my compass. The lens sank to the strait floor.",
      "Watch out for the gull, though. It snatches shiny things right off open water.",
    ],
    goal: "Light and aim the beacon.",
    steps: [
      {
        text: "Change the lens's Word so it floats up off the strait floor.",
        open: { label: "Open lens", record: LINES.lens },
        done: (island) => island.line(LINES.lens)?.where.startsWith("strait-floor") === false,
        answer: "Change it to plank so it floats to the islet, then change it back to lens.",
      },
      {
        text: "Turn it back into lens, carry it to the beacon, and press E.",
        open: { label: "Open lens", record: LINES.lens },
        done: (island) => island.beacon.lit,
      },
      {
        text: "Bring the compass to the beacon without the gull snatching it.",
        open: { label: "Open compass", record: LINES.compass },
        done: (island) => island.beacon.aimed,
        answer:
          "Change it to plank, toss it into the strait so it floats over, then change it back to compass.",
      },
    ],
    about: "A record keeps its Line number when its Word changes, so the island tracks its lens.",
    hints: [
      "The lens is on the strait floor by the wreck. Heavy glass sinks.",
      "The gull grabs anything shiny over open water, even right out of your hands.",
      "Disguise shiny things as something dull to cross, or distract the gull with food.",
    ],
    hintFrom: (island) => (island.beacon.lit ? 1 : 0),
    again: "Hey, the beacon's missing a piece again.",
  },
  7: {
    at: { x: 31, y: 4 },
    intro: [
      "The beacon's aimed home! We'd see the way at sunrise, except sunrise is hours away.",
      "Wait a second... the sky is a record too, isn't it?",
    ],
    goal: "Bring up the sun.",
    steps: [
      {
        text: "Open the sky's record (line 6).",
        open: { label: "Open sky", record: LINES.sky },
      },
      { text: "Change its Word to bring up the sun.", answer: "Change moon to sun." },
    ],
    about: "An app is only as fixed as its data. Even the sky here is just a record.",
    hints: [
      "The beacon needs daylight to clear the fog.",
      "Just like everything else on the island, the sky is a record in Things.",
      "Open line 6 in Things and change moon to sun.",
    ],
    again: "",
  },
  8: {
    at: { x: 31, y: 4 },
    intro: [
      "Morning! And there's home: the rest of dohc, right in your sidebar.",
      "This whole island is a folder on your computer. It's all yours, so come back anytime!",
    ],
    goal: "",
    steps: [],
    hints: [
      "The island's yours now! Write whatever you want. Even rewrite me. Well... maybe not me.",
    ],
    again: "",
  },
};

// The steps the island shows done, one bit each, so one done out of order still shows ticked.
export const doneSteps = (beat: Beat, island: Island) =>
  beat.steps.reduce((bits, step, index) => (step.done?.(island) ? bits | (1 << index) : bits), 0);

// The step to do next: the first one not done. A step the island can't see is done once its button is pressed
// (opened is the last such step's index) or a later step is done.
export function stepOf(beat: Beat, island: Island, opened = -1): number {
  const shown = beat.steps.map((step) => step.done?.(island));
  for (let index = 0; index < shown.length; index++) {
    const pressed = !!beat.steps[index]!.open && index <= opened;
    if (!(shown[index] ?? (pressed || shown.slice(index + 1).some(Boolean)))) return index;
  }
  return Math.max(shown.length - 1, 0);
}

// After morning, the bottles. Lines follow MESSAGES in bottles.ts, one entry per bottle.
export const BOTTLE_ARRIVES: readonly string[] = [
  "Hey, something's bobbing out past the rocks! Looks like a bottle.",
  "Add bottle to Things, and the tide will bring it ashore.",
];

export interface BottleLines {
  readonly read: string;
  // The law it turns on, for its card.
  readonly law: string;
  readonly hints: readonly string[];
  readonly solved: string;
  // A bottle solved by changing world.json: its answer behind Hint, and the job Tock can pass to the owner's agent.
  readonly tock?: { readonly answer: string; readonly ask: string };
}

// The board in the workshop: the laws, as the keeper chalked them up.
export const BOARD: readonly string[] = [
  "Island rules: Heavy things sink unless they float. Floating things follow the current.",
  "Heavy things stay put in the stream. Everything else washes down to the cove.",
  "Fire burns flammable things next to it. Water puts fire out. Embers only last in the hearth.",
  "The gull grabs food and shiny things off open water. Once fed, it ignores shiny things.",
  "Wind on Gull Rock: flying things blow to the beach, and heavy things fall into the bay.",
];

export const BOTTLES: readonly BottleLines[] = [
  {
    read: "Gull Rock? Nobody's ever put a light up on Gull Rock.",
    law: BOARD[3]!,
    hints: [
      "You can't throw a light that far, but the gull sure can fly.",
      "Toss the gull something it'll grab, like something shiny or tasty. Then change its Word!",
    ],
    solved: "A light on Gull Rock! That gull's living like royalty now.",
  },
  {
    read: "Under the water, huh? Good thing gulls don't dive.",
    law: "Heavy things sink. The gull grabs shiny things off the water, but it won't dive.",
    hints: [
      "Light shiny things get snatched by the gull. Heavy ones sink straight down.",
      "Try something both heavy and shiny, like a bell or a lens.",
    ],
    solved: "Right to the bottom! The gull's circling, completely baffled.",
  },
  {
    read: "A bell on Gull Rock? Bells are heavy, and that rock's steep.",
    law: BOARD[4]!,
    hints: [
      "Heavy things slide right off Gull Rock. That's just how the rules work.",
      "Rules live in world.json. Remove heavy from bell, then approve the change.",
      "A fed gull ignores bells, but it still grabs food. Send up food, then turn it into a bell.",
    ],
    solved: "Hear that? Rings all the way back to the workshop!",
    tock: {
      answer:
        'Remove "heavy" from bell in world.json and approve. A sunk bell rises to a hungry gull.',
      ask: `In Workshop Island's folder, open world.json and remove "heavy" from bell. Then I'll approve the change.`,
    },
  },
  {
    read: "Fire on the rock AND dinner for the gull? It's going to be spoiled rotten.",
    law: "Fire burns flammable things next to it. The gull grabs food off open water.",
    hints: [
      "Send something up to Gull Rock first, then light it up.",
      "Careful: bread burns next to fire. Try food that doesn't burn!",
      "A hungry gull takes shiny things, and a fed one still takes food. Turn one of them into fire.",
    ],
    solved: "A cozy fire and a fish. Honestly, that gull lives better than I do.",
  },
  {
    read: "Send this bottle back? Wait, back to who?",
    law: BOARD[3]!,
    hints: [
      "Remember, this bottle is a record in Things too!",
      "Turn the bottle into something the gull will fetch. It's fed, so try food.",
      "Once it's up on Gull Rock, turn it back into bottle, or hit Undo edit in History.",
    ],
    solved: "Wait a minute... it was the gull writing to us the whole time?!",
  },
];

export const BOTTLES_DONE = "That's the last bottle. Guess the gull finally ran out of paper!";
export const BOTTLE_STALE = "That was already up there before the bottle opened. Bring a new one!";
export const BOTTLE_SELF = "Haha, the bottle solved its own riddle! Just empty glass now.";
export const BOTTLE_WAITING =
  "There's a bottle bobbing offshore! Add bottle to Things to wash it in.";

// Tock, Wren's robot, passes jobs the island writes to the owner's agent. Nothing about it is stored, so it dozes
// again after each load until it's woken.
export const TOCK_MEET = "That's Tock, Wren's little robot. It hasn't switched on in ages.";
export const TOCK_AWAKE: readonly string[] = [
  "Whoa, it woke up!",
  "Whenever there's a job for your agent, you'll see an Ask Tock button.",
];
export const TOCK_SENT = "Tock's on it! Your agent's chat is open beside the island.";
export const TOCK_BUSY = "Tock's still sending the last request. Give it a second!";
export const TOCK_NOT_NOW = "No worries, you can do everything here by hand too.";
export const TOCK_AWAY = "Tock can't reach an agent from here, but everything still works by hand.";
export const TOCK_COPIED =
  "Tock can't reach an agent here, so I copied the request for you to paste.";
// The morning card's job: the agent asks first, so nothing open-ended starts on a press.
export const BUILD_REQUEST =
  "Ask me what I do every week, then build a small app for it in a new folder here.";

// After the bottles, crates, packed by Wren, who kept the light before the keeper. Each one kept leaves a piece of
// Wren's chart on the lighthouse, and the pieces tell why the maps burn and where Wren went. Lines follow CRATES in
// crates.ts, one entry per crate.
type Pieces = readonly (Thing | undefined)[];
// Whether Wren's helper repacked the open crate, as its row records it, so a reload knows too.
export const repacked = (open: Opened) => !!CRATES[open.crate - 1]!.packed && open.helped;
// A chapter three crate's first hint speaks of it as it opened: once a piece has moved or changed, H skips it.
export function hintsFor(
  crate: number,
  pieces: Pieces,
  island: Island,
  helped = true,
): readonly string[] {
  const { hints } = CRATE_LINES[crate - 1]!;
  const all = typeof hints === "function" ? hints(island, pieces, helped) : hints;
  const packed = CRATES[crate - 1]!.pieces;
  const moved = pieces.some((piece, index) => !piece || !untouched(island, piece, packed[index]));
  // A crate its helper repacked has moved before anyone touched it.
  return crate > 2 * CHAPTER && moved && !CRATES[crate - 1]!.packed ? all.slice(1) : all;
}
// H in an open crate: what the table shows, then the next hint, skipping none but a first one a moved piece made stale.
// In chapter three a line already heard gives way. Steps are said in turn, and the last one again once all are heard.
// Chapter four's way back is a step too, so H never falls back to a plan for pieces that have moved on, and once the
// piece the lid meant has been named, the way back comes next.
export function crateHint(open: Opened, island: Island, ui: { hint: number; told: Set<string> }) {
  const pieces = open.pieces.map((line) => island.line(line));
  const helped = repacked(open);
  const { stuck } = CRATE_LINES[open.crate - 1]!;
  const back = stuck?.(pieces, island, helped);
  const four = open.crate > 3 * CHAPTER;
  const way = four && typeof back === "string" ? [back] : back;
  const own = meant(open.crate, pieces, island);
  const said = own && !(four && way && ui.told.has(own)) ? own : way;
  const steps = typeof said !== "string" && !!said;
  const shows =
    typeof said === "string" || !said
      ? said
      : (said.find((line) => !ui.told.has(line)) ?? said[said.length - 1]);
  const hints = hintsFor(open.crate, pieces, island, helped);
  const skipped = hintsFor(open.crate, [], island, helped).length - hints.length;
  const next = Math.max(ui.hint, skipped);
  const fresh = shows && (open.crate <= 2 * CHAPTER || steps || !ui.told.has(shows));
  if (!fresh) ui.hint = next + 1;
  const text = fresh ? shows : hints[Math.min(next - skipped, hints.length - 1)]!;
  ui.told.add(text);
  return text;
}
export interface CrateLines {
  // Said as it opens, of the island as it opens.
  readonly read: string | ((island: Island) => string);
  // Helped is whether Wren's helper repacked it (see repacked), for lines that name the helper's History rows.
  readonly hints:
    | readonly string[]
    | ((island: Island, pieces: Pieces, helped: boolean) => readonly string[]);
  // Said once it's kept, with where its piece ended up, like "the beach".
  readonly solved: (where: string) => string | readonly string[];
  // What its piece of the chart shows.
  readonly chart: string;
  // A hint that reads the island, said ahead of the others while it applies. As steps: where to look, the rule, the answer.
  readonly stuck?: (
    pieces: Pieces,
    island: Island,
    helped: boolean,
  ) => string | readonly string[] | null;
  // Why a tempting move went wrong, said once, as soon as the island shows it. H says stuck instead: how to come back.
  // Laws are the ones that acted on its pieces since your last change.
  readonly wrong?: (
    pieces: Pieces,
    island: Island,
    laws: ReadonlySet<string> | undefined,
    helped: boolean,
  ) => string | null;
  // Its plan burns embers on purpose, so its embers go out without a warning.
  readonly embers?: boolean;
}

const PLACE_NAMES: Readonly<Record<string, string>> = {
  "north-shore": "the north shore",
  "islet-shore": "the islet's shore",
};
export const placeName = (where: string) => PLACE_NAMES[where] ?? `the ${where}`;
const lying = (where: string) => (where === "pack" ? "you're holding" : `on ${placeName(where)}`);

// A crate that came for work says so first.
export const crateArrives = (where: string, by = "Looks like someone packed it.") =>
  `A crate washed up on ${placeName(where)}! ${by} Pick it up, and glowing rings show where it opens.`;
export const CRATE_LAND =
  "Set it down inside any glowing ring (by the barrel, lamp, beacon, or workshop) to open it.";
export const CRATE_FORFEIT =
  "No problem: something moved directly, or world.json changed, so par is off for this crate. It still counts.";
// Said after each chapter's last keep, before the view turns west.
export const CHAPTER_DONE = [
  "That's the last crate for now! Look west of Gull Rock, just like Wren wrote.",
  "That finishes sheet two! Look west, that distant light is blinking back.",
  "Sheet three complete! Look west past Gull Rock.",
  "That's the fourth and final sheet! Look over at the beacon.",
];
// H, once a chapter's crates are kept: Wren's last words, and the light they point at. Then Wren's reply.
export const WREN_LAST = [
  [
    `Wren's letter says: "Found another island west of the rock. Next tide I'll send what I find."`,
    "Look! Out west of Gull Rock, there's a light!",
  ],
  [
    "That west light is blinking back at Gull Rock: short, long, long, then dark.",
    "That's Morse code for W! Wren's reply! And look below it, a tiny light moving on the water.",
  ],
  [
    "That second light west of Gull Rock is a lantern on a mast!",
    "It's a boat! Wren's map on Gull Rock shows it the way: around the rock, then straight to the beacon.",
  ],
  [
    "There's the lantern on the mast, sailing around the north side right toward the beacon.",
    "Wren's coming ashore right under the beacon light! You solved every single crate.",
  ],
];
// From crate 7, crates come for work: the card and H say why none has come yet, and the keeper says what brought one.
export const workWaits = (crate: number, on: boolean): readonly string[] =>
  on
    ? [
        `Crate ${crate} washes up the morning after you finish work in this workspace.`,
        "Write a couple paragraphs on a page, or approve an app.",
      ]
    : [
        "The island can't see your workspace activity yet.",
        `Turn on Work summary, and crate ${crate} arrives the morning after you work here.`,
      ];
export const WORK_HANDOVER = [
  "Wren's next crate rides in on the morning tide.",
  "Finish a bit of work in this workspace today, and it'll be on the beach tomorrow!",
];
// Work already waiting when chapter one ends.
export const WORK_READY = [
  "Nice, your workspace activity already brought Wren's next crate!",
  "Close the chart and it'll wash right up on the beach.",
];
export const WORK_ELSEWHERE = [
  "That switch is in the desktop app.",
  "Open Workshop Island in its own tab there and turn on Work summary.",
];
export const broughtBy = ({ kind, by, first }: WorkArrival) =>
  `${kind === "page" ? (by === "agent" ? "A page your agent wrote" : "A page you wrote") : by === "agent" ? "An app your agent approved" : "An app you approved"} brought this crate in.${first ? " First time!" : ""}`;
const SHEETS = [
  ["first", "The last piece points west of Gull Rock."],
  ["second", "A line runs from Gull Rock to the west light."],
  ["third", "A boat's route curves around Gull Rock to the beacon."],
  ["fourth", "Wren's boat is moored right at the beacon!"],
] as const;
export const chartRead = (pieces: number) => {
  const sheet = Math.max(Math.ceil(pieces / CHAPTER) - 1, 0);
  const name = sheet ? `Wren's ${SHEETS[sheet]![0]} sheet` : "Wren's chart";
  const on = pieces - sheet * CHAPTER;
  if (on >= CHAPTER) return `${name}, all put together! ${SHEETS[sheet]![1]}`;
  return `${name}${sheet ? `, pinned over the ${SHEETS[sheet - 1]![0]} sheet` : ""}. ${on} of ${CHAPTER} pieces found.`;
};

// What H says first when a missing stone has cut the visitor off from home: Things can bring another.
export function cutOff(island: Island): string | null {
  const platforms = island.platforms;
  // Holding the stone, you only need to put it back; otherwise a new one washes up by you.
  const fix = island.at("pack").some((thing) => island.is(thing, "heavy"))
    ? "Put what you're carrying back"
    : "Add a stone in Things (it'll wash up by you) and put it";
  if (
    island.region === "islet" &&
    !STRAIT.every((spot) => platforms.has(spot)) &&
    !island.carrierExists
  )
    return `The causeway's missing a stone, and you're stranded on the islet! ${fix} in the strait.`;
  if (island.region !== "south" && !platforms.has("stream"))
    return `The stream crossing's missing its stone! ${fix} in the stream.`;
  return null;
}

const named = (island: Island, thing: Thing | undefined) =>
  thing ? kindOf(island.world, thing.word).name : "";
// Crate 1's map, out of the nest but written into something else, the way the key got out.
const mapChanged = (island: Island, map: Thing | undefined) =>
  !!map && map.where !== "nest" && named(island, map) !== "map";
// Anything hot on the ledge is Gull Rock's fire, and anything tasty there has fed the gull.
const rockLit = (island: Island) => island.at("ledge").some((thing) => island.is(thing, "hot"));
const gullFed = (island: Island) => island.at("ledge").some((thing) => island.is(thing, "tasty"));
// A piece still what it was packed as, where it was packed: the hints speak for it.
type Packed = readonly unknown[];
const untouched = (island: Island, piece: Thing, packed?: Packed) =>
  !!packed && piece.where === packed[1] && named(island, piece) === packed[0];
// Off Gull Rock, out of reach: past a lit fire it can only fall, and with the fire out it can fly.
// Where stones float, a stone off Gull Rock comes up in reach; elsewhere it takes an anchor and a plank.
const stoneFloats = (island: Island) => has(kindOf(island.world, "stone"), "floats");
const offRock = (island: Island, word: string) =>
  !rockLit(island)
    ? `The ${word}'s stuck on Gull Rock, and the fire's out. Change it to feather so it flies to the beach.`
    : `The ${word}'s stuck on Gull Rock. Change it to ${stoneFloats(island) ? "stone so it drops into the bay and floats" : "anchor so it drops into the bay"}.`;

const afloat = (word: string) => `The ${word}'s floating in the bay where you can reach it.`;
// A way home for a piece a trap left out of reach, in its crate's words: what it's called now, and what it
// should come home as. What the sea sends up to Gull Rock rises as a plank first.
function wayHome(island: Island, piece: Thing | undefined, want: string, packed?: Packed) {
  if (!piece || untouched(island, piece, packed)) return null;
  const word = named(island, piece);
  const kind = kindOf(island.world, want);
  const up = has(kind, "tasty") || (has(kind, "shiny") && !gullFed(island));
  const rise = up
    ? `plank so it floats up and drifts ashore, then to ${want}`
    : `${want} so it floats up and drifts ashore`;
  if (piece.where === "ledge")
    return `${offRock(island, word)} Then ${!rockLit(island) ? `change it to ${want}` : stoneFloats(island) ? `carry it to the beach and change it to ${want}` : `change it to ${rise}`}.`;
  if (isFloor(piece.where))
    return `The ${word}'s down on the ${piece.where === "bay-floor" ? "bay" : "strait"} floor. Change it to ${rise}.`;
  if (isShore(piece.where))
    return word !== want ? `It's on the shore. Change the ${word} to ${want}.` : null;
  const then = word === want ? "" : `, then change it to ${want}`;
  if (piece.where === "bay") return `${afloat(word)} Pick it up, drop it on the sand${then}.`;
  if (piece.where === "pack") return `Drop the ${word} on the sand${then}.`;
  return (LAND as readonly string[]).includes(piece.where)
    ? `"Home" means the shore. Carry the ${word} down onto the sand${then}.`
    : null;
}

const OLD_ANCHOR = "the old anchor on the bay floor to map so it floats home.";
const BACK_TO_STRAIT =
  "Change it to plank so it floats up. Carry it to the north shore, change it to lens, and toss it into the strait.";
function toStrait(island: Island, piece: Thing | undefined, packed?: Packed) {
  if (!piece || untouched(island, piece, packed)) return null;
  const word = named(island, piece);
  if (piece.where.startsWith("strait-floor"))
    return word === "lens" ? null : `It's on the strait floor. Change the ${word} to lens.`;
  if (piece.where === "bay-floor") return BACK_TO_STRAIT;
  if (piece.where === "ledge") return offRock(island, word);
  if (piece.where === "nest" || piece.where.startsWith("strait")) return null;
  const take =
    word === "lens"
      ? "Toss the lens into the strait from the north shore."
      : "Carry it to the north shore, change it to lens, and toss it into the strait.";
  return piece.where === "bay" ? `${afloat(word)} ${take}` : take;
}
// A lens written in the nest breaks it, and doesn't float.
const lensDown = (island: Island, lens: Thing | undefined, nest: Thing | undefined) =>
  lens?.where === "bay-floor" && named(island, lens) === "lens"
    ? named(island, nest) === "sticks"
      ? "Down to the bay floor, and the nest broke into sticks! A lens is heavy, so it cracked the nest and doesn't float."
      : "Down to the bay floor! A lens is shiny, but it's heavy too."
    : null;

// Crate 23's gull ate before it was paid: a coin came home, and none is on Gull Rock.
function fedTooSoon(island: Island, [first, crab, second]: Pieces) {
  const coins = [first, second].filter((piece) => named(island, piece) === "coin");
  return (
    crab?.where === "ledge" &&
    named(island, crab) === "fish" &&
    !coins.some((coin) => coin!.where === "ledge") &&
    coins.some((coin) => isShore(coin!.where))
  );
}
// A chapter three goal entry met by a piece its lid doesn't mean: the keeper names the one it does, by its line.
export function meant(crate: number, pieces: Pieces, island: Island): string | null {
  const packed = CRATES[crate - 1]!;
  if (crate <= 2 * CHAPTER) return null;
  for (const [index, name, area] of packed.goal) {
    const places = AREAS[area];
    const fits = (thing: Thing | undefined) =>
      named(island, thing) === name && (!places || places.includes(thing!.where));
    if (pieces.some((thing, piece) => alike(packed, piece, index) && fits(thing))) continue;
    const other = pieces.findIndex(fits);
    // A piece still as it was packed is one the lid named itself.
    if (other < 0 || untouched(island, pieces[other]!, packed.pieces[other])) continue;
    const was = name === "embers" ? "Those embers were" : `That ${name} was`;
    return `${was} originally the ${packed.pieces[other]![0]}. This crate expects line ${pieces[index]?.line} to be the ${name}.`;
  }
  return null;
}
// Why an open crate went wrong as a step leaves it: the piece its lid meant, its own line, or what the fire burned.
export function causeOf(out: Opened, island: Island, laws: Set<string>, write: Write, was: string) {
  const pieces = out.pieces.map((line) => island.line(line));
  const { wrong } = CRATE_LINES[out.crate - 1]!;
  const helped = repacked(out);
  const own = meant(out.crate, pieces, island) ?? wrong?.(pieces, island, laws, helped) ?? null;
  if (write.law !== "fire" || pieces[out.pieces.indexOf(write.line)]?.where !== "ledge") return own;
  const word = kindOf(island.world, was).name;
  const packed = CRATES[out.crate - 1]!.pieces[out.pieces.indexOf(write.line)]![0];
  const burned = `The ${word} went up in smoke next to Gull Rock's fire. Anything flammable turns to ash up there!`;
  return word !== packed ? burned : (own ?? burned);
}
export const CRATE_LINES: readonly CrateLines[] = [
  {
    read: "A map inside a nest, right where my key used to be. Who packs a whole nest?",
    hints: [
      "Take a look at what's holding the map up there.",
      "Nothing falls out of the nest while there's still a nest.",
      "No nest, no perch! Change the nest into something else.",
    ],
    stuck: ([, map], island) =>
      mapChanged(island, map) ? "Turn it back into a map. Maps float right back to shore!" : null,
    wrong: ([, map], island) =>
      mapChanged(island, map)
        ? "It's out, alright, but it's not a map anymore! You only needed to remove the nest."
        : null,
    solved: (where) => `Map's on ${where}! Wait, that's a corner of a sea chart, signed W.`,
    chart: "A chart corner showing this island, signed W.",
  },
  {
    read: "A coin on Gull Rock, and a W on the lid. Wind won't budge a coin, and the gull's already full.",
    hints: [
      "Think about what the wind on Gull Rock does to different things.",
      "Heavy things tumble off Gull Rock into the bay.",
      "Make it heavy so it drops, then turn it back into a coin so it floats ashore.",
    ],
    stuck: ([coin], island) =>
      coin?.where === "bay-floor"
        ? "It's on the bay floor! Turn it into something lighter so it rises."
        : coin?.where === "ledge" && named(island, coin) === "ash"
          ? "Change the ash to something heavy so it drops off Gull Rock into the bay."
          : null,
    wrong: ([coin], island) =>
      coin?.where === "ledge" && named(island, coin) === "ash" && rockLit(island)
        ? "Poof, ash! On Gull Rock, the fire catches flammable things before the wind can blow them."
        : null,
    solved: (where) => [
      `Coin's on ${where}, with a chart piece tucked under it in Wren's handwriting!`,
      "Wren kept this lighthouse before me.",
    ],
    chart: "The strait with depth marks Wren measured by hand.",
  },
  {
    read: `Two maps and a coin in a nest, plus a note from Wren: "Burn the maps."`,
    embers: true,
    hints: [
      "Look closely at what the maps are sitting in.",
      "Fire burns anything flammable next to it, including nests!",
      "One edit can light the whole pile. Try turning a map into embers.",
    ],
    solved: (where) => [
      `Ash up top, and the coin's on ${where}! Here's the back of Wren's note:`,
      "Maps bring crowds, and crowds ruin a quiet island. So Wren burns them.",
    ],
    chart: `The workshop coast, with a margin note: "Maps bring the wrong crowd."`,
  },
  {
    read: `A coin and a note: "Pay the gull." Up on Gull Rock, and we can't reach it by hand.`,
    hints: [
      "Check what the gull's snacking on up there.",
      "The gull grabs shiny things off the water, but only when it's hungry!",
      "Change the gull's fish on Gull Rock to something else, then toss the coin in the water.",
    ],
    solved: (where) => [
      `Coin's on ${where}! The gull dropped a chart piece in return: the sea past the islet.`,
      "Careful now, the gull's hungry again. Watch your shiny things!",
    ],
    chart: `The sea past the islet, with a little X marked east: "Here."`,
  },
  {
    read: `A plank in the hearth and a map on the shelf. Wren's note says: "Bank the hearth for the night."`,
    hints: [
      "Think about what happens when fire or embers are inside the workshop.",
      "You want embers in the hearth, so check if the gate is open.",
      "An open gate lets in a draft! Take the key off the gate before making embers.",
    ],
    stuck: ([plank, map], island) =>
      named(island, map) === "ash" || plank?.where === "shelf"
        ? "The draft blew them onto the shelf! Take the key off the gate to stop the wind."
        : null,
    solved: (where) =>
      `Embers glowing in ${where}, just how Wren left them every night. And the map's a chart piece of Gull Rock!`,
    chart: "Gull Rock and the bay, mapped out in Wren's ink.",
  },
  {
    read: "A letter, a nest, and a map, in that order. The letter's sealed with a W!",
    hints: [
      "Check their Line numbers in Things.",
      "Fire always burns the lowest Line number first. Which one is lowest here?",
      "Get the letter out of the nest before lighting anything! Your lighthouse lamp is still lit.",
    ],
    stuck: ([letter], island) =>
      named(island, letter) === "ash"
        ? "Oops, the letter went first! Fire always targets the lowest Line number."
        : null,
    solved: (where) => [
      `Letter's on ${where}! It reads: "Found another island west of the rock.`,
      `Next tide I'll send what I find. -W"`,
    ],
    chart: "A second island sketched out west of Gull Rock.",
  },
  // Chapter two: the second sheet, the passage west. Each first idea is a law that worked in chapter one.
  {
    read: `A letter in a nest, sealed W. Wren's note: "The gull worked hard on that nest. Keep it intact!"`,
    hints: [
      "Look at what's keeping the letter up on the rock.",
      "Any Word you change can be changed right back, even a nest!",
    ],
    stuck: ([letter, nest], island) => {
      if (!nest || nest.where === "nest" || named(island, nest) === "nest") return null;
      const [made, sent] = [named(island, nest), named(island, letter)];
      if (sent === "map") return "Now change it back to nest!";
      return made === sent
        ? `Change one ${made} back to nest, and the other back to letter. Letters float ashore!`
        : `Change the ${made} back to nest, and the ${sent} back to letter. Letters float ashore!`;
    },
    wrong: ([, nest], island) =>
      named(island, nest) === "sticks"
        ? "Sticks, not a nest! Something heavy inside breaks a nest apart."
        : nest && nest.where !== "nest" && named(island, nest) === "ash"
          ? "That's ash, not a nest!"
          : null,
    solved: (where) => [
      `Letter's on ${where}, and the nest is safe! Inside the letter: another chart piece.`,
      "Sheet two! Wren's mapping way further out now.",
    ],
    chart: "Gull Rock viewed from the west, with its fire glowing.",
  },
  {
    read: `Two coins and a fish in a nest. Wren's note: "One coin for the gull, one for me."`,
    hints: [
      "Check their Line numbers. The lowest line drops first.",
      "A hungry gull grabs every shiny thing. Hold one coin underwater until the fish feeds the gull.",
    ],
    stuck: ([coin, other, fish]) =>
      fish?.where !== "ledge"
        ? null
        : coin?.where === "ledge" && other?.where === "ledge"
          ? "The gull's full now. Turn one coin into something heavy so it drops to the bay, then turn it back."
          : [coin, other].some((each) => each?.where === "bay-floor")
            ? "The gull's full now. Turn it back into a coin and it'll float ashore."
            : null,
    wrong: ([coin, other]) =>
      coin?.where === "ledge" && other?.where === "ledge"
        ? "Both coins went up to Gull Rock! The lowest line dropped first while the gull was still hungry."
        : null,
    solved: (where) => `One coin on ${where}, one for the gull. It traded us another chart piece!`,
    chart: "Deep water west of the rock where Wren's depth marks run out.",
  },
  {
    read: `Two coins and bread in a nest. Wren's note: "One coin for the gull, one for me, plus bread for the gull."`,
    embers: true,
    hints: [
      "Think about what's waiting next to the bread up on Gull Rock.",
      "Bread catches fire up there, so it won't feed the gull. Get a coin ashore without the water lifting it.",
      "Embers can light the nest! Whatever you turned into embers will wash home as ash.",
    ],
    stuck: ([coin, other, bread], island) => {
      const coins = [coin, other];
      const fed = gullFed(island);
      const away = coins.find(
        (each) => each && isShore(each.where) && named(island, each) !== "coin",
      );
      if (away && coins.some((each) => each?.where === "ledge"))
        return "It made it ashore. Change it back to coin.";
      if (fed || !coins.some((each) => each?.where === "ledge")) return null;
      const held = coins.find((each) => each?.where === "bay-floor");
      const food =
        bread?.where === "ledge"
          ? "Turn the bread's ash up there into a fish"
          : "Feed the gull something that won't catch fire";
      return held
        ? `The gull's still hungry. ${food}, then turn the coin back into coin.`
        : `Both coins are up there and the gull's still hungry! ${food}, then drop one coin into the bay as something heavy and turn it back.`;
    },
    wrong: ([, , bread], island) =>
      bread?.where === "ledge" && named(island, bread) === "ash" && rockLit(island)
        ? "Ash on Gull Rock! Bread catches fire next to the flame, so the gull is still hungry."
        : null,
    solved: (where) => `One coin on ${where}, one with the gull. Another chart piece in trade!`,
    chart: "A half-hidden reef, with Wren's route winding around it.",
  },
  {
    read: `A coin and a fish in the nest, plus another fish on Gull Rock. Wren's note: "Pay the gull."`,
    hints: [
      "Look at the gull. It's busy eating!",
      "A full gull ignores shiny things. Make it hungry before the coin falls out.",
    ],
    stuck: ([coin], island) => {
      if (!coin || named(island, coin) !== "coin") return null;
      const fed = gullFed(island);
      if (isShore(coin.where) || coin.where === "pack")
        return fed
          ? "The gull needs to be hungry. Change every fish on Gull Rock to something else, then toss the coin in."
          : "The gull's hungry now! Toss the coin into the water.";
      return !fed && coin.where === "nest"
        ? "The gull's hungry now! Get the coin out of the nest."
        : null;
    },
    wrong: ([coin], island) =>
      coin && isShore(coin.where) && named(island, coin) === "coin" && gullFed(island)
        ? "The coin floated ashore! The gull's full right now, so it ignored anything shiny."
        : null,
    solved: (where) => `Coin's on ${where} with the gull, and it paid up with a chart piece!`,
    chart: "The near shore of the west island, with a landing spot circled.",
  },
  {
    read: `An anchor on the bay floor. Wren's note: "Leave a lens on the strait floor by the wreck for me."`,
    hints: ["Look underwater in the bay. The anchor's down on the floor.", BACK_TO_STRAIT],
    stuck: ([piece], island) => toStrait(island, piece, ["anchor", "bay-floor"]),
    wrong: ([piece], island) => lensDown(island, piece, undefined),
    solved: () =>
      "The lens is shining up from the strait floor! There was a chart piece tucked under the anchor.",
    chart: "The open sea between the islands, with a dotted line from Gull Rock.",
  },
  {
    read: `A torch by the barrel, and a fish for the gull. Wren's note: "Send up the signal torch. I'm watching!"`,
    hints: [
      "Check the gull: it's already full.",
      "A full gull ignores shiny things, but it'll still grab food off the water!",
    ],
    stuck: ([torch], island) =>
      torch?.where === "ledge" && named(island, torch) !== "fire"
        ? "It made it up to Gull Rock! Now light it up."
        : torch && isShore(torch.where) && named(island, torch) !== "fire"
          ? "Even a full gull grabs food off the water. Send it up as food, then turn it into fire!"
          : null,
    wrong: ([torch], island) =>
      torch && isShore(torch.where) && island.is(torch, "shiny")
        ? "Washed right back to shore! The gull's full, so it ignores shiny things."
        : null,
    solved: () =>
      "The signal torch is blazing on Gull Rock! The last chart piece was wrapped right around it.",
    chart: "The west island's light, connected to Gull Rock by Wren's ink line.",
  },
  // Chapter three: the third sheet, a boat's way in, on one night's tide: what each crate leaves lasts that long.
  {
    read: `An anchor on the bay floor. Wren's note: "A boat's coming tonight and the crew will be hungry. Bring me a fish!"`,
    hints: [
      "Look down in the bay. The anchor's resting on the floor.",
      "Think about where the water carries food.",
      "Food rising from the bay gets snatched up to Gull Rock! Raise it as something else first, then turn it into fish on the beach.",
    ],
    stuck: ([piece], island) => wayHome(island, piece, "fish", ["anchor", "bay-floor"]),
    wrong: ([piece], island) =>
      piece?.where === "ledge" && named(island, piece) === "fish"
        ? "Straight up to Gull Rock! It rose as a fish, and the gull grabs food right off the water."
        : null,
    solved: (where) =>
      `A fresh fish on ${where} for the crew! There was a chart piece tied to the anchor.`,
    chart: "The west coast of our beacon island, drawn from out at sea.",
  },
  {
    read: `A map in a nest. Wren's note: "The boat's feeling its way through the strait tonight. Sink the map there as a lens to catch its light."`,
    embers: true,
    hints: (_, [map]) => [
      "Check what's holding the map up, and remember what heavy things do to a nest.",
      "Something heavy breaks the nest and drops into the bay. Turn the map into a lens at the strait, not up in the nest!",
      map?.where === "nest"
        ? "Change the nest into something else so the map drops out."
        : `A lens sinks wherever you put it. Bring line ${map?.line} to the north shore, change it to lens in hand, and toss it in the strait.`,
    ],
    stuck: ([map], island) => toStrait(island, map, ["map", "nest"]),
    wrong: ([map, nest], island) => lensDown(island, map, nest),
    solved: () =>
      "The lens is gleaming down in the strait for tonight's boat! A chart piece was folded inside the map.",
    chart: "A bold sailing route curving south of Gull Rock.",
  },
  {
    read: `A coin, bread, and a compass in a nest. Wren's note: "Pay the gull, and keep the compass safe for the crew."`,
    embers: true,
    hints: (island, [, bread, compass]) => [
      "Check the order they'll fall: coin, bread, compass. And look at Gull Rock's fire!",
      named(island, bread) === "ash"
        ? `The bread's ash now, and line ${bread?.line} works just as well as line ${compass?.line}: bring either ashore as a compass.`
        : "Bread would feed the gull between the coin and compass, except bread catches fire up there! Use food that doesn't burn.",
      "A hungry gull takes the coin. Once it's full after that, it'll let the compass float safely ashore.",
    ],
    stuck: ([coin, bread, compass], island) => {
      const home = [bread, compass].some(
        (piece) => piece && isShore(piece.where) && named(island, piece) === "compass",
      );
      // Either ash will do: H names a compass in reach first, then anything in reach, afloat, sunk, then up.
      const far = (piece?: Thing) =>
        ["bay", "bay-floor", "ledge", "nest", undefined].indexOf(piece?.where) + 1 ||
        (named(island, piece) === "compass" ? -1 : 0);
      const near = far(bread) < far(compass) ? bread : compass;
      if (!home)
        return wayHome(island, near, "compass", [near === bread ? "bread" : "compass", "nest"]);
      if (!coin || coin.where === "ledge") return null;
      if (!isShore(coin.where) && coin.where !== "pack")
        return wayHome(island, coin, "coin", ["coin", "nest"]);
      return gullFed(island)
        ? "The compass is safe ashore! The gull's full, so change its food on Gull Rock, then toss the coin in."
        : "The compass is safe ashore! Toss the coin in the water for the hungry gull.";
    },
    wrong: ([coin, bread, compass], island) =>
      coin?.where === "ledge" &&
      [bread, compass].every(
        (piece) => piece?.where === "ledge" && named(island, piece) === "ash",
      ) &&
      rockLit(island)
        ? "The coin's with the gull, and the bread and compass turned to ash by the fire! Bread goes up in smoke before the compass drops."
        : null,
    solved: () =>
      "Coin for the gull, compass safe ashore! There was a chart piece tucked inside the lid.",
    chart: "The beacon circled in red right where the route arrives.",
  },
  {
    read: `A crab on the strait floor. Wren's note: "The boat steers by Gull Rock tonight. Hang the crab up there as a lantern so they spot the rock."`,
    hints: [
      "Look down in the strait. The crab's sitting on the floor.",
      "Regular floating things drift to the islet, but the gull carries certain things up to Gull Rock.",
      "The gull grabs food off open water (and shiny things if it's hungry). Raise the crab as one, then turn it into a lantern.",
    ],
    stuck: ([piece], island) => {
      if (!piece) return null;
      const word = named(island, piece);
      if (piece.where === "ledge")
        return word === "lantern" ? null : "It's up on Gull Rock. Now change it to lantern.";
      const food = island.is(piece, "tasty");
      if (piece.where === "pack")
        return `${food ? `Toss the ${word} in the water` : `Change the ${word} to fish and toss it in`}: the gull takes food up to Gull Rock. Then turn it into a lantern.`;
      if (!isShore(piece.where)) return null;
      const from = piece.where === "islet-shore" ? "the strait from the islet" : "the water";
      return `The ${word}'s on ${placeName(piece.where)}. Pick it up${food ? "" : ", change it to fish,"} and toss it into ${from} so the gull carries it up. Then make it a lantern.`;
    },
    wrong: ([piece], island) =>
      piece && isShore(piece.where) && named(island, piece) === "lantern"
        ? `The lantern drifted onto ${placeName(piece.where)}. The gull carries food up to Gull Rock, not lanterns!`
        : null,
    solved: () =>
      "A lantern glowing up on Gull Rock! The boat can't miss it now. A chart piece was tucked in the crab's shell.",
    chart: "Gull Rock with its new lantern, and the route bending around it.",
  },
  {
    read: `A bottle in a nest. Wren's note: "The crew will come in freezing. Bank the hearth with the nest, and leave the bottle on the shelf as a map."`,
    embers: true,
    hints: (island, [, nest]) => [
      "Look at the nest. Nothing falls out while it's still a nest.",
      island.gateOpen
        ? "With the key on the gate, a draft blows embers from the hearth to the shelf. Take the key off and hold it before making embers."
        : `The gate's shut, so there's no draft. ${nest?.where === "hearth" ? `Change line ${nest.line} to embers.` : `Carry line ${nest?.line} to the hearth, then change it to embers.`}`,
      "Put the key on the gate to open it. Carry both pieces inside, then take the key off before making embers.",
    ],
    stuck: ([bottle, nest], island) => {
      if (!bottle || !nest) return null;
      const ash = [bottle, nest].every((piece) => named(island, piece) === "ash");
      if (bottle.where === "shelf" && nest.where === "shelf" && ash)
        return `Both are ash on the shelf. Carry line ${nest.line} to the hearth${island.gateOpen ? ", take the key off the gate," : ""} and change line ${nest.line} to embers and line ${bottle.line} to map.`;
      const down = [bottle, nest].find((piece) => piece.where === "bay-floor");
      return down ? wayHome(island, down, "plank") : null;
    },
    wrong: (_, island, laws) =>
      laws?.has("draught") && island.gateOpen
        ? "The draft caught it! With the key on the gate, wind pulls embers onto the shelf and ignites anything flammable there."
        : null,
    solved: () =>
      "Warm embers in the hearth and a map on the shelf! There was a chart piece rolled up in the bottle.",
    chart: "Clear open water south of the boat. Smooth sailing ahead.",
  },
  {
    read: (island) =>
      `A map by the barrel. Wren's note: "Gull Rock's fire looks like a harbor light to a boat. Put it out and leave the map up there instead."${rockLit(island) ? "" : " Looks like you already put that fire out!"}`,
    hints: (island) => [
      "Take a look at what's currently on Gull Rock.",
      rockLit(island)
        ? "Paper catches fire next to flames! You'll need Gull Rock's fire out first."
        : "Gull Rock's fire is out, so paper is safe up there now.",
      "The gull grabs food off open water. With the fire out, send the map up as food, then turn it back into a map.",
    ],
    stuck: ([map], island) =>
      map?.where !== "ledge" || named(island, map) === "map"
        ? null
        : rockLit(island)
          ? "It's up there next to the fire. Change Gull Rock's fire to something else first."
          : "It's up on Gull Rock and the fire's out. Change it back to map.",
    wrong: ([map], island) =>
      !(map?.where === "ledge" && named(island, map) === "map") &&
      island.at("ledge").some((thing) => thing.line !== map?.line && named(island, thing) === "map")
        ? `That map isn't from this crate! This crate needs its own map (line ${map?.line}).`
        : map?.where === "ledge" && named(island, map) === "ash" && rockLit(island)
          ? "Ash next to Gull Rock's fire! Paper doesn't last long beside open flames."
          : null,
    solved: () =>
      "Map's up on Gull Rock and the decoy fire's out! The last chart piece was rolled inside.",
    chart: "A sailboat with a lit mast lantern, setting out west of Gull Rock.",
  },
  // Chapter four: the crossing, on the boat's own night. Each crate's first idea is an earlier crate's answer.
  // After a trap, H says where to look, then the rule, then the answer.
  {
    read: `A crab on the strait floor and embers in the hearth. Wren's note: "The crew's cold and hungry! Cook the crab as a fish in the hearth, and keep the fire going."`,
    hints: [
      "Watch the workshop gate: opening it lets the draft straight into the hearth.",
      "With the key on the gate, the draft blows embers to the shelf where they go out. And remember, the gull snatches food off water!",
      "Raise the crab as a plank so it drifts to the islet. Carry it in, turn it into fish, move the ash back to the hearth, remove the key, and turn the ash back into embers.",
    ],
    stuck: ([crab, embers], island) => {
      if (crab?.where === "ledge")
        return [
          "Look up on Gull Rock! The gull grabbed the crab as food.",
          rockLit(island)
            ? "Heavy things fall off Gull Rock into the bay, and floating things drift ashore from there."
            : "With Gull Rock's fire out, anything that flies blows right back to the beach.",
          `${wayHome(island, crab, "fish")} Then carry it into the hearth.`,
        ];
      const word = named(island, crab);
      // Down from Gull Rock, raised and drifted ashore, or set down short of the hearth: the rest of the way is a carry.
      const ashore =
        crab &&
        crab.where !== "hearth" &&
        (isShore(crab.where) ||
          crab.where === "pack" ||
          (LAND as readonly string[]).includes(crab.where));
      if (ashore)
        return `${word === "fish" ? "" : `Change the ${word} to fish. `}Carry it into the hearth. Put the key on the gate to get in.`;
      // Still in the water or under it, as an anchor dropped off Gull Rock is: home first, then the carry.
      if (crab && crab.where !== "hearth") {
        const home = wayHome(island, crab, "fish", ["crab", "strait-floor-1"]);
        return home && `${home} Then carry it into the hearth.`;
      }
      if (!crab || !embers) return null;
      if (word !== "fish") return `Change the ${word} to fish.`;
      if (embers.where === "hearth" && named(island, embers) === "embers") return null;
      return [
        `Look at the ${named(island, embers)} ${embers.where === "hearth" ? "in the hearth" : lying(embers.where)}. The embers went out!`,
        "Embers only stay lit in the hearth, and the draft blows them out when the key's on the gate.",
        `${embers.where === "hearth" ? "" : "Carry the ash back to the hearth. "}${island.gateOpen ? "Take the key off the gate, then c" : "C"}hange the ash back to embers.`,
      ];
    },
    wrong: ([crab, embers], island, laws) =>
      crab?.where === "ledge" && laws?.has("water")
        ? "Straight up to Gull Rock! The gull snatches food off open water instead of letting it float ashore."
        : laws?.has("draught")
          ? "Whoosh! The draft blew the embers onto the shelf and they went out."
          : laws?.has("out") && embers && embers.where !== "hearth"
            ? "Embers only stay lit in the hearth. Anywhere else, they fizzle out!"
            : null,
    solved: () =>
      "Hot fish in a cozy hearth for the crew! There was a chart piece in the crab's shell.",
    chart: "Depth marks in the north strait, showing where the boat turns in.",
  },
  {
    read: `A map in a nest, and an anchor on the bay floor. Wren's note: "The boat needs a mooring and I want my map back. Swap 'em!"`,
    hints: [
      "Look at the nest, and think about what something heavy does to it.",
      "Something heavy breaks the nest and everything falls. The sticks float ashore, and a nest counts as a nest anywhere!",
      "Change the map to anchor right in the nest. Then change the sticks back to nest, and the old anchor to map.",
    ],
    stuck: ([map, nest, anchor], island) => {
      // The nest broken, the rest said in turn, so H never repeats a step already taken.
      if (named(island, nest) !== "nest") {
        const old = untouched(island, anchor!, ["anchor", "bay-floor"])
          ? `Then change ${OLD_ANCHOR}`
          : wayHome(island, anchor, "map");
        const steps = [wayHome(island, nest, "nest", ["nest", "nest"]), old].filter(
          (step) => !!step,
        ) as string[];
        return steps.length ? steps : null;
      }
      // Out of the nest some other way, as crate 1's map came out.
      if (map && map.where !== "nest" && !(FLOORS as readonly string[]).includes(map.where))
        return [
          `Look at the ${named(island, map)}. This crate wants it down on the sea floor.`,
          "Anything heavy sinks right to the bottom when you drop it in water.",
          named(island, map) === "anchor"
            ? "Toss the anchor into the bay so it sinks."
            : `Change the ${named(island, map)} to anchor and toss it into the bay.`,
        ];
      // Once the map has sunk and the nest is back, the old anchor is the last step, though it hasn't moved.
      if (map?.where !== "nest" && untouched(island, anchor!, ["anchor", "bay-floor"]))
        return `Change ${OLD_ANCHOR}`;
      return wayHome(island, anchor, "map", ["anchor", "bay-floor"]);
    },
    wrong: ([map, nest], island, laws) =>
      map && isShore(map.where) && named(island, map) === "map" && named(island, nest) !== "nest"
        ? "The map floated home, but this crate wants it on the sea floor as an anchor, with the nest restored!"
        : laws?.has("nest") && named(island, nest) === "sticks"
          ? "Crack! Something heavy broke the nest, and the sticks floated ashore."
          : null,
    solved: () =>
      "Mooring's set for the boat, and Wren's map is dry on shore! A chart piece was tied to the anchor ring.",
    chart: "Depth marks by the beacon, with an anchor drawn where it holds.",
  },
  {
    read: `A crab on the strait floor. Wren's note: "The boat's riding a bit light. Sink the crab in the bay as an anchor for ballast."`,
    hints: [
      "Check where the crab is: that's the strait floor, not the bay floor!",
      "The gull grabs food from any open water and flies it to Gull Rock, and heavy things tumble off Gull Rock straight into the bay.",
      "Change the crab to fish so the gull carries it to Gull Rock. Then change it to anchor so it drops into the bay and sinks!",
    ],
    // From anywhere the crab can be, the fewest changes to the bay floor.
    stuck: ([crab], island) => {
      if (!crab || untouched(island, crab, ["crab", "strait-floor-1"])) return null;
      const word = named(island, crab);
      const anchor = word === "anchor" ? "" : `Change the ${word} to anchor.`;
      const then = (rest: string) => (anchor ? `${anchor} ${rest}` : rest);
      if (crab.where.startsWith("strait-floor"))
        return [
          `Look underwater: the ${word}'s still on the strait floor.`,
          "The gull grabs food from any open water, and heavy things tumble off Gull Rock straight into the bay.",
          `Change the ${word} to fish so it flies to Gull Rock, then change it to anchor.`,
        ];
      if (crab.where === "bay-floor") return anchor || null;
      if (crab.where === "ledge") return then("It'll drop off Gull Rock into the bay and sink.");
      if (crab.where === "bay") return then("It'll sink right where it floats.");
      return [
        `Look at the ${word} ${lying(crab.where)}. It's out of the water.`,
        "Anything heavy sinks as soon as it hits the water.",
        then("Carry it to the beach and toss it into the bay."),
      ];
    },
    wrong: ([crab], island) =>
      crab?.where.startsWith("strait-floor") && named(island, crab) === "anchor"
        ? "An anchor sinks right where it is, and that's the strait floor, not the bay floor!"
        : null,
    solved: () => "Ballast set on the bay floor! A chart piece floated right up with it.",
    chart: "Gull Rock in the dark with just its lantern, and the route passing south.",
  },
  {
    read: `A map, a nest, and a bottle. Wren's note: "My helper packs crates after me. I only asked for a mast light, nothing else! Check History to see what it changed."`,
    // Written before the helper got to it, the crate has no pack rows: it's packed like any other.
    hints: (_, __, helped) =>
      helped
        ? [
            "Open History! Click any row to see what Word a record had before.",
            "The helper's edits say pack, and both made lights. A mast light needs to float! Use Undo edit to revert the wrong one (each undo counts as 1 change).",
            "Click Undo edit on the pack row that was map so it floats ashore. Then restore the nest: Undo edit on the rewrite row that was nest, or turn the sticks back into nest.",
          ]
        : [
            "You beat the helper to it! It didn't change a thing.",
            "A lantern floats so it works on a mast, and nothing leaves a nest while it's still a nest.",
            "Change the bottle to lantern. Change the nest to something else so the map floats ashore, then change it back to nest.",
          ],
    stuck: ([map, nest, bottle], island, helped) => {
      if (!helped)
        return (
          wayHome(island, map, "map", ["map", "nest"]) ??
          (named(island, nest) === "nest" ? null : wayHome(island, nest, "nest", ["nest", "nest"]))
        );
      return bottle && bottle.where !== "nest" && named(island, bottle) === "bottle"
        ? [
            "Look at the bottle! That was the helper's lantern.",
            "A lantern floats for the mast, while a lens is heavy and sinks. Undo edit on the pack row that used to be map instead!",
            "Change the bottle back to lantern.",
          ]
        : wayHome(island, map, "map", ["lens", "bay-floor"]);
    },
    wrong: ([map, , bottle], island, _, helped) =>
      helped && bottle && bottle.where !== "nest" && named(island, bottle) === "bottle"
        ? "Oops, the lantern's a bottle again! You'll want to keep that one."
        : map?.where === "bay-floor" && named(island, map) === "lens"
          ? "Splash to the bay floor! That heavy lens broke the nest."
          : null,
    solved: () =>
      "Lantern for the mast, map safe ashore, and the nest intact! There was a chart piece folded in the map.",
    chart: "A margin note in someone else's handwriting, scribbled out.",
  },
  {
    read: `Two lenses and a crab down on the bay floor. Wren's note: "Crew's fare! A coin and a fish for the gull, and a coin for us."`,
    hints: [
      "Order matters here! What the gull grabs depends on whether it's eaten yet.",
      "A hungry gull snatches the first shiny thing off the water. Once fed, it ignores the next one!",
      "Raise one lens as a coin while the gull's hungry. Then raise the crab as a fish, and the other lens as a coin!",
    ],
    stuck: ([first, crab, second], island) => {
      const rule =
        "A full gull ignores shiny things. When it's hungry, it grabs the first one off the water.";
      if (fedTooSoon(island, [first, crab, second]))
        return [
          "Look at Gull Rock. The gull's already full, and it never got a coin.",
          rule,
          "Turn the gull's fish into a lantern so it gets hungry again. Toss a coin in the bay, then turn the lantern back into fish.",
        ];
      // Halfway back: the gull's hungry again, and wants a coin before its fish.
      if (crab?.where !== "ledge" || named(island, crab) === "fish") return null;
      const coins = [first, second].filter((piece) => named(island, piece) === "coin");
      if (coins.some((coin) => coin!.where === "ledge"))
        return [rule, `A coin's up there. Now change line ${crab.line} on Gull Rock to fish.`];
      return coins.some((coin) => !(FLOORS as readonly string[]).includes(coin!.where))
        ? [rule, `Toss a coin into the bay for the gull, then change line ${crab.line} to fish.`]
        : null;
    },
    wrong: (pieces, island) =>
      fedTooSoon(island, pieces)
        ? "Both coins floated ashore! The gull ate first, and a full gull ignores shiny things."
        : null,
    solved: () =>
      "Coin and fish for the gull, coin safe ashore for the crew! A chart piece was pinched in the crab's claw.",
    chart: "Depth marks where the route turns north around the island.",
  },
  {
    read: `A bottle, a coin, and a map in a nest. Wren's note: "The boat's in sight! Feed the gull, bring the coin ashore, and sink the map as a lens."`,
    hints: [
      "Check the order they'll fall: bottle, coin, map. And keep an eye on the gull!",
      "A heavy lens breaks the nest and drops everything, lowest line first. Whatever falls before the coin can feed the gull!",
      "Change the bottle to fish right in the nest, then change the map to lens. Finally, turn the sticks on shore back into nest!",
    ],
    stuck: ([bottle, coin, , nest], island) => {
      const word = named(island, bottle);
      if (bottle && bottle.where !== "nest" && !gullFed(island))
        return [
          "Look at the gull: nobody's fed it yet.",
          "The gull grabs food off open water, and once it's full it'll leave the coin alone.",
          bottle.where === "ledge"
            ? `It's up on Gull Rock. Change the ${word} to fish.`
            : `${word === "fish" ? "Toss the fish in the water" : `Change the ${word} to fish and toss it in`}: the gull grabs food off the water.`,
        ];
      if (coin?.where !== "nest") {
        const home = wayHome(island, coin, "coin", ["coin", "nest"]);
        if (home)
          return coin?.where === "ledge"
            ? [
                "Look up on Gull Rock! The coin ended up there.",
                "Heavy things tumble off Gull Rock into the bay. With the fire out, flying things blow ashore.",
                home,
              ]
            : home;
      }
      return named(island, nest) === "nest"
        ? null
        : wayHome(island, nest, "nest", ["nest", "nest"]);
    },
    wrong: ([, coin], island, laws) =>
      coin?.where === "ledge" &&
      named(island, coin) === "coin" &&
      laws?.has("water") &&
      !gullFed(island)
        ? "The coin flew up to Gull Rock! It dropped before anything fed the gull."
        : null,
    solved: () =>
      "Fish for the gull, coin ashore, and a glowing lens to mark the mooring! The very last chart piece was in the bottle.",
    chart: "Wren's boat moored safely at the beacon, lantern glowing bright.",
  },
];

export interface Caption {
  readonly text: string;
  // The beat a line belongs to, or null for a reaction to something that just happened.
  readonly beat: number | null;
  // A story line stays up until Next.
  readonly wait?: boolean;
}

export interface Shown extends Caption {
  readonly start: number;
  readonly until: number;
}

// What the caption timer reads and writes: the lines waiting, whether an urgent one cut in, whether Next was pressed,
// the beat now, and how many steps the player has moved on, so the story stops waiting for Next.
export interface Captions {
  queue: Caption[];
  cut: boolean;
  next: boolean;
  // H asked again for the line showing: it stays its full time from now.
  renew: boolean;
  beat: number;
  release: number;
}

// The keeper's queue after new lines. A beat's lines wait only while that beat is current. A reaction goes ahead of
// the story, so the keeper answers what the player just did, and a newer reaction replaces any older one waiting.
export function enqueue(
  queue: readonly Caption[],
  lines: readonly Caption[],
  current: number,
  urgent: boolean,
): Caption[] {
  const reacting = lines.some((line) => line.beat === null);
  const kept = queue.filter(
    (line) =>
      (line.beat === null ? !reacting : line.beat === current) &&
      !lines.some((next) => next.text === line.text),
  );
  return urgent || reacting ? [...lines, ...kept] : [...kept, ...lines];
}

// How long a caption stays up: long enough to read.
export const readMs = (text: string) => Math.max(2600, text.length * 62);

// The caption to show now. Each line stays long enough to read, a story line until Next, and the keeper never falls
// behind the player: an urgent line, or a beat that's over, ends the one showing once it's been seen. A reaction
// shows over a story line, which comes back after it.
export function nextCaption(current: Shown | null, c: Captions, now: number): Shown | null {
  for (; c.release > 0; c.release--) {
    // The player is ahead of the keeper: each line shows long enough to read, then goes. Lines of the beat's own
    // intro that were let go before and are still unsaid are behind the player now, and dropped.
    const intro = BEATS[c.beat]?.intro ?? [];
    c.queue = c.queue.flatMap((line) =>
      line.wait
        ? [{ ...line, wait: false }]
        : line.beat === c.beat && intro.includes(line.text)
          ? []
          : [line],
    );
    if (current?.wait)
      current = { ...current, wait: false, until: current.start + readMs(current.text) };
  }
  if (c.renew) {
    c.renew = false;
    if (current && !current.wait) return { ...current, until: now + readMs(current.text) };
  }
  const seen = !!current && now - current.start > 900;
  const passed = current?.beat != null && current.beat !== c.beat;
  const read = !!current && c.next;
  c.next = false;
  const head = c.queue[0];
  const yields =
    !!current?.wait && !passed && !read && seen && !!head && (c.cut || head.beat === null);
  const stale = ((c.cut || passed) && seen) || read;
  if (current && now < current.until && !stale && !yields) return current;
  c.cut = false;
  if (yields) {
    // Back after the reactions at the head, so each shows before the story goes on.
    let at = 1;
    while (at < c.queue.length && c.queue[at]!.beat === null) at++;
    c.queue.splice(at, 0, { text: current!.text, beat: current!.beat, wait: true });
  }
  const next = c.queue.shift();
  if (!next) return current && now < current.until + 400 && !stale ? current : null;
  return { ...next, start: now, until: next.wait ? Infinity : now + readMs(next.text) };
}

// The morning card waits until dawn has risen, just past the 3200 ms sunrise. A press on a morning line opens it
// sooner, while it's still to come and the morning still stands.
export const MORNING_MS = 3600;
export const opensMorning = (pending: boolean, shown: number | null, beat: number) =>
  pending && shown === 8 && beat === 8;

// One-off reactions, keyed by what happened.
const REACTIONS: Readonly<Record<string, string>> = {
  nowhere: "Drop it near a landmark or shore, like the barrel, lamp, or beach.",
  rooted: "Too heavy to lift, it's a whole tree! Click it to edit its record instead.",
  "standing-on": "Hey, you're standing on that!",
  "gate-shut": "The gate's locked. It needs the workshop key.",
  tree: "That fallen tree's blocking the path. Click it to edit its record!",
  swim: "Splash! Good thing you're a quick swimmer.",
  "tree-fire": "Too damp from the storm to burn. Try changing its Word instead!",
  "embers-out": "Embers fizzle out on wet sand. Try something that stays lit!",
  doused: "Sizzle! Water beats fire. Light it up after it gets there.",
  "toy-sun": "A pocket-sized sun! Bright enough for the lamp, at least.",
  "first-light": "You lit the lighthouse! Everything here starts as a record in Things.",
  drift: "Quick stream! Anything that floats gets swept right down to the cove.",
  "light-home": "The tide washes lights back to shore. The current won't take them to Gull Rock.",
  "gull-took": "Yoink! Never leave shiny loot on open water around that gull.",
  "gull-fed": "Snack break! While the gull's eating, it ignores shiny things.",
  empty: "Nothing to pick up right there.",
  far: "Can't reach that from here.",
  moved: "Whoa, that teleported! Somebody edited Where directly in Things.",
  "nest-broke": "Crack! The nest broke into sticks. That gull's going to hold a grudge.",
  "compass-back": "My compass is back! History remembers everything, unlike me.",
  "not-own": "Nice try, that's a knockoff! The island only accepts the original record.",
  "map-back": "Hey, you saved my map too! Look, it shows the old stones under the strait.",
  "map-pretending":
    "Wait, that was the map's ash, not the compass! Check History to see which line is which.",
  "embers-pretending":
    "Wait, that was the embers' ash, not the compass! Check History to find the real line.",
  "embers-back": "Yikes, not the embers! They'll just torch the shelf all over again!",
  "embers-early":
    "Clever! You changed the embers on line 9 before opening the gate and saved my compass.",
  "stones-float": "Floating stones! Physics just filed a complaint, and you approved it anyway.",
  boat: "Ooh, a boat! Now we're traveling in style.",
  "boat-bay": "The gull owns the bay. Take the boat up to the strait to cross!",
  "lens-lit": "The beacon's lit! Now it just needs the compass to point it home.",
  "compass-aimed": "The compass is in! Now it just needs the lens to light it up.",
  "grey-dawn": "Sun's up, fog's still thick! Light and aim the beacon first.",
  "gull-warn": "Heads up! The gull's eyeing that shiny thing in your hands.",
  refused: "Oops, something changed mid-move. Try that again.",
  "page-turn": "The island's updating with the new changes!",
};

export function reaction(topic: string, detail?: string): string | null {
  if (topic === "parcel") return `Hmm, the island doesn't know "${detail ?? "that"}" yet!`;
  if (topic === "toy")
    return `Aww, a toy ${detail ?? "one"}! Cute, though it won't replace the real sky.`;
  if (topic === "sky") return skyLine(detail ?? "");
  return REACTIONS[topic] ?? null;
}

function skyLine(name: string): string {
  if (name === "sun") return "The sun's up!";
  if (name === "moon") return "Moon's back out. Cozy.";
  return `A ${name} in the sky? Fun, though it won't clear the fog.`;
}

// What the keeper says about one step of a chain, when it's worth a word. The thing is as the step leaves it.
// What moved is judged by the word it had as it moved, not one written over it since.
export function stepReaction(
  write: Write,
  motion: Motion,
  took: string,
  thing: Thing | undefined,
  world: World,
) {
  const kind = thing && kindOf(world, thing.word);
  const moved = kindOf(world, took);
  // Food feeds the gull only if it's still food once it's up: bread burns beside Gull Rock's fire.
  if (motion === "carried")
    return has(moved, "shiny") ? "gull-took" : kind && has(kind, "tasty") ? "gull-fed" : null;
  if (write.kind === "move" && motion === "drift" && write.from === "stream") return "drift";
  const home = write.kind === "move" && motion === "drift" && isShore(write.to) && !!thing;
  if (home && has(moved, "glows")) return "light-home";
  // Shiny things drift home only past a fed gull (laws.ts, water).
  if (home && has(moved, "shiny")) return "gull-fed";
  if (write.kind === "move" && write.to === "bay" && kind && has(kind, "carries"))
    return "boat-bay";
  const shore = thing && isShore(thing.where);
  if (write.kind === "rewrite" && write.law === "out" && shore) return "embers-out";
  if (write.kind === "rewrite" && write.law === "doused") return "doused";
  // Embers written back on the shelf catch it again before the next settled look, so the write itself tells.
  if (
    write.kind === "rewrite" &&
    write.line === LINES.embers &&
    thing?.where === "shelf" &&
    kindOf(world, write.word).name === "embers"
  )
    return "embers-back";
  return null;
}

const OWN: Readonly<Record<string, number>> = {
  key: LINES.key,
  compass: LINES.compass,
  lens: LINES.lens,
};

// The keeper says something when a later snapshot shows the island did something worth a word.
export function noticeChange(before: Island, after: Island): string | null {
  const word = (island: Island, line: number) => {
    const thing = island.line(line);
    return thing ? kindOf(island.world, thing.word).name : "";
  };
  if (!before.lampLit && after.lampLit)
    return after.at("lamp").some((thing) => word(after, thing.line) === "sun")
      ? "toy-sun"
      : "first-light";
  if (!before.carrierExists && after.carrierExists) return "boat";
  // A key, compass or lens written fresh looks the part, but the gate and beacon want the keeper's own line.
  const copies = (island: Island) =>
    (["gate", "beacon"] as const).flatMap((spot) =>
      island.at(spot).filter((thing) => {
        const own = OWN[word(island, thing.line)];
        return own !== undefined && own !== thing.line;
      }),
    ).length;
  if (copies(after) > copies(before)) return "not-own";
  const fireAtBank = (island: Island) => island.at("bank").some((thing) => island.is(thing, "hot"));
  if (after.bankBlocked && fireAtBank(after) && !fireAtBank(before)) return "tree-fire";
  if (
    !before.gateOpen &&
    after.gateOpen &&
    word(after, LINES.embers) !== "embers" &&
    word(after, LINES.compass) === "compass"
  )
    return "embers-early";
  if (word(before, LINES.compass) === "ash" && word(after, LINES.compass) === "compass")
    return "compass-back";
  if (word(before, LINES.map) === "ash" && word(after, LINES.map) === "map") return "map-back";
  // A guess at the piles: the wrong one rewritten into a compass.
  for (const [line, topic] of [
    [LINES.map, "map-pretending"],
    [LINES.embers, "embers-pretending"],
  ] as const)
    if (word(before, line) === "ash" && word(after, line) === "compass") return topic;
  if (word(before, LINES.nest) === "nest" && word(after, LINES.nest) === "sticks")
    return "nest-broke";
  const taken = after
    .at("ledge")
    .some((thing) => after.is(thing, "shiny") && before.line(thing.line)?.where !== "ledge");
  if (taken) return "gull-took";
  if (!before.beacon.lit && after.beacon.lit && !after.beacon.aimed) return "lens-lit";
  if (!before.beacon.aimed && after.beacon.aimed && !after.beacon.lit) return "compass-aimed";
  if (after.light === "grey" && before.light !== "grey") return "grey-dawn";
  const sky = word(after, LINES.sky);
  if (sky !== word(before, LINES.sky) && sky !== "sun") return `sky:${sky}`;
  return null;
}
