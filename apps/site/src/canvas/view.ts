// Draws the demo canvas as HTML. The build runs this once so the first canvas
// is on the page before any script loads. The browser runs the same functions
// when something changes.

import { appHtml } from "./apps.ts";
import { choicesHtml, threadHtml, webHtml } from "./garden.ts";
import {
  ROOM_AGENTS,
  words,
  type Ask,
  type Canvas,
  type Cell,
  type Field,
  type List,
  type Lists,
  type ListView,
  type Message,
  type RoomAgent,
  type Seed,
  type Widget,
} from "./content.ts";

const STROKE =
  'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const PATHS = {
  note: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9ZM14 3v6h6M8 13h8M8 17h5"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/>',
  board:
    '<rect x="3" y="4" width="5" height="16" rx="1.5"/><rect x="10" y="4" width="5" height="10" rx="1.5"/><rect x="17" y="4" width="4" height="13" rx="1.5"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  room: '<path d="M20 11.5a7.5 7.5 0 0 1-11 6.6L4 20l1.6-4.4A7.5 7.5 0 1 1 20 11.5Z"/>',
  app: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  photo:
    '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="1.7"/><path d="m4 18 5-4 3 2 4-4 5 5"/>',
  thread:
    '<circle cx="12" cy="12" r="9"/><path d="m14 8.5 5 8.8M10 8.5h10M8 12l5-8.8M10 15.5 5 6.7M14 15.5H4M16 12l-5 8.8"/>',
  web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3.6 4 3.6 14 0 18M12 3c-3.6 4-3.6 14 0 18"/>',
  more: '<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  pen: '<path d="m4 20 1-4.5L16.5 4a2 2 0 0 1 3 3L8 18.5Z"/>',
  fit: '<path d="M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3"/>',
  look: '<path d="M12 3a9 9 0 1 0 0 18c1.5 0 2-1 1.6-2-.6-1.6.4-3 2-3H18a3 3 0 0 0 3-3c0-5.5-4-10-9-10Z"/><path d="M7.5 12h.01M9.5 7.8h.01M14.5 7.5h.01" stroke-width="2.6"/>',
  reset: '<path d="M4 12a8 8 0 1 0 2.5-5.8L4 8.5M4 4v4.5h4.5"/>',
  send: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  agent:
    '<path d="M12 8V4H8"/><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M2 14h2M20 14h2M15 13v2M9 13v2"/>',
  claude: '<path d="M12 6v12M17.2 9 6.8 15M6.8 9l10.4 6"/>',
  codex: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="m7 11 2-2-2-2M11 13h4"/>',
  opencode: '<path d="m18 16 4-4-4-4M6 8l-4 4 4 4M14.5 4l-5 16"/>',
} as const;
export type IconName = keyof typeof PATHS;
export const icon = (name: IconName, size = 17) =>
  `<svg width="${size}" height="${size}" ${STROKE}>${PATHS[name]}</svg>`;

export const esc = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const widgetIcon = (w: Widget): IconName => (w.kind === "list" ? (w.view ?? "table") : w.kind);

const date = (iso: string, style: Intl.DateTimeFormatOptions) =>
  new Date(iso).toLocaleDateString("en-US", { ...style, timeZone: "UTC" });
const shortDate = (iso: string) => date(iso, { month: "short", day: "numeric" });
const face = (name: string) =>
  `<i class="cx-face" data-face="${name.charCodeAt(0) % 5}" aria-hidden="true">${esc(name[0] ?? "")}</i>`;
/** A list of people starts with a Name. Each gets a face. */
const people = (list: List) => list.fields[0]!.name === "Name";

/** Colors a choice by where it comes in the list: waiting first, done last. */
function tone(options: readonly string[], choice: string) {
  if (choice === "Can't come") return "no";
  const at = options.indexOf(choice);
  return choice === "Going" || at === options.length - 1 ? "yes" : ["wait", "next", "soon"][at];
}
// Boards group by Status and calendars use the first date.
const status = (list: List) => list.fields.findIndex((field) => field.name === "Status");
const dates = (list: List) => list.fields.findIndex((field) => field.type === "date");
/** The views a list has the fields for. */
export const viewsOf = (list: List): ListView[] => [
  "table",
  ...(status(list) < 0 ? [] : (["board"] as const)),
  ...(dates(list) < 0 ? [] : (["calendar"] as const)),
];

