// Pocket Garden: an app that coding agents are building, and the threads that
// show their work: T3 Code widgets, or questions in the canvas's Room. The page plays both from a script.

import type { Canvas, Thread, Widget } from "./content.ts";
import { esc } from "./view.ts";

const STATES = {
  ready: "New thread",
  working: "Working",
  asks: "Needs you",
  done: "Done",
} as const;

/** The answers to a question, or a new thread's first message with its Send button. */
export function choicesHtml(id: string, { state, choices }: Thread, place: string) {
  const button = (i: number, label: string) =>
    `<button type="button" data-answer="${id}/${i}" data-key="${place}-${i}">${label}</button>`;
  return state === "ready"
    ? `<div class="cx-draft"><p>${esc(choices![0]!.label)}</p>${button(0, "Send")}</div>`
    : `<div class="cx-choices">${choices!.map(({ label }, i) => button(i, esc(label))).join("")}</div>`;
}

export function threadHtml(widget: Widget, { threads }: Canvas, place: string) {
  const id = widget.thread!;
  const thread = threads![id]!;
  const said = (thread.said ?? []).map((text) => `<p>${esc(text)}</p>`).join("");
  const asks = thread.state === "asks";
  return `<div class="cx-thread" data-state="${thread.state}"><p class="cx-thread-top">T3 Code<b>${STATES[thread.state]}</b></p>${said}${asks ? `<p class="cx-question">${esc(thread.question!)}</p>${choicesHtml(id, thread, place)}` : ""}${thread.answer ? `<p class="cx-yours">${esc(thread.answer)}</p>` : ""}${thread.reply ? `<p>${esc(thread.reply)}</p>` : ""}</div>`;
}

const PLANTS = [
  { name: "Basil", due: "Water today" },
  { name: "Monstera", due: "In 2 days" },
  { name: "Cactus", due: "In 9 days" },
];

/** The app on its shelf. It shows what the agents have finished so far. */
function shelf({ threads = {}, watered = [] }: Canvas, widget: Widget, place: string) {
  const { history, reminders, cactus } = threads;
  const time = widget.time ?? (reminders?.reply ? reminders.answer : undefined);
  const turned = cactus && (cactus.state === "done" ? "up" : "down");
  const plants = PLANTS.map(({ name, due }, i) => {
    const wet = watered.includes(i);
    const button =
      !history || history.state === "done"
        ? `<button type="button" data-water="${i}" data-key="${place}-water-${i}" aria-pressed="${wet}" aria-label="${name}: watered">Watered</button>`
        : "";
    return `<li><i data-plant="${i}"${wet || i ? " data-well" : ""}${i === 2 && turned ? ` data-turned="${turned}"` : ""} aria-hidden="true"></i><b>${name}</b><span>${wet ? "Watered today" : due}</span>${button}</li>`;
  });
  return `<div class="garden"${time ? ` data-time="${time}"` : ""}><h3>Pocket Garden</h3><i class="garden-sky" aria-hidden="true"></i><ul>${plants.join("")}</ul><p class="garden-reminder">Watering reminder<b>${time ? `Every day at ${time}` : "Not set"}</b></p></div>`;
}

/** The app before its redesign. */
const list = () =>
  `<div class="garden" data-page="list"><h3>Pocket Garden</h3><ul>${PLANTS.map(({ name, due }) => `<li><b>${name}</b><span>${due}</span></li>`).join("")}</ul></div>`;

/** The page for a new version. It follows the note beside it. */
function release({ threads, lines = [] }: Canvas) {
  const [title = "", ...news] = lines;
  const { answer, state } = threads!.draft!;
  return `<div class="garden" data-page="release" data-time="6 pm"><h3>Pocket Garden${state === "done" ? ` ${esc(answer!)}` : ""}</h3><i class="garden-sky" aria-hidden="true"></i><p class="garden-row" aria-hidden="true">${PLANTS.map((_, i) => `<i data-plant="${i}" data-well></i>`).join("")}</p><h4>${esc(title)}</h4><ul>${news.map((line) => `<li>${esc(line)}</li>`).join("")}</ul></div>`;
}

/** What a browser widget shows. */
export function webHtml(widget: Widget, canvas: Canvas, place: string) {
  const page =
    widget.page === "list"
      ? list()
      : widget.page === "release"
        ? release(canvas)
        : shelf(canvas, widget, place);
  return `<p class="cx-address">${widget.address}</p>${page}`;
}
