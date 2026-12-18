// Deterministic canvas-scale fixtures: a fresh workspace and a mature home with many canvases, notes,
// a Document Collection, apps, a multi-page PDF and the specs for a Data Collection and Sketch ink.
// Everything here is plain Node so the generator and its tests run without node_modules.
//
// The disk fixture is written first. Canvas markers start with only their Room and browser cards,
// because a widget card needs a work reference that only a running engine can mint. The harness then
// runs canvas-scale-seed.mjs (seed-dataset, seed-drawings, mint-links) and calls writeCanvasMarkers
// with the minted references to place every widget.
import { createHash } from "node:crypto";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import process from "node:process";

export const TIERS = Object.freeze({
  tiny: Object.freeze({
    activeCanvases: 8,
    settledCanvases: 12,
    deletedCanvases: 2,
    totalFiles: 260,
    docRecords: 80,
    dataRecords: 40,
    apps: 4,
    sketchElements: 200,
    pdfPages: 10,
  }),
  medium: Object.freeze({
    activeCanvases: 25,
    settledCanvases: 75,
    deletedCanvases: 5,
    totalFiles: 2200,
    docRecords: 800,
    dataRecords: 200,
    apps: 8,
    sketchElements: 800,
    pdfPages: 30,
  }),
  mature: Object.freeze({
    activeCanvases: 100,
    settledCanvases: 150,
    deletedCanvases: 10,
    totalFiles: 5200,
    docRecords: 2000,
    dataRecords: 500,
    apps: 10,
    sketchElements: 1500,
    pdfPages: 50,
  }),
});

export const DEFAULT_SEED = 20261218;
export const DEFAULT_BROWSER_BASE_URL = "http://127.0.0.1:41999";
export const MANIFEST_NAME = "fixture-manifest.json";
export const WORKSPACE_DIR_NAME = "workspace";

// Paths inside the workspace.
export const PATHS = Object.freeze({
  benchNote: "Library/Notes/bench-note.md",
  smallNote: "Library/Notes/small.md",
  largeNote: "Library/Notes/large.md",
  notesRoot: "Library/Notes",
  orders: "Library/Orders",
  pdf: "Library/Docs/large-report.pdf",
  appsRoot: "Library/Apps",
  // The table widget shows a Data Collection: a Document Collection link opens as `collection`,
  // which canvasLayout.widgetSource does not place. The seed CLI creates this one.
  stock: "Library/Stock",
});

// The Data Collection's ids, fixed so links, views and the app contract are stable across runs.
const fixedUuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DATASET_ID = fixedUuid(1);
const TABLE_ID = fixedUuid(2);
const ID_FIELD = fixedUuid(10);
const DATA_FIELDS = [
  ["Name", "text", "name"],
  ["Status", "text", "status"],
  ["Qty", "number", "qty"],
  ["Price", "number", "price"],
  ["Shipped", "checkbox", "shipped"],
  ["Notes", "text", "notes"],
];
const DATA_FIELD_ID = new Map(DATA_FIELDS.map(([name], index) => [name, fixedUuid(11 + index)]));
const DATA_OPERATION_IDS = { list: fixedUuid(200), create: fixedUuid(201), edit: fixedUuid(202) };

// Canvas styles CanvasFooter offers.
const PALETTE = ["Paper", "Mint", "Dusk", "Lakeside"];
const DRAWING_TYPES = ["rectangle", "ellipse", "diamond", "text", "arrow", "line"];
const WORK_REFERENCE = /^[A-Za-z0-9_-]{43}$/u;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const WORDS = [
  "atlas",
  "bramble",
  "cedar",
  "delta",
  "ember",
  "fjord",
  "garnet",
  "harbor",
  "indigo",
  "juniper",
  "kestrel",
  "lantern",
  "meadow",
  "nimbus",
  "orchard",
  "pebble",
  "quartz",
  "ridge",
  "saffron",
  "tundra",
  "umber",
  "vale",
  "willow",
  "yarrow",
  "zephyr",
];
const CANVAS_TOPICS = [
  "Launch plan",
  "Fair stock",
  "Weekly review",
  "Hiring loop",
  "Roadmap",
  "Research notes",
  "Shop floor",
  "Print fair",
  "Retro",
  "Vendor calls",
  "Budget",
  "Content calendar",
];
const ICONS = ["📝", "📌", "📦", "🧭", "🗂️", "✅"];

// Card sizes by kind, inside the Layout bounds of 240-8000 by 160-8000.
const CARD_SIZE = {
  room: { width: 420, height: 640 },
  file: { width: 560, height: 480 },
  pdf: { width: 640, height: 820 },
  app: { width: 520, height: 420 },
  table: { width: 720, height: 420 },
  browser: { width: 800, height: 560 },
};

export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

