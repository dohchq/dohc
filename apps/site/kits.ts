// The example canvases. Everything a preview shows comes from the files people
// download from examples/<slug>, so the two can't drift apart. Only the smaller
// layout for the page and the pictures of bigger apps live here.

import { readFileSync } from "node:fs";
import { basename, resolve, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Marked } from "marked";
import type {
  Box,
  Canvas,
  Cell,
  Field,
  List,
  Lists,
  PaperStyle,
  Seed,
} from "./src/canvas/content.ts";
import { fitCanvas } from "./src/canvas/fit.ts";
import { planeHtml, shellHtml } from "./src/canvas/view.ts";

const EXAMPLES = resolve(import.meta.dirname, "../../examples");

interface Look {
  slug: string;
  paper: PaperStyle;
  /** One box for each widget in canvas.json, in the same order. */
  boxes: readonly Box[];
  /** Phone widths for the tables and boards that need more than 300, by place in canvas.json. */
  wide?: Readonly<Record<number, number>>;
  /** Numbers that get buttons to add or remove one. */
  steps?: readonly string[];
}

/** The app folders that have their own page, with a picture for the preview. */
const PICTURES: Record<string, { page: string; image: string; alt: string }> = {
  lightbox: {
    page: "/examples/lightbox",
    image: "lightbox-studio",
    alt: "The Lightbox studio with a grid of rated photos",
  },
  "lightbox/portal": {
    page: "/examples/lightbox",
    image: "lightbox-gallery",
    alt: "The client gallery with photos to pick from",
  },
  fundraiser: {
    page: "/examples/fundraiser",
    image: "fundraiser-app",
    alt: "The Fundraiser app with its registration form",
  },
  "team-roadmap/roadmap-pm": {
    page: "/examples/team-roadmap",
    image: "roadmap-app",
    alt: "The Roadmap app with work grouped by milestone",
  },
  "team-roadmap/eng-triage": {
    page: "/examples/team-roadmap",
    image: "triage-app",
    alt: "The Triage app with new tasks to estimate",
  },
  "team-roadmap/exec-rollup": {
    page: "/examples/team-roadmap",
    image: "progress-app",
    alt: "The Progress app with totals by status and milestone",
  },
  accounting: {
    page: "/examples/accounting",
    image: "books-app",
    alt: "The Books app with recent entries and the cash balance",
  },
};

const LOOKS: readonly Look[] = [
  {
    slug: "trip",
    paper: "Paper",
    boxes: [
      [0, 0, 270, 600],
      [300, 0, 490, 316],
      [820, 0, 350, 250],
      [300, 340, 490, 260],
      [820, 276, 290, 354],
    ],
  },
  {
    slug: "print-shop",
    paper: "Mint",
    steps: ["Left"],
    wide: { 3: 312 },
    boxes: [
      [0, 0, 300, 376],
      [330, 0, 580, 300],
      [940, 0, 270, 420],
      [330, 330, 480, 300],
    ],
  },
  {
    slug: "photoshoot",
    paper: "Dusk",
    boxes: [
      [0, 0, 270, 400],
      [300, 0, 560, 380],
      [300, 410, 560, 250],
      [890, 0, 320, 460],
    ],
  },
  {
    slug: "pickleball-day",
    paper: "Lakeside",
    boxes: [
      [0, 0, 440, 560],
      [470, 0, 400, 310],
      [470, 336, 400, 260],
      [900, 0, 270, 500],
    ],
  },
  {
    slug: "product",
    paper: "Paper",
    wide: { 3: 330 },
    boxes: [
      [0, 0, 270, 600],
      [300, 0, 500, 285],
      [300, 315, 500, 285],
      [830, 0, 440, 258],
      [830, 288, 310, 312],
    ],
  },
  {
    slug: "bookkeeping",
    paper: "Mint",
    wide: { 2: 412 },
    boxes: [
      [0, 0, 580, 370],
      [610, 0, 440, 370],
      [0, 400, 580, 262],
      [610, 400, 440, 262],
    ],
  },
  {
    slug: "house-move",
    paper: "Lakeside",
    wide: { 3: 400 },
    boxes: [
      [0, 0, 270, 540],
      [300, 0, 520, 290],
      [850, 0, 390, 420],
      [300, 316, 520, 316],
    ],
  },
  {
    slug: "content-calendar",
    paper: "Dusk",
    wide: { 2: 420 },
    boxes: [
      [0, 0, 760, 340],
      [790, 0, 270, 340],
      [0, 370, 1060, 200],
    ],
  },
  {
    slug: "job-search",
    paper: "Paper",
    wide: { 0: 480, 3: 360 },
    boxes: [
      [0, 0, 800, 300],
      [830, 0, 280, 480],
      [0, 330, 380, 260],
      [410, 330, 390, 198],
    ],
  },
];

interface Placed {
  title: string;
  link: { path: string; tableId?: string };
  place: { view?: { kind: "table" | "board" | "calendar" } };
}
interface Recipe {
  name: string;
  lists: string[];
  widgets: Placed[];
}
interface Descriptor {
  tables: {
    name: string;
    sqlName: string;
    fields: {
      name: string;
      sqlColumn: string;
      type: Field["type"];
      options?: string[];
      generated?: string;
    }[];
  }[];
}

export interface Kit {
  slug: string;
  /** The heading and first paragraph of its README. */
  title: string;
  lead: string;
  seed: Seed;
  /** The folders in the download. */
  folders: string[];
  /** The bigger apps on the canvas that have their own page. */
  apps: string[];
  /** Whether it uses pages and lists only. */
  plain: boolean;
}

