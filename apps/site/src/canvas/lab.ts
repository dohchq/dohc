// Canvases for people who build with coding agents. Each follows Pocket Garden
// through one job with one coding tool. The agents run on someone's own computer,
// so there is nothing to download: the pages show how to set one up instead.

import { home, type Canvas, type Lists, type RoomAgent, type Seed } from "./content.ts";

export interface Lab {
  slug: string;
  tool: "T3 Code" | RoomAgent;
  title: string;
  lead: string;
  seed: Seed;
}

const status = (done: string) =>
  ({ name: "Status", type: "select", options: ["To do", "Working", done] }) as const;

const compare: Canvas = {
  arrows: [],
  id: "compare",
  name: "Plant screen",
  paper: "Mint",
  room: [
    { who: "You", text: "@ClaudeCode Can you make the plant screen easier to scan?", time: "9:41" },
    {
      who: "Claude Code",
      text: "I replaced the list with a shelf. Try both versions. Which should I keep?",
      time: "9:52",
      asks: "redesign",
    },
  ],
  threads: {
    redesign: {
      by: "Claude Code",
      state: "asks",
      choices: [
        { label: "Before", reply: "I’ll keep the original list.", keeps: "before" },
        { label: "After", reply: "I’ll keep the new shelf.", keeps: "after" },
      ],
    },
  },
  widgets: [
    {
      id: "before",
      kind: "web",
      page: "list",
      address: "localhost:4390",
      title: "Before",
      box: [0, 0, 400, 482],
      phone: [0, 0, 272, 210],
    },
    {
      id: "after",
      kind: "web",
      page: "shelf",
      address: "localhost:4391",
      time: "8 am",
      title: "After",
      box: [426, 0, 400, 482],
      phone: [0, 214, 272, 264],
    },
    {
      id: "room",
      kind: "room",
      title: "Room",
      box: [852, 0, 288, 482],
      phone: [294, 0, 272, 478],
    },
  ],
};

const bugs: Canvas = {
  arrows: [],
  id: "bugs",
  name: "Bugs",
  paper: "Paper",
  room: [
    { who: "You", text: "@Codex I get each reminder twice. Can you fix it?", time: "2:05" },
    { who: "Codex", text: "Each reminder now goes out once.", time: "2:11" },
  ],
  threads: {
    cactus: {
      by: "Codex",
      state: "ready",
      choices: [
        {
          label: "@Codex The cactus is upside down. Can you fix it?",
          reply: "Fixed. The cactus is upright again.",
        },
      ],
      task: "Bugs/0/1",
    },
  },
  widgets: [
    {
      id: "bugs",
      kind: "list",
      list: "Bugs",
      view: "board",
      title: "Bugs",
      box: [0, 0, 560, 220],
      phone: [294, 0, 344, 262],
    },
    {
      id: "room",
      kind: "room",
      title: "Room",
      box: [0, 232, 560, 250],
      phone: [0, 284, 272, 194],
    },
    {
      id: "app",
      kind: "web",
      page: "shelf",
      address: "localhost:5173",
      time: "6 pm",
      title: "Pocket Garden",
      box: [596, 0, 524, 482],
      phone: [0, 0, 272, 276],
    },
  ],
};

const release: Canvas = {
  arrows: [],
  id: "release",
  name: "Next release",
  paper: "Dusk",
  room: [
    { who: "You", text: "@OpenCode Can you draft the release notes?", time: "4:30" },
    {
      who: "OpenCode",
      text: "I drafted the notes. You can edit them beside the release page. Which version should I use?",
      time: "4:33",
      asks: "draft",
    },
  ],
  lines: [
    "What’s new",
    "See your plants on a shelf.",
    "Choose when watering reminders arrive.",
    "Fixed the upside-down cactus.",
  ],
  threads: {
    draft: {
      by: "OpenCode",
      state: "asks",
      choices: [
        { label: "1.2", reply: "I’ve updated the release page to 1.2." },
        { label: "2.0", reply: "I’ve updated the release page to 2.0." },
      ],
      task: "Release/1/1",
    },
  },
  widgets: [
    {
      id: "notes",
      kind: "note",
      title: "Release notes",
      lines: [
        "What’s new",
        "See your plants on a shelf.",
        "Choose when watering reminders arrive.",
        "Fixed the upside-down cactus.",
      ],
      box: [0, 0, 330, 226],
      phone: [0, 258, 272, 220],
    },
    {
      id: "page",
      kind: "web",
      page: "release",
      address: "localhost:4321",
      title: "Release page",
      box: [356, 0, 460, 482],
      phone: [0, 0, 272, 254],
    },
    {
      id: "room",
      kind: "room",
      title: "Room",
      box: [842, 0, 298, 482],
      phone: [294, 0, 272, 478],
    },
    {
      id: "release",
      kind: "list",
      list: "Release",
      title: "Release checklist",
      box: [0, 244, 330, 238],
      phone: [588, 0, 290, 234],
    },
  ],
};

const lists: Lists = {
  Bugs: {
    fields: [{ name: "Bug", type: "text" }, status("Fixed")],
    rows: [
      ["Cactus is upside down", "To do"],
      ["Search misses new plants", "To do"],
      ["Reminders arrive twice", "Fixed"],
    ],
  },
  Release: {
    fields: [{ name: "Step", type: "text" }, status("Done")],
    rows: [
      ["Draft release notes", "Done"],
      ["Pick a version", "To do"],
      ["Review the page", "To do"],
      ["Publish the release", "To do"],
    ],
  },
};

const seed = (canvas: Canvas, ...names: string[]): Seed => ({
  canvases: [canvas],
  lists: Object.fromEntries(names.map((name) => [name, (lists[name] ?? home.lists[name])!])),
});

export const labs: readonly Lab[] = [
  {
    slug: "pocket-garden",
    tool: "T3 Code",
    title: "Build an app together",
    lead: "Follow three T3 Code threads and choose when Pocket Garden sends reminders.",
    seed: seed(home.canvases[0]!, "To do"),
  },
  {
    slug: "before-and-after",
    tool: "Claude Code",
    title: "Compare two designs",
    lead: "Try both designs side by side and tell Claude Code which to keep.",
    seed: seed(compare),
  },
  {
    slug: "bug-list",
    tool: "Codex",
    title: "Fix a bug",
    lead: "Ask Codex to fix the upside-down cactus and watch the app update.",
    seed: seed(bugs, "Bugs"),
  },
  {
    slug: "release-notes",
    tool: "OpenCode",
    title: "Write release notes",
    lead: "Edit OpenCode’s draft, preview the page and pick a version number.",
    seed: seed(release, "Release"),
  },
];