/** A UUID in version 4 form (version nibble 4, variant 8-b) from the generator's next 16 bytes. */
export function uuidFrom(random) {
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 16; index += 4) {
    const word = Math.floor(random() * 0x1_0000_0000) >>> 0;
    bytes[index] = word >>> 24;
    bytes[index + 1] = (word >>> 16) & 0xff;
    bytes[index + 2] = (word >>> 8) & 0xff;
    bytes[index + 3] = word & 0xff;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const isUuidV4 = (value) => typeof value === "string" && UUID_V4.test(value);

const pad = (value, width) => String(value).padStart(width, "0");
const pick = (random, items) => items[Math.floor(random() * items.length)];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const derivedSeed = (seed, salt) => (Math.imul(seed >>> 0, 0x9e3779b1) ^ salt) >>> 0;

// The engine accepts `rec_` plus 26 lowercase base32 characters, as packaged-surfaces.recordId does.
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
export function recordId(seed) {
  const bytes = createHash("sha256").update(seed).digest().subarray(0, 16);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(value >>> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  return `rec_${bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out}`;
}

export function resolveTierConfig(tier = "mature", overrides = {}) {
  const base = TIERS[tier];
  if (!base) throw new Error(`Unknown tier ${tier}. Use ${Object.keys(TIERS).join(", ")}.`);
  const config = { ...base };
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (!(key in base)) throw new Error(`Unknown tier setting ${key}.`);
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error(`${key} must be a non-negative integer, received ${value}.`);
    config[key] = value;
  }
  if (config.activeCanvases < 5)
    throw new Error(
      `activeCanvases must be at least 5 for the hero canvases, received ${config.activeCanvases}.`,
    );
  if (config.settledCanvases < 1)
    throw new Error(`settledCanvases must be at least 1, received ${config.settledCanvases}.`);
  if (config.pdfPages < 1) throw new Error(`pdfPages must be at least 1.`);
  if (config.apps > 99) throw new Error(`apps must be at most 99, received ${config.apps}.`);
  return { tier, ...config };
}

// ---------------------------------------------------------------------------------------------
// PDF

const PDF_PAGE = { width: 612, height: 792 };
const pdfText = (value) => value.replace(/[\\()]/g, (char) => `\\${char}`);

function pdfPageContent(pageNumber, pages, random) {
  const lines = ["q", "0.82 0.85 0.9 RG", "0.5 w"];
  for (let x = 36; x < PDF_PAGE.width; x += 36) lines.push(`${x} 36 m ${x} 756 l S`);
  for (let y = 36; y <= 756; y += 36) lines.push(`36 ${y} m 576 ${y} l S`);
  const hue = (pageNumber * 37) % 100;
  lines.push(
    `${(0.2 + hue / 200).toFixed(3)} 0.35 0.65 RG`,
    "2 w",
    `72 ${520 - (pageNumber % 5) * 20} 468 120 re S`,
    `72 300 m 540 ${300 + Math.floor(random() * 120)} l S`,
    "Q",
    "BT",
    "/F1 22 Tf",
    "72 720 Td",
    `(${pdfText(`Scale report page ${pageNumber} of ${pages}`)}) Tj`,
    "/F1 11 Tf",
    "0 -28 Td",
  );
  for (let line = 0; line < 18; line += 1) {
    const words = Array.from({ length: 9 }, () => pick(random, WORDS)).join(" ");
    lines.push(`(${pdfText(`${pad(line + 1, 2)}. ${words}`)}) Tj`, "0 -15 Td");
  }
  lines.push("ET");
  return lines.join("\n");
}

/** A PDF 1.4 document with `pages` pages of vector grid lines and Helvetica text, with an exact xref. */
export function createPdfBytes({ pages = 50, seed = 1 } = {}) {
  if (!Number.isSafeInteger(pages) || pages < 1)
    throw new Error("pages must be a positive integer.");
  const random = mulberry32(derivedSeed(seed, 0x9df));
  const objects = [];
  const pageObject = (index) => 4 + index * 2;
  const kids = Array.from({ length: pages }, (_, index) => `${pageObject(index)} 0 R`).join(" ");
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  for (let index = 0; index < pages; index += 1) {
    const content = pdfPageContent(index + 1, pages, random);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PDF_PAGE.width} ${PDF_PAGE.height}] ` +
        `/Resources << /Font << /F1 3 0 R >> >> /Contents ${pageObject(index) + 1} 0 R >>`,
    );
    objects.push(
      `<< /Length ${Buffer.byteLength(content, "utf8")} >>\nstream\n${content}\nendstream`,
    );
  }
  // The binary comment marks the file as binary for transfer tools, as the spec recommends.
  const chunks = [
    Buffer.from("%PDF-1.4\n", "latin1"),
    Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]),
  ];
  let offset = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const offsets = [];
  objects.forEach((body, index) => {
    const chunk = Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`, "utf8");
    offsets.push(offset);
    chunks.push(chunk);
    offset += chunk.length;
  });
  const xrefOffset = offset;
  const xref = [
    "xref",
    `0 ${objects.length + 1}`,
    "0000000000 65535 f ",
    ...offsets.map((value) => `${pad(value, 10)} 00000 n `),
    "trailer",
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    "startxref",
    String(xrefOffset),
    "%%EOF",
    "",
  ].join("\n");
  chunks.push(Buffer.from(xref, "latin1"));
  return new Uint8Array(Buffer.concat(chunks));
}

// ---------------------------------------------------------------------------------------------
// Sketch ink

