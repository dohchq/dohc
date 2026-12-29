// Canvases for people who build with coding agents. Each follows Pocket Garden
// through one job. Their threads stay on someone's own computer in dohc, so there
// is nothing to download: the pages show how to set one up instead.

import { home, type Canvas, type Lists, type Seed } from "./content.ts";

export interface Lab {
  slug: string;
  title: string;
  lead: string;
  seed: Seed;
}

const plain = { arrows: [], room: [] };
const status = (done: string) =>
  ({ name: "Status", type: "select", options: ["To do", "Working", done] }) as const;

const compare: Canvas = {
  ...plain,
  id: "compare",
  name: "Plant screen",
  paper: "Mint",
  threads: {
    redesign: {
      state: "asks",
      said: ["I replaced the list with a shelf. You can try both versions now."],
      question: "Which version should I keep?",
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
      id: "redesign",
      kind: "thread",
      thread: "redesign",
      title: "Redesign the plant screen",
      box: [852, 0, 288, 246],
      phone: [294, 0, 272, 240],
    },
    {
      id: "changes",
      kind: "note",
      title: "What changed",
      lines: [
        "What changed",
        "The list is now a shelf.",
        "Each plant has its own pot.",
        "Watering dates sit below each pot.",
      ],
      box: [852, 268, 288, 214],
      phone: [294, 244, 272, 234],
    },
  ],
};

const bugs: Canvas = {
  ...plain,
  id: "bugs",
  name: "Bugs",
  paper: "Paper",
  threads: {
    cactus: {
      state: "ready",
      said: [],
      choices: [
        {
          label: "The cactus is upside down. Can you fix it?",
          reply: "Fixed. The cactus is upright again.",
        },
      ],
      task: "Bugs/0/1",
    },
    twice: { state: "done", said: ["Each reminder now goes out once."] },
  },
  widgets: [
    {
      id: "bugs",
      kind: "list",
      list: "Bugs",
      view: "board",
      title: "Bugs",
      box: [0, 0, 560, 236],
      phone: [294, 0, 344, 262],
    },
    {
      id: "cactus",
      kind: "thread",
      thread: "cactus",
      title: "Fix the cactus",
      box: [0, 258, 268, 224],
      phone: [0, 284, 272, 194],
    },
    {
      id: "twice",
      kind: "thread",
      thread: "twice",
      title: "Fix duplicate reminders",
      box: [292, 258, 268, 224],
      phone: [294, 284, 272, 194],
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
  ...plain,
  id: "release",
  name: "Next release",
  paper: "Dusk",
  lines: [
    "What’s new",
    "See your plants on a shelf.",
    "Choose when watering reminders arrive.",
    "Fixed the upside-down cactus.",
  ],
  threads: {
    draft: {
      state: "asks",
      said: ["I drafted the notes. You can edit them beside the release page."],
      question: "Which version should this be?",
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
      box: [0, 0, 320, 482],
      phone: [0, 258, 272, 220],
    },
    {
      id: "page",
      kind: "web",
      page: "release",
      address: "localhost:4321",
      title: "Release page",
      box: [350, 0, 460, 482],
      phone: [0, 0, 272, 254],
    },
    {
      id: "draft",
      kind: "thread",
      thread: "draft",
      title: "Draft release notes",
      box: [840, 0, 300, 232],
      phone: [294, 0, 272, 236],
    },
    {
      id: "release",
      kind: "list",
      list: "Release",
      title: "Release checklist",
      box: [840, 250, 300, 232],
      phone: [294, 244, 290, 234],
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
    title: "Build an app together",
    lead: "Follow three agents as they build Pocket Garden and answer a question about reminders.",
    seed: seed(home.canvases[0]!, "To do"),
  },
  {
    slug: "before-and-after",
    title: "Compare two designs",
    lead: "Try both versions side by side and tell your agent which one to keep.",
    seed: seed(compare),
  },
  {
    slug: "bug-list",
    title: "Fix a bug",
    lead: "Ask your agent to fix the upside-down cactus and watch the app update.",
    seed: seed(bugs, "Bugs"),
  },
  {
    slug: "release-notes",
    title: "Write release notes",
    lead: "Edit the notes, see the release page change and pick a version number.",
    seed: seed(release, "Release"),
  },
];