/** Fills the lists with the same SQL dohc runs, then reads the rows back. */
function readLists(folder: string, steps: readonly string[] = []): Lists {
  const { tables } = JSON.parse(readFileSync(join(folder, "dataset.json"), "utf8")) as Descriptor;
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync(join(folder, "schema.sql"), "utf8"));
    return Object.fromEntries(
      tables.map(({ name, sqlName, fields }): [string, List] => {
        const shown = fields.filter((field) => !field.generated);
        const rows = db.prepare(`SELECT * FROM "${sqlName}" ORDER BY id`).all();
        return [
          name,
          {
            fields: shown.map(({ name, type, options }) => ({
              name,
              type,
              ...(options && { options }),
              ...(steps.includes(name) && { step: true }),
            })),
            rows: rows.map((row) =>
              shown.map(({ sqlColumn, type }): Cell => {
                const value = row[sqlColumn] as string | number | null;
                return type === "checkbox" ? value === 1 : value;
              }),
            ),
          },
        ];
      }),
    );
  } finally {
    db.close();
  }
}

/** Phones show one column after another: a long widget alone, two short ones stacked. */
function phoneBoxes(short: readonly boolean[], wide: Look["wide"]): Box[] {
  let x = 0;
  let half = false;
  return short.map((small, i) => {
    const width = wide?.[i] ?? 300;
    if (half && small) {
      half = false;
      const at = x;
      x += 312;
      return [at, 242, 290, 220];
    }
    if (half) x += 312;
    half = small && short[i + 1] === true;
    const at = x;
    if (!half) x += width + 12;
    return [at, 0, small ? 290 : width, half ? 220 : 462];
  });
}

const notes = new Marked({
  renderer: {
    heading({ tokens, depth }) {
      const level = Math.min(depth + 1, 6);
      return `<h${level}>${this.parser.parseInline(tokens)}</h${level}>`;
    },
    image: ({ href, text }) =>
      `<img src="/${basename(href)}" alt="${text}" width="544" height="344" loading="lazy" decoding="async" draggable="false">`,
  },
});

function readKit({ slug, paper, boxes, wide, steps }: Look): Kit {
  const read = (path: string) => readFileSync(join(EXAMPLES, path), "utf8");
  const { name, lists, widgets } = JSON.parse(read(`${slug}/canvas.json`)) as Recipe;
  const [title, lead] = read(`${slug}/README.md`).split(/\r?\n\r?\n/, 2) as [string, string];
  const phones = phoneBoxes(
    widgets.map(({ place }) => place.view?.kind === "calendar"),
    wide,
  );
  const canvas: Canvas = {
    id: slug,
    name,
    paper,
    arrows: [],
    room: [],
    widgets: widgets.map(({ title, link, place }, i) => {
      const base = { id: `w${i}`, title, box: boxes[i]!, phone: phones[i]! };
      if (link.path.endsWith(".md"))
        return {
          ...base,
          kind: "note",
          html: notes
            .parse(read(link.path), { async: false })
            .replace(/<p>(<img [^>]+>)<\/p>/g, "$1")
            // An editable note keeps line breaks, so leave none between its parts.
            .replace(/(?<=>)\n|\n(?=<|$)/g, "")
            .replaceAll("\n", " "),
        };
      if (link.tableId) return { ...base, kind: "list", list: title, view: place.view!.kind };
      const picture = PICTURES[link.path];
      if (!picture) return { ...base, kind: "app", app: basename(link.path) };
      const src = `/shots/${picture.image}`;
      return {
        ...base,
        kind: "app",
        href: picture.page,
        image: { src: `${src}.webp`, dark: `${src}-dark.webp`, alt: picture.alt },
      };
    }),
  };
  const apps = widgets.flatMap(({ link }) => PICTURES[link.path]?.page ?? []);
  return {
    slug,
    title: title.replace("# ", ""),
    lead,
    seed: { canvases: [canvas], lists: readLists(join(EXAMPLES, slug, "lists"), steps) },
    folders: [...new Set([slug, ...lists.map((path) => path.split("/")[0]!)])],
    apps: [...new Set(apps)],
    plain: canvas.widgets.every(({ kind }) => kind !== "app"),
  };
}

export const kits = LOOKS.map(readKit);

/** A canvas to use on the page. fitCanvas runs beside it, before any script loads. */
export const liveHtml = (seed: Seed) =>
  `${shellHtml(seed)}<script>(${fitCanvas.toString()})(document.querySelector(".cx"))</script>`;

/** A small picture of the same canvas, with nothing to press. */
export function stillHtml({ seed }: Pick<Kit, "seed">): string {
  const canvas = seed.canvases[0]!;
  const ends = canvas.widgets.map(({ box: [x, y, w, h] }) => [x + w, y + h] as const);
  const size = [0, 1].map((side) => Math.max(...ends.map((end) => end[side]!)));
  const plane = planeHtml(canvas, seed.lists)
    .replace(
      /<select [^>]*?(data-tone="\w+")[^>]*>.*?<option selected>(.*?)<\/option>.*?<\/select>/g,
      '<b class="cx-chip" $1>$2</b>',
    )
    .replace(
      / (?:data-(?:cell|key|chip|by|column|canvas)|aria-\w+|role|contenteditable)="[^"]*"/g,
      "",
    );
  return `<div class="cx cx-still" data-paper="${canvas.paper}" style="--wide:${size[0]};--tall:${size[1]}" aria-hidden="true" inert><div class="cx-stage">${plane}</div></div>`;
}