/** Drawing elements that DrawingElementInput accepts, laid out in a loose grid inside ±10000. */
export function buildDrawingElements({ count = 1500, seed = 1 } = {}) {
  if (!Number.isSafeInteger(count) || count < 0)
    throw new Error("count must be a non-negative integer.");
  const random = mulberry32(derivedSeed(seed, 0xd4a));
  const columns = Math.max(1, Math.ceil(Math.sqrt(count)));
  const spacing = Math.min(260, Math.floor((2 * 9_000) / columns));
  const origin = -Math.floor((columns * spacing) / 2);
  const prefix = `s${(seed >>> 0).toString(36)}`;
  const colors = ["#1e1e1e", "#1971c2", "#2f9e44", "#e03131", "#f08c00", "#6741d9"];
  const fills = ["transparent", "#a5d8ff", "#b2f2bb", "#ffc9c9", "#ffec99"];
  const elements = [];
  for (let index = 0; index < count; index += 1) {
    const type = DRAWING_TYPES[index % DRAWING_TYPES.length];
    const column = index % columns;
    const row = Math.floor(index / columns);
    const x = origin + column * spacing + Math.floor(random() * 20);
    const y = origin + row * spacing + Math.floor(random() * 20);
    const width = 60 + Math.floor(random() * Math.max(1, spacing - 100));
    const height = 40 + Math.floor(random() * Math.max(1, spacing - 100));
    const element = {
      id: `${prefix}-${type}-${pad(index, 5)}`,
      type,
      x,
      y,
      strokeColor: pick(random, colors),
    };
    if (type === "arrow" || type === "line") {
      element.points = [
        [0, 0],
        [width, Math.floor(random() * height) - Math.floor(height / 2)],
      ];
    } else if (type === "text") {
      element.text = `${pick(random, WORDS)} ${pick(random, WORDS)} ${index}`;
    } else {
      element.width = width;
      element.height = height;
      if (type !== "frame") element.backgroundColor = pick(random, fills);
    }
    elements.push(element);
  }
  return elements;
}

// ---------------------------------------------------------------------------------------------
// Canvas layouts

const CREDENTIALS_FREE_HTTP = (value) => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.hostname.length > 0 &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
};

/** The problems Layout in packages/workspace-contracts/src/canvas.ts would report, mirrored without zod. */
export function validateCanvasLayout(layout) {
  const problems = [];
  const keys = new Set([
    "version",
    "deleted",
    "id",
    "title",
    "autoTitle",
    "channelName",
    "roomId",
    "cards",
  ]);
  for (const key of Object.keys(layout)) if (!keys.has(key)) problems.push(`unknown key ${key}`);
  if (layout.version !== 1) problems.push("version must be 1");
  if (layout.deleted !== undefined && layout.deleted !== true)
    problems.push("deleted must be true");
  if (!isUuidV4(layout.id)) problems.push("id must be a uuid");
  const title = typeof layout.title === "string" ? layout.title.trim() : "";
  if (title.length < 1 || title.length > 64) problems.push("title must be 1-64 characters");
  if (
    typeof layout.channelName !== "string" ||
    layout.channelName.length < 1 ||
    layout.channelName.length > 80
  )
    problems.push("channelName must be 1-80 characters");
  if (
    layout.roomId !== null &&
    (typeof layout.roomId !== "string" || !layout.roomId || layout.roomId.length > 256)
  )
    problems.push("roomId must be null or 1-256 characters");
  if (!Array.isArray(layout.cards)) return [...problems, "cards must be an array"];
  const seen = new Set();
  let rooms = 0;
  for (const card of layout.cards) {
    if (!isUuidV4(card.id)) problems.push(`card id ${card.id} must be a uuid`);
    if (seen.has(card.id)) problems.push(`duplicate card id ${card.id}`);
    seen.add(card.id);
    if (!Number.isInteger(card.z) || card.z < 0)
      problems.push(`card ${card.id} z must be a non-negative integer`);
    const { x, y, width, height } = card.bounds ?? {};
    if (!(Math.abs(x) <= 1_000_000 && Math.abs(y) <= 1_000_000))
      problems.push(`card ${card.id} position is out of range`);
    if (!(width >= 240 && width <= 8000 && height >= 160 && height <= 8000))
      problems.push(`card ${card.id} size ${width}x${height} is out of range`);
    if (card.reference === "room") {
      rooms += 1;
      const extra = Object.keys(card).filter(
        (key) => !["id", "reference", "z", "bounds", "sticky", "view"].includes(key),
      );
      if (extra.length) problems.push(`room card has unknown keys ${extra.join(", ")}`);
    } else if (card.reference === "browser") {
      if (!CREDENTIALS_FREE_HTTP(card.browser?.url))
        problems.push(`browser card ${card.id} has an unusable url`);
    } else if (!WORK_REFERENCE.test(card.reference)) {
      problems.push(`card ${card.id} reference ${card.reference} is not a work reference`);
    }
  }
  if (rooms > 1) problems.push("a canvas holds at most one Room");
  return problems;
}

const referenceFrom = (referenceMap, key) =>
  referenceMap instanceof Map ? referenceMap.get(key) : referenceMap?.[key];

/**
 * The canvas.dohc.json text for a planned canvas. Work widgets take their reference from
 * `referenceMap` (Map or object, keyed by the widget's target key). With `partial`, widgets without
 * a reference yet are left out; otherwise a missing reference is an error.
 */
