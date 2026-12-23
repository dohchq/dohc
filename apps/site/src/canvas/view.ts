// Draws the demo canvas as HTML. The build runs this once so the first canvas
// is on the page before any script loads. The browser runs the same functions
// when something changes.

import {
  GUEST_STATUSES,
  words,
  type Canvas,
  type Guest,
  type Message,
  type Print,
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
  more: '<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  pen: '<path d="m4 20 1-4.5L16.5 4a2 2 0 0 1 3 3L8 18.5Z"/>',
  fit: '<path d="M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3"/>',
  look: '<path d="M12 3a9 9 0 1 0 0 18c1.5 0 2-1 1.6-2-.6-1.6.4-3 2-3H18a3 3 0 0 0 3-3c0-5.5-4-10-9-10Z"/><path d="M7.5 12h.01M9.5 7.8h.01M14.5 7.5h.01" stroke-width="2.6"/>',
  reset: '<path d="M4 12a8 8 0 1 0 2.5-5.8L4 8.5M4 4v4.5h4.5"/>',
  send: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
} as const;
export type IconName = keyof typeof PATHS;
export const icon = (name: IconName, size = 17) =>
  `<svg width="${size}" height="${size}" ${STROKE}>${PATHS[name]}</svg>`;

export const esc = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export interface Lists {
  guests: readonly Guest[];
  stock: readonly Print[];
}

const widgetIcon = (w: Widget): IconName =>
  w.kind === "guests" || w.kind === "stock"
    ? (w.view ?? "table")
    : w.kind === "planner"
      ? "app"
      : w.kind;

const day = (iso: string) => Number(iso.slice(-2));
const statusKey = (status: string) => status.replace(/\W/g, "").toLowerCase();
const face = (name: string) =>
  `<i class="cx-face" data-face="${name.charCodeAt(0) % 5}" aria-hidden="true">${esc(name[0] ?? "")}</i>`;

function paidBox(guest: Guest, index: number, place: string) {
  return `<input type="checkbox" data-paid="${index}" data-key="${place}-paid-${index}" aria-label="${esc(guest.name)} paid the deposit"${guest.paid ? " checked" : ""}>`;
}

