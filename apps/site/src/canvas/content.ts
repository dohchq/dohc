// The demo starts over on reload. A file the visitor took away is independent.

export type PaperStyle = "Paper" | "Mint" | "Dusk" | "Lakeside";
export type ListView = "table" | "board" | "calendar";
export type Cell = string | number | boolean | null;

export interface Field {
  name: string;
  type: "text" | "select" | "date" | "checkbox" | "number";
  options?: readonly string[];
  /** A number with buttons to add or remove one. */
  step?: boolean;
  money?: boolean;
}

export interface List {
  fields: readonly Field[];
  rows: Cell[][];
  /** A small picture for each row. */
  art?: readonly string[];
  /** Its calendars leave out rows with this choice. */
  skip?: string;
}
export type Lists = Record<string, List>;

/** The coding agents that can answer in a Room, with the symbol the app gives each. */
export const ROOM_AGENTS = {
  "Claude Code": "claude",
  Codex: "codex",
  OpenCode: "opencode",
} as const;
export type RoomAgent = keyof typeof ROOM_AGENTS;

export interface Message {
  who: string;
  text: string;
  time: string;
  /** The thread whose question it asks. Its choices go below the message. */
  asks?: string;
}

/** x, y, width and height in canvas pixels. */
export type Box = readonly [x: number, y: number, w: number, h: number];

export type WidgetKind = "note" | "list" | "app" | "room" | "photo" | "thread" | "web";

export interface Widget {
  id: string;
  kind: WidgetKind;
  title: string;
  box: Box;
  /** Where it sits on a phone, where the canvas scrolls sideways. */
  phone: Box;
  /** The list it shows, for a list widget. */
  list?: string;
  view?: ListView;
  /** The small app it runs, or none for a picture of a bigger one. */
  app?: string;
  /** A note's first line and its list, or the whole page as HTML. */
  lines?: readonly string[];
  html?: string;
  /** A new list turns lines into tasks. An opened page keeps the original Markdown. */
  checklist?: "lines" | "markdown";
  image?: { src: string; dark?: string; alt: string };
  /** The page about a pictured app. */
  href?: string;
  /** The T3 Code thread it shows. */
  thread?: string;
  /** The page a browser widget shows, and its address. */
  page?: "shelf" | "list" | "release";
  address?: string;
  /** When Pocket Garden's reminders arrive, if nobody has to choose. */
  time?: string;
}

/** A coding agent's thread. The page plays it from a script. */
export interface Thread {
  /** The agent, when it talks in the canvas's Room. Any other thread is a T3 Code widget. */
  by?: RoomAgent;
  /** A ready thread has a first message to send. */
  state: "ready" | "working" | "asks" | "done";
  /** What a T3 Code widget shows it said. A Room keeps its own messages. */
  said?: string[];
  question?: string;
  /** The answers to its question. One can name the browser widget to keep. */
  choices?: readonly { label: string; reply: string; keeps?: string }[];
  /** What it says when it finishes by itself. */
  finally?: string;
  /** What the visitor chose, and what the agent said once it had made the change. */
  answer?: string;
  reply?: string;
  /** Its status in a list, as a `data-cell` path. */
  task?: string;
}

/** A question for the agent, below the Room's messages. The page answers it from a script. */
export interface Ask {
  question: string;
  /** What the agent may edit. */
  scope: string;
  /** The change it makes to a list, as a `data-cell` path. */
  cell: string;
  value: Cell;
  /** The note it adds a line to. */
  note: string;
  line: string;
  answer: string;
  /** Its answer when that note is no longer on the canvas. */
  answerWithoutNote: string;
  working?: boolean;
  /** What it answered, once it's done. */
  said?: string;
}

export interface Canvas {
  id: string;
  name: string;
  paper: PaperStyle;
  widgets: Widget[];
  /** Arrows drawn between two widgets. They follow when either moves. */
  arrows: readonly (readonly [from: string, to: string])[];
  room: Message[];
  ask?: Ask;
  threads?: Record<string, Thread>;
  /** The plants watered in Pocket Garden. */
  watered?: number[];
  /** The note a release page shows, line by line. */
  lines?: string[];
}

export interface Seed {
  canvases: Canvas[];
  lists: Lists;
}