export function buildCanvasLayoutJson({
  canvas,
  roomId = null,
  referenceMap = {},
  partial = false,
}) {
  const cards = [];
  for (const widget of canvas.widgets) {
    const placed = { id: widget.cardId, z: widget.z, bounds: { ...widget.bounds } };
    if (widget.kind === "room")
      cards.push({ id: placed.id, reference: "room", z: placed.z, bounds: placed.bounds });
    else if (widget.kind === "browser")
      cards.push({
        id: placed.id,
        reference: "browser",
        z: placed.z,
        bounds: placed.bounds,
        browser: { url: widget.url, title: widget.title },
      });
    else {
      const reference = referenceFrom(referenceMap, widget.key);
      if (reference === undefined) {
        if (partial) continue;
        throw new Error(`No work reference for ${widget.key} on canvas ${canvas.id}.`);
      }
      if (!WORK_REFERENCE.test(reference))
        throw new Error(
          `Work reference for ${widget.key} is not 43 URL-safe characters: ${reference}`,
        );
      cards.push({ id: placed.id, reference, z: placed.z, bounds: placed.bounds });
    }
  }
  const layout = {
    version: 1,
    ...(canvas.state === "deleted" ? { deleted: true } : {}),
    id: canvas.id,
    title: canvas.title,
    channelName: canvas.channelName,
    roomId,
    cards,
  };
  const problems = validateCanvasLayout(layout);
  if (problems.length) throw new Error(`Canvas ${canvas.id} is invalid: ${problems.join("; ")}`);
  return `${JSON.stringify(layout, null, 2)}\n`;
}

// ---------------------------------------------------------------------------------------------
// Workspace content

function paragraph(random, index, words = 28) {
  const body = Array.from({ length: words }, () => pick(random, WORDS)).join(" ");
  return `Paragraph ${index + 1}: ${body.charAt(0).toUpperCase()}${body.slice(1)}.`;
}

function noteWithParagraphs(title, count, random) {
  const parts = [`# ${title}`, ""];
  for (let index = 0; index < count; index += 1) {
    if (index % 20 === 0) parts.push(`## Section ${index / 20 + 1}`, "");
    parts.push(paragraph(random, index), "");
  }
  return parts.join("\n");
}

function areaNote(index, random, linkTargets) {
  const title = `${pick(random, CANVAS_TOPICS)} ${pad(index, 4)}`;
  const icon = index % 7 === 0 ? `---\nicon: "${ICONS[index % ICONS.length]}"\n---\n` : "";
  const link = linkTargets.length ? `\n\nSee [[${pick(random, linkTargets)}]].` : "";
  return `${icon}# ${title}\n\n${paragraph(random, 0, 18)}\n\n${paragraph(random, 1, 12)}${link}\n`;
}

const ORDERS_YAML =
  "version: 1\nname: Orders\nfields:\n  Name:\n    type: text\n  Status:\n    type: select\n    options: [Todo, Doing, Done]\n  Priority:\n    type: number\n  Done:\n    type: checkbox\n  Due:\n    type: date\nviews:\n  - name: Table\n    kind: table\n";
const STATUSES = ["Todo", "Doing", "Done"];

// The same record format as packaged-surfaces.collectionFixtureFiles, under Library/Orders.
function ordersFiles(count) {
  const files = [{ path: `${PATHS.orders}/collection.yaml`, contents: ORDERS_YAML }];
  for (let n = 1; n <= count; n += 1) {
    const due = `2026-${pad(1 + (n % 12), 2)}-${pad(1 + (n % 28), 2)}`;
    files.push({
      path: `${PATHS.orders}/order-${pad(n, 6)}.md`,
      contents: `---\nid: ${recordId(`${PATHS.orders}/${n}`)}\nName: Order ${n}\nStatus: ${STATUSES[n % 3]}\nPriority: ${n % 5}\nDone: ${n % 2 === 0}\nDue: "${due}"\n---\n# Order ${n}\n\nPerformance text.\n`,
    });
  }
  return files;
}

const appNumber = (n) => pad(n, 2);
export const appPath = (n) => `${PATHS.appsRoot}/app-${appNumber(n)}`;

