// Pocket Garden: an app three coding agents are building, and the T3 Code threads
// that show their work. The page plays both from a script.

import type { Canvas, Thread, Widget } from "./content.ts";
import { esc } from "./view.ts";

const STATES = { working: "Working", asks: "Needs you", done: "Done" } as const;

const choicesHtml = (id: string, { question, choices }: Thread, place: string) =>
  `<p class="cx-question">${esc(question!)}</p><div class="cx-choices">${choices!
    .map(
      ({ label }, i) =>
        `<button type="button" data-answer="${id}/${i}" data-key="${place}-${i}">${esc(label)}</button>`,
    )
    .join("")}</div>`;

export function threadHtml(widget: Widget, { threads }: Canvas, place: string) {
  const id = widget.thread!;
  const thread = threads![id]!;
  return `<div class="cx-thread" data-state="${thread.state}"><p class="cx-thread-top">T3 Code<b>${STATES[thread.state]}</b></p>${thread.said
    .map((text) => `<p>${esc(text)}</p>`)
    .join(
      "",
    )}${thread.state === "asks" ? choicesHtml(id, thread, place) : ""}${thread.answer ? `<p class="cx-yours">${esc(thread.answer)}</p>` : ""}${thread.reply ? `<p>${esc(thread.reply)}</p>` : ""}</div>`;
}

const PLANTS = [
  { name: "Basil", due: "Water today" },
  { name: "Monstera", due: "In 2 days" },
  { name: "Cactus", due: "In 9 days" },
];

/** The app in its browser widget. It shows what the agents have finished so far. */
export function gardenHtml({ threads, watered = [] }: Canvas, place: string) {
  const { history, reminders } = threads!;
  const time = reminders!.reply ? reminders!.answer : undefined;
  return `<p class="cx-address">localhost:5173</p><div class="garden"${time ? ` data-time="${time}"` : ""}><h3>Pocket Garden</h3><i class="garden-sky" aria-hidden="true"></i><ul>${PLANTS.map(
    ({ name, due }, i) => {
      const wet = watered.includes(i);
      return `<li><i data-plant="${i}"${wet || i ? " data-well" : ""} aria-hidden="true"></i><b>${name}</b><span>${wet ? "Watered today" : due}</span>${history!.state === "done" ? `<button type="button" data-water="${i}" data-key="${place}-water-${i}" aria-pressed="${wet}" aria-label="${name}: watered">Watered</button>` : ""}</li>`;
    },
  ).join(
    "",
  )}</ul><p class="garden-reminder">Watering reminder<b>${time ? `Every day at ${time}` : "Not set"}</b></p></div>`;
}