function cellHtml(field: Field, value: Cell, name: string, path: string, place: string) {
  const key = `data-cell="${path}" data-key="${place}-${path}"`;
  const label = `${esc(name)}: ${esc(field.name)}`;
  switch (field.type) {
    case "select":
      return `<td><select ${key} data-tone="${tone(field.options!, String(value))}" aria-label="${label}">${field.options!.map((o) => `<option${o === value ? " selected" : ""}>${esc(o)}</option>`).join("")}</select></td>`;
    case "date":
      return `<td class="cx-date">${value ? shortDate(String(value)) : ""}</td>`;
    case "checkbox":
      return `<td class="cx-check"><input type="checkbox" ${key} aria-label="${label}"${value ? " checked" : ""}></td>`;
    case "number":
      if (field.step)
        return `<td><span class="cx-count"><button type="button" data-cell="${path}" data-by="-1" data-key="${place}-less-${path}" aria-label="Remove one ${esc(name)}"${value ? "" : " disabled"}>${icon("minus", 13)}</button><output>${value}</output><button type="button" data-cell="${path}" data-by="1" data-key="${place}-more-${path}" aria-label="Add one ${esc(name)}">${icon("plus", 13)}</button></span></td>`;
      return `<td>${field.money ? "$" : ""}${value ?? ""}</td>`;
    default:
      return `<td>${esc(String(value ?? ""))}</td>`;
  }
}