function appIndexHtml(n) {
  const number = appNumber(n);
  // app-01..app-04 keep a 250 ms ticker that also paints on the next frame, so the cost of an app
  // left running on a hidden canvas shows up in CPU samples. data-ticker and data-ticks expose it.
  const ticker = n <= 4;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Scale App ${number}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; padding: 16px; background: Canvas; color: CanvasText; }
  main { display: grid; gap: 12px; }
  button { font: inherit; padding: 6px 12px; }
  output { font-variant-numeric: tabular-nums; }
  .bar { height: 6px; background: #1971c2; transition: width 120ms linear; }
</style>
</head>
<body data-scale-app="${number}" data-ticker="${ticker ? "on" : "none"}" data-ticks="0">
<main>
  <h1>Scale App ${number}</h1>
  <p>Count: <output id="count">0</output></p>
  <button type="button" id="increment">Add one</button>
  ${ticker ? '<button type="button" id="ticker">Pause ticker</button>\n  <p>Ticks: <output id="ticks">0</output></p>\n  <div class="bar" id="bar" style="width: 0%"></div>' : ""}
  <pre id="state">{"count":0}</pre>
</main>
<script>
  const state = { count: 0, ticks: 0, ticking: ${ticker} };
  const show = () => {
    document.getElementById("count").textContent = String(state.count);
    document.getElementById("state").textContent = JSON.stringify(state);
    document.body.dataset.count = String(state.count);
  };
  document.getElementById("increment").addEventListener("click", () => {
    state.count += 1;
    show();
  });
${
  ticker
    ? `  let timer = 0;
  const tick = () => {
    state.ticks += 1;
    requestAnimationFrame(() => {
      document.getElementById("ticks").textContent = String(state.ticks);
      document.getElementById("bar").style.width = (state.ticks % 100) + "%";
      document.body.dataset.ticks = String(state.ticks);
      show();
    });
  };
  const start = () => { timer = setInterval(tick, 250); };
  const stop = () => { clearInterval(timer); timer = 0; };
  document.getElementById("ticker").addEventListener("click", (event) => {
    state.ticking = !state.ticking;
    if (state.ticking) start(); else stop();
    document.body.dataset.ticker = state.ticking ? "on" : "off";
    event.currentTarget.textContent = state.ticking ? "Pause ticker" : "Resume ticker";
  });
  start();
`
    : ""
}  show();
</script>
</body>
</html>
`;
}

function appFiles(count) {
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    return [
      {
        path: `${appPath(n)}/dohc.json`,
        contents: `${JSON.stringify({ version: 1, type: "app", title: `Scale App ${appNumber(n)}` }, null, 2)}\n`,
      },
      {
        path: `${appPath(n)}/app.publish.json`,
        contents: `${JSON.stringify({ version: 1, entryPath: "index.html", inputs: ["index.html"] }, null, 2)}\n`,
      },
      { path: `${appPath(n)}/index.html`, contents: appIndexHtml(n) },
    ];
  }).flat();
}

/** The Data Collection the seed CLI creates: one Stock table and its list, create and edit operations. */
function datasetSpecFor(config, random) {
  const columns = DATA_FIELDS.map(([name, type, sqlColumn]) => ({
    fieldId: DATA_FIELD_ID.get(name),
    name,
    sqlColumn,
    type,
    required: false,
    unique: false,
  }));
  const all = columns.map((field) => field.fieldId);
  const definition = {
    formatVersion: 1,
    datasetId: DATASET_ID,
    name: "Stock",
    schemaPath: `${PATHS.stock}/schema.sql`,
    operationsPath: `${PATHS.stock}/operations.js`,
    tables: [
      {
        tableId: TABLE_ID,
        name: "Stock",
        sqlName: "records",
        primaryKey: "id",
        fields: [
          {
            fieldId: ID_FIELD,
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          ...columns,
        ],
      },
    ],
    operations: [
      {
        operationId: DATA_OPERATION_IDS.list,
        name: "records.list",
        label: "View",
        tableId: TABLE_ID,
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [ID_FIELD, ...all],
      },
      {
        operationId: DATA_OPERATION_IDS.create,
        name: "records.create",
        label: "Create",
        tableId: TABLE_ID,
        kind: "create",
        access: "owner",
        readOnly: false,
        fieldIds: [ID_FIELD, ...all],
      },
      {
        operationId: DATA_OPERATION_IDS.edit,
        name: "records.edit",
        label: "Edit",
        tableId: TABLE_ID,
        kind: "edit",
        access: "owner",
        readOnly: false,
        fieldIds: all,
      },
    ],
  };
  const field = (name) => DATA_FIELD_ID.get(name);
  const records = Array.from({ length: config.dataRecords }, (_, index) => ({
    [ID_FIELD]: `SKU-${pad(index + 1, 5)}`,
    [field("Name")]: `${pick(random, WORDS)} ${pick(random, WORDS)}`,
    [field("Status")]: STATUSES[index % 3],
    [field("Qty")]: Math.floor(random() * 500),
    [field("Price")]: Math.round(random() * 20_000) / 100,
    [field("Shipped")]: index % 4 === 0,
    [field("Notes")]: paragraph(random, index, 8),
  }));
  return {
    datasetPath: `${PATHS.stock}/dataset.json`,
    folder: PATHS.stock,
    datasetId: DATASET_ID,
    tableId: TABLE_ID,
    idFieldId: ID_FIELD,
    createOperationId: DATA_OPERATION_IDS.create,
    listOperationId: DATA_OPERATION_IDS.list,
    definition,
    records,
  };
}

// ---------------------------------------------------------------------------------------------
// Canvas plan

const fileTarget = (path) => ({
  kind: path.endsWith(".pdf") ? "pdf" : "file",
  key: `file:${path}`,
  path,
});
const appTarget = (path) => ({ kind: "app", key: `app:${path}`, path });
const tableTarget = () => ({
  kind: "table",
  key: `table:${PATHS.stock}`,
  path: PATHS.stock,
  table: TABLE_ID,
});
const browserTarget = (url, title) => ({ kind: "browser", url, title });
const ROOM = { kind: "room" };

// Places widgets left to right in rows of four, the Room first, each with its own card id and z.
function placeWidgets(targets, random) {
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  return targets.map((target, index) => {
    const size = CARD_SIZE[target.kind];
    if (index > 0 && index % 4 === 0) {
      x = 0;
      y += rowHeight + 80;
      rowHeight = 0;
    }
    const bounds = { x, y, width: size.width, height: size.height };
    x += size.width + 64 + Math.floor(random() * 32);
    rowHeight = Math.max(rowHeight, size.height);
    return { ...target, cardId: uuidFrom(random), z: index, bounds };
  });
}

function planCanvases(config, { seed, browserBaseUrl, notePool }) {
  const random = mulberry32(derivedSeed(seed, 0xca7));
  const app = (n) => (n <= config.apps ? [appTarget(appPath(n))] : []);
  const browser = (id) => browserTarget(`${browserBaseUrl}/page?id=${id}`, `Fixture page ${id}`);
  const pdf = fileTarget(PATHS.pdf);
  const table = tableTarget();
  const notes = (count) => Array.from({ length: count }, () => fileTarget(pick(random, notePool)));
  const canvases = [];
  const add = (role, state, title, targets, { hasInk = false } = {}) => {
    const id = uuidFrom(random);
    const folder = `canvas-${id}`;
    const unique = [];
    const seen = new Set();
    for (const target of targets) {
      const key = target.key ?? target.url ?? "room";
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(target);
    }
    const canvas = {
      id,
      role,
      state,
      title,
      channelName: `${title.trim()} ${id.slice(0, 12)}`,
      folder,
      marker: `${folder}/canvas.dohc.json`,
      hasInk,
      inkPath: hasInk ? `${folder}/Drawing-${id}.excalidraw` : null,
      widgets: placeWidgets(unique, random),
    };
    canvases.push(canvas);
    return canvas;
  };

  const heroes = {};
  heroes.primary = add("primary", "active", "Primary", [
    ROOM,
    fileTarget(PATHS.benchNote),
    fileTarget(PATHS.smallNote),
    table,
    ...app(1),
  ]);
  heroes.heavy = add(
    "heavy",
    "active",
    "Heavy",
    [
      ROOM,
      pdf,
      fileTarget(PATHS.largeNote),
      ...app(2),
      ...app(3),
      browser("heavy-1"),
      browser("heavy-2"),
      table,
    ],
    { hasInk: true },
  );
  heroes.warm = add("warm", "active", "Warm", [
    ROOM,
    fileTarget(PATHS.smallNote),
    table,
    ...app(4),
  ]);
  heroes.cold = add("cold", "active", "Cold", [ROOM, ...notes(4), table, ...app(5)]);
  heroes.settleTarget = add(
    "settleTarget",
    "active",
    "Settle target",
    [
      ROOM,
      pdf,
      ...app(6),
      ...app(7),
      browser("settle-1"),
      browser("settle-2"),
      fileTarget(PATHS.benchNote),
      table,
    ],
    { hasInk: true },
  );
  let activeLeft = config.activeCanvases - 5;
  // The apps no hero holds go on their own active canvases, so switching through every active canvas
  // runs all of them and reaches the renderer's cap on live app views.
  for (let n = 9; n <= config.apps && activeLeft > 0; n += 1) {
    const role = `overflow${n - 8}`;
    heroes[role] = add(role, "active", `Apps ${appNumber(n)}`, [
      ROOM,
      ...app(n),
      ...notes(2),
      table,
      browser(`overflow-${n}`),
    ]);
    activeLeft -= 1;
  }

  let fillerIndex = 0;
  const filler = (state) => {
    fillerIndex += 1;
    const title = `${pick(random, CANVAS_TOPICS)} ${pad(fillerIndex, 3)}`;
    const count = 3 + Math.floor(random() * 8);
    const targets = new Map();
    if (random() < 0.6) targets.set("room", ROOM);
    // Duplicates are skipped, so cap the draws in case the pools are tiny.
    for (let draw = 0; targets.size < count && draw < count * 20; draw += 1) {
      const roll = random();
      let target;
      if (roll < 0.62) target = fileTarget(pick(random, notePool));
      else if (roll < 0.78) target = table;
      else if (roll < 0.86) target = pdf;
      else if ((roll < 0.94 || state !== "active") && config.docRecords > 0)
        target = fileTarget(
          `${PATHS.orders}/order-${pad(1 + Math.floor(random() * config.docRecords), 6)}.md`,
        );
      else target = browser(`c${fillerIndex}-${targets.size}`);
      targets.set(target.key ?? target.url, target);
    }
    return add(`filler-${state}`, state, title, [...targets.values()]);
  };
  for (let index = 0; index < activeLeft; index += 1) filler("active");
  heroes.settledHero = add("settledHero", "settled", "Settled hero", [
    ROOM,
    fileTarget(PATHS.smallNote),
    pdf,
    ...app(8),
  ]);
  for (let index = 1; index < config.settledCanvases; index += 1) filler("settled");
  for (let index = 0; index < config.deletedCanvases; index += 1) filler("deleted");
  return { canvases, heroes };
}

// ---------------------------------------------------------------------------------------------
// Disk writing

function safeRoot(rootDir) {
  if (!rootDir) throw new Error("rootDir is required.");
  const root = resolve(rootDir);
  const cwd = resolve(process.cwd());
  const fromRoot = relative(root, cwd);
  const containsCwd = fromRoot === "" || (!fromRoot.startsWith("..") && !isAbsolute(fromRoot));
  if (root === parse(root).root || containsCwd)
    throw new Error(
      `Refusing to write a fixture into ${root}: it holds the current folder or is a drive root.`,
    );
  return root;
}

const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

// Replaces only a workspace this generator wrote before, which its manifest beside it marks.
async function freshWorkspaceDir(rootDir) {
  const root = safeRoot(rootDir);
  const workspaceDir = join(root, WORKSPACE_DIR_NAME);
  const manifestPath = join(root, MANIFEST_NAME);
  if (await exists(workspaceDir)) {
    if (!(await exists(manifestPath)))
      throw new Error(
        `Refusing to replace ${workspaceDir}: no ${MANIFEST_NAME} beside it shows this generator wrote it.`,
      );
    await rm(workspaceDir, { recursive: true, force: true });
  }
  await rm(manifestPath, { force: true });
  await mkdir(workspaceDir, { recursive: true });
  return { root, workspaceDir, manifestPath };
}

async function writeFiles(root, files, concurrency = 64) {
  const directories = new Set(files.map((file) => dirname(join(root, file.path))));
  for (const directory of [...directories].sort()) await mkdir(directory, { recursive: true });
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, files.length) }, async () => {
      while (next < files.length) {
        const file = files[next];
        next += 1;
        await writeFile(join(root, file.path), file.contents);
      }
    }),
  );
}

const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const digestOf = (entries) =>
  sha256(entries.map((entry) => `${entry.path}\0${entry.sha256}\n`).join(""));

function digestFiles(files) {
  const entries = files
    .map((file) => {
      const bytes =
        typeof file.contents === "string" ? Buffer.from(file.contents, "utf8") : file.contents;
      return { path: file.path, bytes: bytes.length, sha256: sha256(bytes) };
    })
    .sort(byPath);
  return {
    files: entries.length,
    bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    sha256: digestOf(entries),
    entries,
  };
}

function manifestFor({ kind, seed, config, groups, keyFiles, extra }) {
  const summary = Object.fromEntries(
    Object.entries(groups).map(([name, digest]) => [
      name,
      { files: digest.files, bytes: digest.bytes, sha256: digest.sha256 },
    ]),
  );
  const all = Object.values(groups)
    .flatMap((digest) => digest.entries)
    .sort(byPath);
  return {
    schemaVersion: 1,
    kind,
    seed,
    ...(config ? { tier: config.tier, config } : {}),
    totals: {
      files: all.length,
      bytes: all.reduce((sum, entry) => sum + entry.bytes, 0),
      sha256: digestOf(all),
    },
    groups: summary,
    keyFiles: all.filter((entry) => keyFiles.has(entry.path)),
    ...extra,
  };
}

/** A clean workspace with one starter page, for first-run and empty-home journeys. */
export async function writeFreshWorkspace({ rootDir, seed = DEFAULT_SEED } = {}) {
  const { workspaceDir, manifestPath } = await freshWorkspaceDir(rootDir);
  const files = [
    {
      path: "starter.md",
      contents: `# Starter\n\nA fresh home for canvas-scale runs (seed ${seed}).\n`,
    },
  ];
  await writeFiles(workspaceDir, files);
  const manifest = manifestFor({
    kind: "canvas-scale-fresh",
    seed,
    groups: { starter: digestFiles(files) },
    keyFiles: new Set(["starter.md"]),
    extra: {},
  });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { workspaceDir, manifest };
}

