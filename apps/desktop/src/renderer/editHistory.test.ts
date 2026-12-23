// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { EDIT_HISTORY_EVENTS } from "../ipc/channels";
import { forwardEditHistory, initFieldUndo, onEditHistory } from "./editHistory";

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

it("lets Chromium undo only in the field or editor that has focus", () => {
  document.body.innerHTML = `
    <div id="note" contenteditable="true" tabindex="0"><input id="title" /><button id="fold"></button></div>
    <input id="search" />
    <button id="canvas"></button>`;
  const at = (id: string) => document.getElementById(id)!;
  // Chromium names the editor it is about to change as the event's target.
  const runs = (inputType: string, changes: string, focused: string) => {
    at(focused).focus();
    return at(changes).dispatchEvent(
      new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true }),
    );
  };
  const stop = initFieldUndo();
  for (const type of ["historyUndo", "historyRedo"]) {
    expect(runs(type, "note", "search")).toBe(false);
    expect(runs(type, "note", "canvas")).toBe(false);
    expect(runs(type, "note", "note")).toBe(true);
    expect(runs(type, "search", "search")).toBe(true);
    expect(runs(type, "note", "title")).toBe(false);
    expect(runs(type, "title", "title")).toBe(true);
    expect(runs(type, "note", "fold")).toBe(true);
  }
  expect(runs("insertText", "note", "search")).toBe(true);
  stop();
  expect(runs("historyUndo", "note", "search")).toBe(true);
});