const lists: Lists = {
  "To do": {
    fields: [
      { name: "Task", type: "text" },
      { name: "Status", type: "select", options: ["To do", "Working", "Done"] },
    ],
    rows: [
      ["Add the plants", "Done"],
      ["Show watering dates", "Done"],
      ["Record each watering", "Working"],
      ["Set reminder time", "To do"],
    ],
  },
  Guests: {
    fields: [
      { name: "Name", type: "text" },
      { name: "Status", type: "select", options: ["Invited", "Going", "Can't come"] },
      { name: "Arrives", type: "date" },
      { name: "Paid", type: "checkbox" },
    ],
    rows: [
      ["Maya", "Going", "2027-05-07", true],
      ["Leo", "Going", "2027-05-07", false],
      ["Nina", "Going", "2027-05-07", true],
      ["Sam", "Going", "2027-05-08", false],
      ["Jo", "Invited", "2027-05-08", false],
      ["Ben", "Can't come", "2027-05-07", false],
    ],
    skip: "Can't come",
  },
  Stock: {
    fields: [
      { name: "Print", type: "text" },
      { name: "Price", type: "number", money: true },
      { name: "Left", type: "number", step: true },
    ],
    rows: [
      ["Last Ferry", 28, 1],
      ["Lemon Season", 24, 5],
      ["Night Watch", 32, 2],
    ],
    art: ["ferry", "lemons", "night"],
  },
  Sales: {
    fields: [
      { name: "Print", type: "text" },
      { name: "Amount", type: "number", money: true },
      { name: "Sale", type: "text" },
    ],
    rows: [],
  },
};