const uniqueBy = (items, key) => [...new Map(items.map((item) => [key(item), item])).values()];

/** The mature home: notes, Orders, apps, a PDF, canvas markers, and the specs the seed CLI applies. */
export async function writeMatureDiskFixture({
  rootDir,
  seed = DEFAULT_SEED,
  tier = "mature",
  browserBaseUrl = DEFAULT_BROWSER_BASE_URL,
  overrides = {},
} = {}) {
  if (!CREDENTIALS_FREE_HTTP(browserBaseUrl))
    throw new Error(`browserBaseUrl ${browserBaseUrl} is not a plain http(s) address.`);
  const base = browserBaseUrl.replace(/\/+$/u, "");
  const config = resolveTierConfig(tier, overrides);
  const totalCanvases = config.activeCanvases + config.settledCanvases + config.deletedCanvases;
  const fixedFiles = 3 + 1 + (1 + config.docRecords) + config.apps * 3 + totalCanvases;
  const areaNoteCount = config.totalFiles - fixedFiles;
  if (areaNoteCount < 0)
    throw new Error(
      `totalFiles ${config.totalFiles} is below the ${fixedFiles} files the other settings need.`,
    );

  const contentRandom = mulberry32(derivedSeed(seed, 0x0c0));
  const areaPaths = Array.from(
    { length: areaNoteCount },
    (_, index) =>
      `${PATHS.notesRoot}/area-${pad(Math.floor(index / 100), 2)}/note-${pad(index + 1, 4)}.md`,
  );
  const linkNames = areaPaths.slice(0, 200).map((path) => path.slice(0, -3));
  const noteFiles = [
    { path: PATHS.benchNote, contents: noteWithParagraphs("Bench note", 100, contentRandom) },
    {
      path: PATHS.smallNote,
      contents: `---\nicon: "📝"\n---\n# Small note\n\n${paragraph(contentRandom, 0, 16)}\n\nSee [[bench-note]] and [[large]].\n`,
    },
    { path: PATHS.largeNote, contents: noteWithParagraphs("Large note", 1000, contentRandom) },
    ...areaPaths.map((path, index) => ({
      path,
      contents: areaNote(index + 1, contentRandom, linkNames),
    })),
  ];
  const orders = ordersFiles(config.docRecords);
  const apps = appFiles(config.apps);
  const pdfFiles = [
    { path: PATHS.pdf, contents: createPdfBytes({ pages: config.pdfPages, seed }) },
  ];

  // Widgets on ordinary canvases draw from a pool of popular notes, as real homes reuse a few pages.
  const notePool = [PATHS.smallNote, PATHS.benchNote, ...areaPaths.slice(0, 400)];
  const { canvases, heroes } = planCanvases(config, { seed, browserBaseUrl: base, notePool });
  const markerFiles = canvases.map((canvas) => ({
    path: canvas.marker,
    contents: buildCanvasLayoutJson({ canvas, roomId: null, partial: true }),
  }));
  const { workspaceDir, manifestPath } = await freshWorkspaceDir(rootDir);
  const groups = {
    notes: noteFiles,
    orders,
    apps,
    docs: pdfFiles,
    canvases: markerFiles,
  };
  for (const files of Object.values(groups)) await writeFiles(workspaceDir, files);

  const widgets = canvases.flatMap((canvas) => canvas.widgets);
  const uniqueFileTargets = uniqueBy(
    widgets.filter((w) => w.kind === "file" || w.kind === "pdf"),
    (w) => w.key,
  ).map(({ key, path }) => ({ key, path }));
  const uniqueTableTargets = uniqueBy(
    widgets.filter((w) => w.kind === "table"),
    (w) => w.key,
  ).map(({ key, path, table }) => ({ key, path, table }));
  const appPaths = Array.from({ length: config.apps }, (_, index) => appPath(index + 1));
  const appTargets = appPaths.map((path) => ({ key: `app:${path}`, path }));
  const datasetSpec = datasetSpecFor(config, mulberry32(derivedSeed(seed, 0xda7)));
  const drawingSpecs = canvases
    .filter((canvas) => canvas.hasInk)
    .map((canvas) => ({
      canvasId: canvas.id,
      relativePath: canvas.inkPath,
      elements: buildDrawingElements({
        count:
          canvas.role === "heavy" ? config.sketchElements : Math.min(300, config.sketchElements),
        seed: derivedSeed(seed, canvas.role === "heavy" ? 1 : 2),
      }),
    }));
  const heroCanvases = Object.fromEntries(
    Object.entries(heroes).map(([role, canvas]) => [
      role,
      { id: canvas.id, title: canvas.title, folder: canvas.folder, inkPath: canvas.inkPath },
    ]),
  );
  const byState = (state) =>
    canvases.filter((canvas) => canvas.state === state).map((canvas) => canvas.id);
  const styleRandom = mulberry32(derivedSeed(seed, 0x57e));
  const styles = Object.fromEntries(
    canvases
      .filter((canvas) => canvas.state !== "deleted")
      .map((canvas) => [
        canvas.id,
        canvas.role === "primary" ? "Paper" : pick(styleRandom, PALETTE),
      ]),
  );
  const prefs = {
    current: heroes.primary.id,
    wheelZoom: true,
    styles,
    order: [...byState("active"), ...byState("settled")],
    pinned: [heroes.primary.id],
    settled: byState("settled"),
  };
  const plan = {
    canvases,
    heroCanvases,
    appPaths,
    uniqueFileTargets,
    uniqueTableTargets,
    linkTargets: [...uniqueFileTargets, ...uniqueTableTargets, ...appTargets],
    datasetSpec,
    drawingSpecs,
    /** The value CanvasShell keeps under prefsStorageKey(workspaceId) in localStorage. */
    prefsFor: (workspaceId) => {
      if (!workspaceId)
        throw new Error("prefsFor needs the workspace id the canvas shell keys prefs by.");
      return structuredClone(prefs);
    },
    prefsStorageKey: (workspaceId) => `dohc:canvas:${workspaceId}`,
  };

  const digests = Object.fromEntries(
    Object.entries(groups).map(([name, files]) => [name, digestFiles(files)]),
  );
  const manifest = manifestFor({
    kind: "canvas-scale-mature",
    seed,
    config,
    groups: digests,
    keyFiles: new Set([
      PATHS.benchNote,
      PATHS.smallNote,
      PATHS.largeNote,
      PATHS.pdf,
      `${PATHS.orders}/collection.yaml`,
      ...apps.map((file) => file.path),
    ]),
    extra: {
      browserBaseUrl: base,
      counts: {
        areaNotes: areaNoteCount,
        docRecords: config.docRecords,
        dataRecords: config.dataRecords,
        apps: config.apps,
        pdfPages: config.pdfPages,
        canvases: {
          active: byState("active").length,
          settled: byState("settled").length,
          deleted: byState("deleted").length,
        },
        widgets: widgets.length,
        linkTargets: plan.linkTargets.length,
        drawings: drawingSpecs.map((spec) => ({
          relativePath: spec.relativePath,
          elements: spec.elements.length,
        })),
      },
      heroCanvases,
      canvasIds: canvases.map((canvas) => ({
        id: canvas.id,
        role: canvas.role,
        state: canvas.state,
      })),
      cardIdsSha256: sha256(widgets.map((widget) => widget.cardId).join("\n")),
    },
  });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { workspaceDir, config, plan, manifest };
}

/**
 * Rewrites every canvas marker with all its widgets, once mint-links has returned a reference for each
 * target key. `roomIds` optionally maps canvas id to the Room's chat id.
 */
export async function writeCanvasMarkers({ workspaceDir, plan, referenceMap, roomIds = {} }) {
  const files = plan.canvases.map((canvas) => ({
    path: canvas.marker,
    contents: buildCanvasLayoutJson({ canvas, roomId: roomIds[canvas.id] ?? null, referenceMap }),
  }));
  await writeFiles(workspaceDir, files);
  return digestFiles(files);
}