function table(list: List, id: string, place: string) {
  const [, ...rest] = list.fields;
  const rows = list.rows.map((row, r) => {
    const name = String(row[0]);
    const mark = people(list)
      ? face(name)
      : list.art
        ? `<img src="/${list.art[r]}-print.webp" width="44" height="28" alt="" loading="lazy" decoding="async">`
        : "";
    return `<tr><th scope="row">${mark}${esc(name)}</th>${rest.map((field, i) => cellHtml(field, row[i + 1]!, name, `${id}/${r}/${i + 1}`, place)).join("")}</tr>`;
  });
  if (id === "Sales" && !rows.length)
    return `<p class="cx-no-rows">No sales yet. Sell a print on the Print fair canvas.</p>`;
  return `<table class="cx-table"${people(list) ? " data-people" : ""}><thead><tr>${list.fields.map((field) => `<th scope="col">${esc(field.name)}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function board(list: List, id: string, place: string) {
  const by = status(list);
  const field = list.fields[by]!;
  // Two more details fit under the name.
  const details = list.fields.flatMap(({ type }, i) =>
    i && i !== by && (type === "text" || type === "date" || type === "select") ? [i] : [],
  );
  return `<div class="cx-board" style="--columns:${field.options!.length}">${field
    .options!.map((option) => {
      const cards = list.rows.flatMap((row, r) => {
        if (row[by] !== option) return [];
        const name = esc(String(row[0]));
        const more = details
          .filter((i) => row[i])
          .slice(0, 2)
          .map((i) =>
            list.fields[i]!.type === "date" ? shortDate(String(row[i])) : esc(String(row[i])),
          );
        return `<button type="button" data-chip="${id}/${r}/${by}" data-key="${place}-chip-${r}" aria-label="${name}, ${esc(option)}. Use the left or right arrow to change ${esc(field.name)}">${people(list) ? face(String(row[0])) : ""}<span>${name}<small>${more.join(" · ")}</small></span></button>`;
      });
      return `<section data-column="${esc(option)}"><h3 data-tone="${tone(field.options!, option)}">${esc(option)}<b>${cards.length}</b></h3>${cards.join("")}</section>`;
    })
    .join("")}</div>`;
}

const DAY = 864e5;
function calendar(list: List) {
  const at = dates(list);
  const rows = list.rows.filter((row) => row[at] && !(list.skip && row.includes(list.skip)));
  const all = list.rows.flatMap((row) => (row[at] ? [Date.parse(String(row[at]))] : []));
  const first = Math.min(...all);
  // Start on a Monday and show at least two weeks.
  const start = first - ((new Date(first).getUTCDay() + 6) % 7) * DAY;
  const weeks = Math.max(2, Math.floor((Math.max(...all) - start) / DAY / 7) + 1);
  const days = Array.from({ length: weeks * 7 }, (_, i) => new Date(start + i * DAY));
  return `<div class="cx-calendar"><p>${date(new Date(first).toISOString(), { month: "long", year: "numeric" })}</p><div class="cx-week" aria-hidden="true">${[..."MTWTFSS"].map((d) => `<span>${d}</span>`).join("")}</div><ol>${days
    .map((day) => {
      const iso = day.toISOString().slice(0, 10);
      const here = rows.filter((row) => row[at] === iso).map((row) => esc(String(row[0])));
      const items = here.map((name) =>
        people(list) ? `${face(name)}<em class="visually-hidden">${name}</em>` : `<b>${name}</b>`,
      );
      return `<li${here.length ? ` data-has title="${here.join(", ")}"` : ""}><span>${day.getUTCDate()}</span>${items.join("")}</li>`;
    })
    .join("")}</ol></div>`;
}

/** An agent gets the symbol the app shows for its tool. */
const sender = (who: string) => {
  const tool = Object.hasOwn(ROOM_AGENTS, who) && ROOM_AGENTS[who as RoomAgent];
  return tool ? `<i class="cx-face" data-agent="${tool}">${icon(tool)}</i>` : face(who);
};

function messageHtml({ who, text, time }: Message, choices = "") {
  return `<li>${sender(who)}<div><p><b>${esc(who)}</b> <time>${esc(time)}</time><br>${esc(text)}</p>${choices}</div></li>`;
}

/** The part of the agent's card that changes: the button, then the answer. */
export function askHtml(ask: Ask, place: string) {
  const key = `data-key="${place}-ask"`;
  return ask.said
    ? `<p class="cx-answer" tabindex="-1" ${key}>${esc(ask.said)}</p>`
    : `<small>${esc(ask.scope)}</small><button type="button" data-ask ${key}${ask.working ? ' aria-disabled="true"' : ""}>${esc(ask.working ? words.askWorking : words.askButton)}</button>`;
}

/** The Room's agent, if one of the canvas's threads talks there. */
const talkOf = ({ threads = {} }: Canvas) => Object.entries(threads).find(([, { by }]) => by);

export function messagesHtml(canvas: Canvas, place: string) {
  const said = canvas.room.map((message) => {
    const thread = message.asks && canvas.threads?.[message.asks];
    return messageHtml(
      message,
      thread && thread.state === "asks" ? choicesHtml(message.asks!, thread, place) : "",
    );
  });
  const thread = talkOf(canvas)?.[1];
  if (thread?.state === "working")
    said.push(`<li class="cx-busy">${sender(thread.by!)}<p>${words.askWorking}</p></li>`);
  return said.join("");
}

/** Where someone writes to the Room. It can open with a message that's ready to send. */
export function composerHtml(canvas: Canvas, place: string) {
  const talk = talkOf(canvas);
  return talk?.[1].state === "ready"
    ? choicesHtml(...talk, place)
    : `<form data-room><input data-key="${place}-say" autocomplete="off" aria-label="${esc(words.roomPlaceholder)}" placeholder="${esc(words.roomPlaceholder)}"><button aria-label="Send">${icon("send", 15)}</button></form>`;
}

function room(canvas: Canvas, place: string) {
  const { ask } = canvas;
  return `<div class="cx-room" data-state="${talkOf(canvas)?.[1].state ?? ""}"><ul tabindex="0" aria-label="Messages">${messagesHtml(canvas, place)}</ul>${ask ? `<section class="cx-ask" aria-label="${esc(words.ask)}"><h3>${icon("agent", 16)}${esc(words.ask)}</h3><p>${esc(ask.question)}</p><div aria-live="polite" data-place="${place}">${askHtml(ask, place)}</div></section>` : ""}${composerHtml(canvas, place)}</div>`;
}

function note(widget: Widget, place: string) {
  if (widget.checklist) {
    const opened = widget.checklist === "markdown";
    return `<div class="cx-checklist"${opened ? " data-markdown" : ""}>
      <div class="cx-list-head">
        <label for="${place}">${opened ? "Edit Markdown" : "One item per line"}</label>
        ${opened ? '<button type="button" data-add-task>+ Add item</button>' : '<button type="button" data-open-list>Open .md</button>'}
      </div>
      <textarea id="${place}" rows="3" autocomplete="off" spellcheck="false" placeholder="${opened ? "- [ ] Pack a charger" : "Book the train&#10;Pack a charger&#10;Water the basil"}"></textarea>
      <div class="cx-progress"><span>Checklist</span><progress value="0" max="1" aria-label="Completed items"></progress></div>
      <div class="cx-tasks"></div>
      <p>${opened ? "Use + Add item to start a task." : "Type or paste your list here. Open .md puts a saved list on its own canvas. Nothing is uploaded."}</p>
      <small>${opened ? "Editing a copy. Save before reloading." : "Reloading clears this list. Save a copy."}</small>
    </div>`;
  }
  const [title, ...lines] = widget.lines ?? [];
  const body =
    widget.html ??
    (title
      ? `<h2>${esc(title)}</h2><ul>${lines.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>`
      : "");
  return `<div class="cx-note" contenteditable="plaintext-only" role="textbox" aria-multiline="true" aria-label="${esc(widget.title)}" spellcheck="false" data-placeholder="${esc(words.newNote)}">${body}</div>`;
}

/** A picture of an app that's too big to run in the demo. */
function shot({ image, href }: Widget) {
  const { src, dark, alt } = image!;
  const img = (from: string, only: string) =>
    `<img class="cx-shot"${only} src="${from}" alt="${esc(alt)}" loading="lazy" decoding="async" draggable="false">`;
  return `${dark ? img(src, ' data-only="light"') + img(dark, ' data-only="dark"') : img(src, "")}${href ? `<a class="cx-about" href="${href}">See this app</a>` : ""}`;
}

export function bodyHtml(widget: Widget, canvas: Canvas, lists: Lists): string {
  const place = `${canvas.id}-${widget.id}`;
  switch (widget.kind) {
    case "list": {
      const list = lists[widget.list!]!;
      if (widget.view === "board") return board(list, widget.list!, place);
      if (widget.view === "calendar") return calendar(list);
      return table(list, widget.list!, place);
    }
    case "app":
      return widget.app ? appHtml(widget.app, lists, place) : shot(widget);
    case "room":
      return room(canvas, place);
    case "thread":
      return threadHtml(widget, canvas, place);
    case "web":
      return webHtml(widget, canvas, place);
    case "note":
      return note(widget, place);
    case "photo":
      return `<img class="cx-photo" src="${widget.image!.src}" alt="${esc(widget.image!.alt)}" width="544" height="344" decoding="async" draggable="false">`;
  }
}

export function widgetHtml(widget: Widget, canvas: Canvas, lists: Lists): string {
  const [x, y, w, h] = widget.box;
  const [px, py, pw, ph] = widget.phone;
  const title = esc(widget.title);
  return `<article class="cx-card" data-widget="${widget.id}" data-kind="${widget.kind}" aria-label="${title}" style="--x:${x};--y:${y};--w:${w};--h:${h};--px:${px};--py:${py};--pw:${pw};--ph:${ph}"><header class="cx-head"><button type="button" class="cx-grip" aria-label="${title}. Use arrow keys to move. Hold Alt and use arrow keys to resize">${icon(widgetIcon(widget))}<span>${title}</span>${widget.kind === "thread" ? "<small>T3 Code</small>" : ""}</button><button type="button" class="cx-icon" data-more aria-expanded="false" aria-label="${title} options">${icon("more")}</button></header><div class="cx-body">${bodyHtml(widget, canvas, lists)}</div><i class="cx-resize" aria-hidden="true"></i></article>`;
}

export function planeHtml(canvas: Canvas, lists: Lists): string {
  return `<div class="cx-plane" data-canvas="${canvas.id}"><svg class="cx-ink" aria-hidden="true">${canvas.arrows.map(([from, to]) => `<path data-from="${from}" data-to="${to}" d="${arrowPath(boxOf(canvas, from), boxOf(canvas, to))}"/>`).join("")}</svg>${canvas.widgets.map((w) => widgetHtml(w, canvas, lists)).join("")}</div>`;
}

type Rect = readonly [number, number, number, number];
const boxOf = (canvas: Canvas, id: string): Rect =>
  canvas.widgets.find((w) => w.id === id)?.box ?? [0, 0, 0, 0];

/** A loose, hand-drawn arrow from one widget's nearest edge to the other's. */
export function arrowPath([ax, ay, aw, ah]: Rect, [bx, by, bw, bh]: Rect): string {
  const a = [ax + aw / 2, ay + ah / 2] as const;
  const b = [bx + bw / 2, by + bh / 2] as const;
  const edge = (
    c: readonly [number, number],
    w: number,
    h: number,
    to: readonly [number, number],
  ) => {
    const dx = to[0] - c[0] || 0.01;
    const dy = to[1] - c[1] || 0.01;
    const t = Math.min((w / 2 + 9) / Math.abs(dx), (h / 2 + 9) / Math.abs(dy));
    return [c[0] + dx * t, c[1] + dy * t] as const;
  };
  const s = edge(a, aw, ah, b);
  const e = edge(b, bw, bh, a);
  const bend = [(s[0] + e[0]) / 2 - (e[1] - s[1]) * 0.28, (s[1] + e[1]) / 2 + (e[0] - s[0]) * 0.28];
  const angle = Math.atan2(e[1] - bend[1]!, e[0] - bend[0]!);
  const barb = (turn: number) =>
    `${(e[0] - 11 * Math.cos(angle + turn)).toFixed(1)} ${(e[1] - 11 * Math.sin(angle + turn)).toFixed(1)}`;
  const f = (n: number) => n.toFixed(1);
  return `M${f(s[0])} ${f(s[1])}Q${f(bend[0]!)} ${f(bend[1]!)} ${f(e[0])} ${f(e[1])}M${barb(0.5)}L${f(e[0])} ${f(e[1])}L${barb(-0.5)}`;
}

export function tabHtml(canvas: Canvas, current: boolean): string {
  const waits = Object.values(canvas.threads ?? {}).filter(({ state }) => state === "asks").length;
  return `<button type="button" data-tab="${canvas.id}"${current ? ' aria-current="true"' : ""}><i data-swatch="${canvas.paper}"></i><span>${esc(canvas.name)}</span></button>${waits ? `<button type="button" class="cx-needs" data-do="needs" aria-label="${waits} question waiting in ${esc(canvas.name)}">${waits}</button>` : ""}`;
}

export function shellHtml({ canvases, lists }: Seed): string {
  const first = canvases[0]!;
  const tool = (action: string, label: string, name: IconName) =>
    `<button type="button" class="cx-icon" data-do="${action}" aria-label="${label}" title="${label}">${icon(name)}</button>`;
  return `<div class="cx" data-paper="${first.paper}" data-open="${first.id}">
<div class="cx-stage">${planeHtml(first, lists)}<div class="cx-empty"><strong>${esc(words.emptyTitle)}</strong><span>${esc(words.emptyBody)}</span></div></div>
<div class="cx-top"><span class="cx-brand"><svg viewBox="0 0 96 104" aria-hidden="true"><use href="#dohc-mark"/></svg>dohc</span>${first.threads ? '<span class="visually-hidden" role="status" data-status></span>' : ""}${canvases.length > 1 && first.threads ? `<button type="button" class="cx-hint" data-hint="garden">${words.answerAgent}</button><button type="button" class="cx-hint fair-hint" data-hint="fair">Sell the last ferry print</button>` : ""}<div class="cx-glass cx-tools">${tool("look", "Canvas style", "look")}${tool("reset", words.reset, "reset")}</div></div>
<div class="cx-foot"><div class="cx-glass cx-strip"><div class="cx-tabs" role="group" aria-label="Canvases">${canvases.map((c, i) => tabHtml(c, i === 0)).join("")}</div><button type="button" class="cx-icon" data-do="new" aria-label="New canvas" title="New canvas">${icon("plus")}</button></div>
<div class="cx-actions"><div class="cx-glass cx-dock">${tool("draw", "Draw on canvas", "pen")}<span class="cx-zoom">${tool("out", "Zoom out", "minus")}<output>100%</output>${tool("in", "Zoom in", "plus")}${tool("fit", "Fit to canvas", "fit")}</span></div><button type="button" class="cx-add" data-do="add" aria-expanded="false" aria-label="${esc(words.library)}" title="${esc(words.library)}">${icon("plus", 21)}</button></div></div>
<div class="cx-pop cx-glass" hidden></div><p class="cx-toast" role="status"></p></div>`;
}