const canvases: Canvas[] = [
  {
    id: "garden",
    name: "Pocket Garden",
    paper: "Paper",
    arrows: [],
    room: [],
    threads: {
      history: {
        state: "working",
        said: ["I’m adding a Watered button to each plant."],
        finally: "Each plant now has a Watered button.",
        task: "To do/2/1",
      },
      plants: {
        state: "done",
        said: ["Added the plant list.", "Each plant shows when it needs water."],
        task: "To do/1/1",
      },
      reminders: {
        state: "asks",
        question: "When should watering reminders arrive?",
        choices: [
          { label: "8 am", reply: "Reminders are set for 8 am." },
          { label: "6 pm", reply: "Reminders are set for 6 pm." },
        ],
        task: "To do/3/1",
      },
    },
    widgets: [
      {
        id: "history",
        kind: "thread",
        thread: "history",
        title: "Watering history",
        box: [0, 0, 284, 212],
        phone: [294, 0, 264, 224],
      },
      {
        id: "plants",
        kind: "thread",
        thread: "plants",
        title: "Plant list",
        box: [0, 234, 284, 248],
        phone: [294, 240, 264, 222],
      },
      {
        id: "app",
        kind: "web",
        address: "localhost:5173",
        title: "Pocket Garden",
        box: [320, 0, 492, 482],
        phone: [0, 0, 272, 276],
      },
      {
        id: "reminders",
        kind: "thread",
        thread: "reminders",
        title: "Watering reminders",
        box: [848, 0, 292, 212],
        phone: [0, 284, 272, 194],
      },
      {
        id: "todo",
        kind: "list",
        list: "To do",
        title: "To do",
        view: "table",
        box: [848, 234, 292, 248],
        phone: [580, 0, 290, 252],
      },
    ],
  },
  {
    id: "fair",
    name: "Print fair",
    paper: "Paper",
    arrows: [["shelf", "catalogue"]],
    room: [],
    widgets: [
      {
        id: "shelf",
        kind: "app",
        app: "print-shelf",
        title: "Print shelf",
        box: [0, 0, 610, 482],
        phone: [0, 0, 264, 322],
      },
      {
        id: "catalogue",
        kind: "app",
        app: "catalogue",
        title: "Customer catalogue",
        box: [700, 0, 430, 482],
        phone: [0, 330, 264, 150],
      },
    ],
  },
  {
    id: "shop",
    name: "Shop",
    paper: "Mint",
    arrows: [],
    room: [],
    widgets: [
      {
        id: "stock",
        kind: "list",
        list: "Stock",
        title: "Stock",
        view: "table",
        box: [0, 0, 486, 228],
        phone: [0, 0, 264, 224],
      },
      {
        id: "sales",
        kind: "list",
        list: "Sales",
        title: "Sales",
        view: "table",
        box: [0, 250, 486, 228],
        phone: [0, 240, 264, 220],
      },
      {
        id: "restock",
        kind: "note",
        title: "Packing list",
        box: [532, 0, 306, 224],
        phone: [304, 0, 288, 224],
        lines: [
          "Saturday at the old mill",
          "Table 12, by the windows",
          "Pack the small frames",
          "Borrow Jo’s card reader",
        ],
      },
      {
        id: "window",
        kind: "photo",
        title: "Last summer",
        box: [532, 250, 306, 228],
        phone: [304, 240, 288, 220],
        image: { src: "/coast.png", alt: "A terrace above Positano at sunset" },
      },
    ],
  },
  {
    id: "trip",
    name: "Lisbon trip",
    paper: "Paper",
    arrows: [["planner", "guests"]],
    room: [
      { who: "Maya", text: "Who can pick up the keys at 4?", time: "10:12" },
      { who: "Nina", text: "I can! I land at noon.", time: "10:14" },
      { who: "Leo", text: "I'll pay my deposit tonight. Meet at the flat at 6?", time: "10:16" },
      { who: "Jo", text: "I'm in! I land Saturday, May 8 at 2.", time: "10:21" },
    ],
    ask: {
      question: "Can you mark Jo as going and note when they land?",
      scope: "Can edit Guests and Trip plan",
      cell: "Guests/4/1",
      value: "Going",
      note: "plan",
      line: "Jo lands Saturday, May 8 at 2",
      // True even when someone changes Jo's row before the agent is done.
      answer: "Guests and Trip plan are up to date. Check off Jo's deposit when it comes in.",
      answerWithoutNote: "Guests is up to date. Check off Jo's deposit when it comes in.",
    },
    widgets: [
      {
        id: "plan",
        kind: "note",
        title: "Trip plan",
        box: [0, 0, 262, 300],
        phone: [596, 262, 290, 200],
        lines: [
          "First night",
          "Friday, May 7",
          "Pick up the keys at 4",
          "Meet at the flat at 6",
          "Walk to the lookout at sunset",
          "Pizza on the way back",
        ],
      },
      {
        id: "photo",
        kind: "photo",
        title: "tram.png",
        box: [14, 344, 236, 196],
        phone: [898, 262, 290, 200],
        image: { src: "/tram.png", alt: "A yellow Lisbon tram beside the Tagus" },
      },
      {
        id: "guests",
        kind: "list",
        list: "Guests",
        title: "Guests",
        view: "table",
        box: [306, 0, 536, 318],
        phone: [284, 0, 300, 462],
      },
      {
        id: "planner",
        kind: "app",
        app: "trip-planner",
        title: "Trip planner",
        box: [322, 362, 236, 256],
        phone: [596, 0, 290, 238],
      },
      {
        id: "arrivals",
        kind: "list",
        list: "Guests",
        title: "Arrivals",
        view: "calendar",
        box: [594, 362, 272, 248],
        phone: [898, 0, 290, 238],
      },
      {
        id: "room",
        kind: "room",
        title: "Room",
        box: [890, 0, 296, 618],
        phone: [0, 0, 272, 462],
      },
    ],
  },
  {
    id: "mine",
    name: "My list",
    paper: "Mint",
    arrows: [],
    room: [],
    widgets: [
      {
        id: "checklist",
        kind: "note",
        checklist: "lines",
        title: "My list",
        box: [0, 0, 590, 410],
        phone: [0, 0, 300, 476],
      },
    ],
  },
];

/** The home page's canvases. */
export const home: Seed = { canvases, lists };

export const words = {
  added: "Added {name} to this canvas.",
  removed: "Removed {name} from this canvas only.",
  undo: "Undo",
  emptyTitle: "New canvas",
  emptyBody: "Choose + to add a note, list or app.",
  newNote: "Start writing…",
  roomPlaceholder: "Message the Room…",
  ask: "Ask my agent",
  askButton: "Ask Claude Code",
  askWorking: "Working…",
  answerAgent: "Answer your agent",
  library: "Library",
  reset: "Reset demo",
};
