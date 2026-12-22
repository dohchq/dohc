// What the demo canvases hold when the page opens. Nothing here is saved: a
// reload starts over.

export type PaperStyle = "Paper" | "Mint" | "Dusk" | "Lakeside";
export type ListView = "table" | "board" | "calendar";
export type GuestStatus = "Invited" | "Going" | "Can't come";
export const GUEST_STATUSES: readonly GuestStatus[] = ["Invited", "Going", "Can't come"];

export interface Guest {
  name: string;
  status: GuestStatus;
  arrives: string;
  paid: boolean;
}

export interface Print {
  name: string;
  art: string;
  left: number;
  price: number;
}

export interface Message {
  who: string;
  text: string;
  time: string;
}

/** x, y, width and height in canvas pixels. */
export type Box = readonly [x: number, y: number, w: number, h: number];

export type WidgetKind = "note" | "guests" | "stock" | "planner" | "room" | "photo";

export interface Widget {
  id: string;
  kind: WidgetKind;
  title: string;
  box: Box;
  /** Where it sits on a phone, where the canvas scrolls sideways. */
  phone: Box;
  view?: ListView;
  lines?: readonly string[];
  image?: { src: string; alt: string };
}

export interface Canvas {
  id: string;
  name: string;
  paper: PaperStyle;
  widgets: Widget[];
  /** Arrows drawn between two widgets. They follow when either moves. */
  arrows: readonly (readonly [from: string, to: string])[];
  room: Message[];
}

export const guests: Guest[] = [
  { name: "Maya", status: "Going", arrives: "2027-05-07", paid: true },
  { name: "Leo", status: "Going", arrives: "2027-05-07", paid: false },
  { name: "Nina", status: "Going", arrives: "2027-05-07", paid: true },
  { name: "Sam", status: "Going", arrives: "2027-05-08", paid: false },
  { name: "Jo", status: "Invited", arrives: "2027-05-08", paid: false },
  { name: "Ben", status: "Can't come", arrives: "2027-05-07", paid: false },
];

export const stock: Print[] = [
  { name: "Night swim", art: "night-small", left: 8, price: 25 },
  { name: "Blue hour", art: "observatory", left: 4, price: 30 },
  { name: "Last tram", art: "tram", left: 6, price: 20 },
  { name: "Fig tree", art: "trail", left: 2, price: 25 },
  { name: "Low tide", art: "coast", left: 5, price: 30 },
];

export const canvases: Canvas[] = [
  {
    id: "trip",
    name: "Lisbon trip",
    paper: "Paper",
    arrows: [["planner", "guests"]],
    room: [
      { who: "Maya", text: "Who can grab the keys at 4?", time: "10:12" },
      { who: "Nina", text: "I can! My flight lands at noon.", time: "10:14" },
      { who: "Leo", text: "I'll send my deposit tonight. Meet at the flat at 6?", time: "10:16" },
      { who: "Maya", text: "Yep. Bring a jacket for the lookout.", time: "10:17" },
    ],
    widgets: [
      {
        id: "plan",
        kind: "note",
        title: "Trip plan",
        box: [0, 0, 262, 268],
        phone: [0, 262, 290, 200],
        lines: [
          "First night",
          "Friday, May 7",
          "Pick up keys at 4",
          "Meet at the flat at 6",
          "Walk to the lookout for sunset",
          "Pizza on the way back",
        ],
      },
      {
        id: "photo",
        kind: "photo",
        title: "tram.png",
        box: [14, 312, 236, 196],
        phone: [936, 262, 290, 200],
        image: { src: "/tram.png", alt: "A yellow Lisbon tram beside the Tagus" },
      },
      {
        id: "guests",
        kind: "guests",
        title: "Guests",
        view: "table",
        box: [306, 0, 536, 318],
        phone: [312, 0, 300, 462],
      },
      {
        id: "planner",
        kind: "planner",
        title: "Trip planner",
        box: [322, 362, 236, 234],
        phone: [0, 0, 290, 238],
      },
      {
        id: "arrivals",
        kind: "guests",
        title: "Arrivals",
        view: "calendar",
        box: [594, 348, 272, 248],
        phone: [936, 0, 290, 238],
      },
      {
        id: "room",
        kind: "room",
        title: "Room",
        box: [890, 6, 288, 414],
        phone: [634, 0, 280, 462],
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
          "Print fair",
          "Saturday at the old mill",
          "Table 12, by the windows",
          "Pack the small frames",
          "Borrow Jo's card reader",
        ],
      },
      {
        id: "stock",
        kind: "stock",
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

export const words = {
  added: "Added {name} to this canvas.",
  removed: "Removed {name} from this canvas only.",
  undo: "Undo",
  emptyTitle: "New canvas",
  emptyBody: "Use + to add a note, list or app.",
  newNote: "Start writing…",
  roomPlaceholder: "Message the Room…",
  library: "Library",
  reset: "Reset demo",
  plannerLede: "deposits paid",
};
