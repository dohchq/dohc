// What the demo canvases hold when the page opens. Nothing here is saved: a
// reload starts over.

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

export interface Message {
  who: string;
  text: string;
  time: string;
}

/** x, y, width and height in canvas pixels. */
export type Box = readonly [x: number, y: number, w: number, h: number];

export type WidgetKind = "note" | "list" | "app" | "room" | "photo";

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
  image?: { src: string; dark?: string; alt: string };
  /** The page about a pictured app. */
  href?: string;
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
}

export interface Seed {
  canvases: Canvas[];
  lists: Lists;
}

const lists: Lists = {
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
      ["Night swim", 25, 8],
      ["Blue hour", 30, 4],
      ["Last tram", 20, 6],
      ["Fig tree", 25, 2],
      ["Low tide", 30, 5],
    ],
    art: ["night-small", "observatory", "tram", "trail", "coast"],
  },
};

const canvases: Canvas[] = [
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
    id: "shop",
    name: "Shop",
    paper: "Mint",
    arrows: [],
    room: [],
    widgets: [
      {
        id: "restock",
        kind: "note",
        title: "Print fair",
        box: [40, 30, 290, 230],
        phone: [0, 262, 290, 200],
        lines: [
          "Saturday at the old mill",
          "Table 12, by the windows",
          "Pack the small frames",
          "Borrow Jo's card reader",
        ],
      },
      {
        id: "stock",
        kind: "list",
        list: "Stock",
        title: "Stock",
        view: "table",
        box: [390, 0, 500, 312],
        phone: [312, 0, 300, 462],
      },
      {
        id: "window",
        kind: "photo",
        title: "window.png",
        box: [60, 306, 270, 214],
        phone: [0, 0, 290, 238],
        image: { src: "/coast.png", alt: "A terrace above Positano at sunset" },
      },
    ],
  },
  {
    id: "weekend",
    name: "Weekend",
    paper: "Lakeside",
    arrows: [],
    room: [],
    widgets: [
      {
        id: "walk",
        kind: "note",
        title: "Lake day",
        box: [60, 20, 300, 236],
        phone: [0, 262, 290, 200],
        lines: [
          "Sunday at the lake",
          "Meet at the jetty at 9",
          "Sam's bringing the canoe",
          "Pack lunch and dry socks",
        ],
      },
      {
        id: "trail",
        kind: "photo",
        title: "Last summer",
        box: [430, 0, 320, 250],
        phone: [0, 0, 290, 238],
        image: { src: "/trail.png", alt: "A trail through pines" },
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
  askButton: "Ask",
  askWorking: "Working…",
  askScripted: "Scripted demo. Nothing is sent.",
  library: "Library",
  reset: "Reset demo",
};
