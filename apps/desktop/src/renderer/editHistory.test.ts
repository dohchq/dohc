// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { EDIT_HISTORY_EVENTS } from "../ipc/channels";
import { forwardEditHistory, onEditHistory } from "./editHistory";

afterEach(() => document.body.replaceChildren());

// An editor group as the workbench lays it out: its tab strip, then the page it shows.
function group(page: string) {
  document.body.innerHTML = `
    <section data-editor-group-id="g1" tabindex="-1">
      <div role="tablist"><button role="tab">A</button></div>
      <div data-page>${page}</div>
    </section>`;
  return {
    group: document.querySelector("section")!,
    tab: document.querySelector('[role="tab"]')!,
    page: document.querySelector("[data-page]")!,
  };
}

it("sends Undo and Redo from a group's tab, or from the group, to the page's editor", () => {
  const { group: frame, tab } = group(`<div class="ProseMirror" contenteditable="true"></div>`);
  const took: string[] = [];
  const editor = document.querySelector(".ProseMirror")!;
  for (const command of ["undo", "redo"] as const)
    editor.addEventListener(EDIT_HISTORY_EVENTS[command], (event) => {
      event.preventDefault();
      took.push(command);
    });

  expect(forwardEditHistory("undo", tab)).toBe(true);
  expect(forwardEditHistory("redo", frame)).toBe(true);
  expect(took).toEqual(["undo", "redo"]);
});

it("sends them to a page that answers for itself, such as a Collection", () => {
  const { tab, page } = group(`<section aria-label="Collection"></section>`);
  const run = vi.fn(() => true);
  const stop = onEditHistory(page.querySelector("section")!, run);
  expect(forwardEditHistory("undo", tab)).toBe(true);
  expect(run).toHaveBeenCalledWith("undo");
  stop();
  expect(forwardEditHistory("undo", tab)).toBe(false);
});

it("leaves focus inside the page, and a page that had nothing to undo, as they were", () => {
  const { tab, page } = group(`<button>Inside</button>`);
  expect(forwardEditHistory("undo", tab)).toBe(false);
  expect(forwardEditHistory("undo", page.querySelector("button"))).toBe(false);
});

it("leaves a text field in the tabs, such as a tab's new name, its own undo", () => {
  const { tab } = group(`<div class="ProseMirror" contenteditable="true"></div>`);
  const rename = tab.appendChild(document.createElement("input"));
  const reached = vi.fn();
  document.querySelector(".ProseMirror")!.addEventListener(EDIT_HISTORY_EVENTS.undo, reached);
  expect(forwardEditHistory("undo", rename)).toBe(false);
  expect(reached).not.toHaveBeenCalled();
});