function guestTable(guests: readonly Guest[], place: string) {
  const rows = guests
    .map(
      (guest, i) =>
        `<tr><th scope="row">${face(guest.name)}${esc(guest.name)}</th><td><select data-status="${i}" data-key="${place}-status-${i}" data-is="${statusKey(guest.status)}" aria-label="Attendance for ${esc(guest.name)}">${GUEST_STATUSES.map((s) => `<option${s === guest.status ? " selected" : ""}>${s}</option>`).join("")}</select></td><td class="cx-date">May ${day(guest.arrives)}</td><td class="cx-check">${paidBox(guest, i, place)}</td></tr>`,
    )
    .join("");
  return `<table class="cx-table"><thead><tr><th scope="col">Name</th><th scope="col">Status</th><th scope="col">Arrives</th><th scope="col">Paid</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function guestBoard(guests: readonly Guest[], place: string) {
  return `<div class="cx-board">${GUEST_STATUSES.map((status) => {
    const cards = guests.flatMap((guest, i) =>
      guest.status === status
        ? [
            `<button type="button" data-guest="${i}" data-key="${place}-guest-${i}" aria-label="${esc(guest.name)}, ${esc(status)}. Use the left or right arrow to change attendance">${face(guest.name)}<span>${esc(guest.name)}<small>May ${day(guest.arrives)}</small></span></button>`,
          ]
        : [],
    );
    return `<section data-column="${esc(status)}"><h3 data-is="${statusKey(status)}">${esc(status)}<b>${cards.length}</b></h3>${cards.join("")}</section>`;
  }).join("")}</div>`;
}

function guestCalendar(guests: readonly Guest[]) {
  const days = Array.from({ length: 14 }, (_, i) => i + 3);
  return `<div class="cx-calendar"><p>May 2027</p><div class="cx-week" aria-hidden="true">${[..."MTWTFSS"].map((d) => `<span>${d}</span>`).join("")}</div><ol>${days
    .map((d) => {
      const here = guests.filter((g) => day(g.arrives) === d && g.status !== "Can't come");
      return `<li${here.length ? ` title="${esc(here.map((g) => g.name).join(", "))}"` : ""}><span>${d}</span>${here.map((g) => face(g.name) + `<em class="visually-hidden">${esc(g.name)}</em>`).join("")}</li>`;
    })
    .join("")}</ol></div>`;
}

function stockTable(stock: readonly Print[], place: string) {
  return `<table class="cx-table cx-stock"><thead><tr><th scope="col">Print</th><th scope="col">Price</th><th scope="col">Left</th></tr></thead><tbody>${stock
    .map(
      (item, i) =>
        `<tr><th scope="row"><img src="/${item.art}.png" width="44" height="28" alt="" loading="lazy" decoding="async">${esc(item.name)}</th><td>$${item.price}</td><td><span class="cx-count"><button type="button" data-stock="${i}" data-by="-1" data-key="${place}-less-${i}" aria-label="Remove one ${esc(item.name)} print from stock"${item.left ? "" : " disabled"}>${icon("minus", 13)}</button><output>${item.left}</output><button type="button" data-stock="${i}" data-by="1" data-key="${place}-more-${i}" aria-label="Add one ${esc(item.name)} print to stock">${icon("plus", 13)}</button></span></td></tr>`,
    )
    .join("")}</tbody></table>`;
}

function planner(guests: readonly Guest[], place: string) {
  const coming = guests.map((g, i) => [g, i] as const).filter(([g]) => g.status === "Going");
  const paid = coming.filter(([g]) => g.paid).length;
  const share = coming.length ? Math.round((paid / coming.length) * 100) : 0;
  return `<div class="cx-planner"><p><strong>${paid} of ${coming.length}</strong> ${esc(words.plannerLede)}</p><div class="cx-meter" aria-hidden="true"><i style="width:${share}%"></i></div>${coming
    .map(
      ([g, i]) =>
        `<label>${paidBox(g, i, place)}${esc(g.name)}<span>${g.paid ? "Paid" : ""}</span></label>`,
    )
    .join("")}</div>`;
}

export function messageHtml({ who, text, time }: Message) {
  return `<li>${face(who)}<p><b>${esc(who)}</b> <time>${esc(time)}</time><br>${esc(text)}</p></li>`;
}

function room(messages: readonly Message[], place: string) {
  return `<div class="cx-room"><ul tabindex="0" aria-label="Messages">${messages.map(messageHtml).join("")}</ul><form data-room><input data-key="${place}-say" autocomplete="off" aria-label="${esc(words.roomPlaceholder)}" placeholder="${esc(words.roomPlaceholder)}"><button aria-label="Send">${icon("send", 15)}</button></form></div>`;
}

function note(widget: Widget) {
  const [title, ...lines] = widget.lines ?? [];
  const body = title
    ? `<h2>${esc(title)}</h2><ul>${lines.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>`
    : "";
  return `<div class="cx-note" contenteditable="plaintext-only" role="textbox" aria-multiline="true" aria-label="${esc(widget.title)}" spellcheck="false" data-placeholder="${esc(words.newNote)}">${body}</div>`;
}

export function bodyHtml(widget: Widget, canvas: Canvas, lists: Lists): string {
  const place = `${canvas.id}-${widget.id}`;
  switch (widget.kind) {
    case "guests":
      return widget.view === "board"
        ? guestBoard(lists.guests, place)
        : widget.view === "calendar"
          ? guestCalendar(lists.guests)
          : guestTable(lists.guests, place);
    case "stock":
      return stockTable(lists.stock, place);
    case "planner":
      return planner(lists.guests, place);
    case "room":
      return room(canvas.room, place);
    case "note":
      return note(widget);
    case "photo":
      return `<img class="cx-photo" src="${widget.image!.src}" alt="${esc(widget.image!.alt)}" width="544" height="344" decoding="async" draggable="false">`;
  }
}

export function widgetHtml(widget: Widget, canvas: Canvas, lists: Lists): string {
  const [x, y, w, h] = widget.box;
  const [px, py, pw, ph] = widget.phone;
  const title = esc(widget.title);
  return `<article class="cx-card" data-widget="${widget.id}" data-kind="${widget.kind}" aria-label="${title}" style="--x:${x};--y:${y};--w:${w};--h:${h};--px:${px};--py:${py};--pw:${pw};--ph:${ph}"><header class="cx-head"><button type="button" class="cx-grip" aria-label="${title}. Use arrow keys to move. Hold Alt and use arrow keys to resize">${icon(widgetIcon(widget))}<span>${title}</span></button><button type="button" class="cx-icon" data-more aria-expanded="false" aria-label="${title} options">${icon("more")}</button></header><div class="cx-body">${bodyHtml(widget, canvas, lists)}</div><i class="cx-resize" aria-hidden="true"></i></article>`;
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
  return `<button type="button" data-tab="${canvas.id}"${current ? ' aria-current="true"' : ""}><i data-swatch="${canvas.paper}"></i><span>${esc(canvas.name)}</span></button>`;
}

export function shellHtml(canvases: readonly Canvas[], lists: Lists): string {
  const first = canvases[0]!;
  const tool = (action: string, label: string, name: IconName) =>
    `<button type="button" class="cx-icon" data-do="${action}" aria-label="${label}" title="${label}">${icon(name)}</button>`;
  return `<div class="cx" data-paper="${first.paper}" data-open="${first.id}">
<div class="cx-stage">${planeHtml(first, lists)}<div class="cx-empty"><strong>${esc(words.emptyTitle)}</strong><span>${esc(words.emptyBody)}</span></div></div>
<div class="cx-top"><span class="cx-brand"><svg viewBox="0 0 96 104" aria-hidden="true"><use href="#dohc-mark"/></svg>dohc</span><div class="cx-glass cx-tools">${tool("look", "Canvas style", "look")}${tool("reset", words.reset, "reset")}</div></div>
<div class="cx-foot"><div class="cx-glass cx-strip"><div class="cx-tabs" role="group" aria-label="Canvases">${canvases.map((c, i) => tabHtml(c, i === 0)).join("")}</div><button type="button" class="cx-icon" data-do="new" aria-label="New canvas" title="New canvas">${icon("plus")}</button></div>
<div class="cx-actions"><div class="cx-glass cx-dock">${tool("draw", "Draw on canvas", "pen")}<span class="cx-zoom">${tool("out", "Zoom out", "minus")}<output>100%</output>${tool("in", "Zoom in", "plus")}${tool("fit", "Fit to canvas", "fit")}</span></div><button type="button" class="cx-add" data-do="add" aria-expanded="false" aria-label="${esc(words.library)}" title="${esc(words.library)}">${icon("plus", 21)}</button></div></div>
<div class="cx-pop cx-glass" hidden></div><p class="cx-toast" role="status"></p></div>`;
}
