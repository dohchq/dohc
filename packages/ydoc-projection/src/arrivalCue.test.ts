// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ARRIVAL_CUE_MS, ARRIVAL_CUES } from "./arrivalCue.js";
import { mountLiveBodyEditor } from "./browser-editor.js";
import { declareBodySequence } from "./bodySequenceStore.js";
import { markdownToYDoc } from "./import-export.js";

const ELSEWHERE = Symbol("elsewhere");
const PAGE = "First line\n\n- [ ] Tea\n- [ ] Milk\n\nLast line\n";

function editor(doc: Y.Doc, arrived?: (origin: unknown) => boolean) {
  const mount = document.createElement("div");
  document.body.append(mount);
  const handle = mountLiveBodyEditor(mount, {
    doc,
    label: "Page",
    phone: true,
    canEdit: () => true,
    edit: (change) => (change(), true),
    ...(arrived ? { arrived } : {}),
  });
  return {
    doc,
    handle,
    mount,
    marked: () =>
      [...mount.querySelectorAll('[class*="arrived-"]')].map(
        (each) => `${each.className}: ${each.textContent}`,
      ),
    /** Each paragraph's element and class, to tell which start the cue: a class it didn't have. */
    drawn: () => new Map([...mount.querySelectorAll("p")].map((each) => [each, each.className])),
    end() {
      handle.destroy();
      mount.remove();
    },
  };
}

/** A page here, and the same page open elsewhere, whose edits `arrive` brings over in one update. */
function twoPages(markdown = PAGE) {
  const here = markdownToYDoc(markdown);
  const there = new Y.Doc();
  declareBodySequence(there);
  Y.applyUpdate(there, Y.encodeStateAsUpdate(here));
  const page = editor(here, (origin) => origin === ELSEWHERE);
  const other = editor(there);
  const type = (at: string, text: string, on = other) => {
    const line = [...on.mount.querySelectorAll("p")].find((each) => each.textContent === at)!;
    const range = document.createRange();
    range.setStart(line.firstChild!, line.textContent!.length);
    on.handle.focus();
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, {
      clipboardData: { getData: (kind: string) => (kind === "text/plain" ? text : ""), files: [] },
    });
    on.mount.querySelector('[role="textbox"]')!.dispatchEvent(paste);
  };
  const arrive = (origin: unknown = ELSEWHERE) =>
    Y.applyUpdate(here, Y.encodeStateAsUpdate(there, Y.encodeStateVector(here)), origin);
  return {
    here,
    page,
    other,
    type,
    arrive,
    end() {
      page.end();
      other.end();
    },
  };
}

beforeAll(() => {
  // jsdom lays nothing out, and an undo scrolls to its caret.
  const rect = new DOMRect();
  Range.prototype.getClientRects = () => [rect] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => rect;
});
afterEach(() => vi.useRealTimers());

it("marks only the lines a change from elsewhere rewrote", () => {
  const pages = twoPages();
  try {
    expect(pages.page.marked()).toEqual([]);
    pages.type("First line", " changed");
    pages.type("Last line", " too");
    pages.arrive();
    expect(pages.page.marked()).toEqual([
      "arrived-0: First line changed",
      "arrived-0: Last line too",
    ]);
  } finally {
    pages.end();
  }
});

it("marks a to-do ticked elsewhere", () => {
  const pages = twoPages();
  try {
    pages.other.mount.querySelectorAll<HTMLInputElement>("li input")[1]!.click();
    pages.arrive();
    expect(pages.page.marked()).toEqual(["arrived-0: Milk"]);
  } finally {
    pages.end();
  }
});

it("never marks this page's own typing, its undo, or edits put back from this phone", () => {
  const pages = twoPages();
  try {
    pages.type("First line", " mine", pages.page);
    expect(pages.page.mount.textContent).toContain("First line mine");
    expect(pages.page.handle.undo()).toBe(true);
    pages.type("Last line", " kept");
    pages.arrive(Symbol("kept edits"));
    expect(pages.page.mount.textContent).toContain("Last line kept");
    expect(pages.page.marked()).toEqual([]);
  } finally {
    pages.end();
  }
});

it("plays again when the same line changes again, and is gone from the next change after it has played", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const pages = twoPages();
  try {
    pages.type("First line", " a");
    pages.arrive();
    pages.type("First line a", "b");
    pages.arrive();
    expect(pages.page.marked()).toEqual(["arrived-1: First line ab"]);
    pages.type("Last line", " mine", pages.page);
    expect(pages.page.marked()).toEqual(["arrived-1: First line ab"]);
    vi.setSystemTime(Date.now() + ARRIVAL_CUE_MS);
    pages.type("Last line mine", "!", pages.page);
    expect(pages.page.marked()).toEqual([]);
  } finally {
    pages.end();
  }
});

it.each([false, true])("leaves the line being composed alone, already marked: %s", (marked) => {
  const pages = twoPages();
  try {
    pages.type("First line", "!", pages.page);
    Y.applyUpdate(pages.other.doc, Y.encodeStateAsUpdate(pages.here));
    pages.type("First line!", marked ? "?" : "");
    pages.arrive();
    pages.type(marked ? "First line!?" : "First line!", " there");
    pages.type("Last line", " there");
    const box = pages.page.mount.querySelector('[role="textbox"]')!;
    box.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    pages.arrive();
    expect(pages.page.mount.textContent).toContain(" there");
    expect(pages.page.marked()).toEqual([
      ...(marked ? ["arrived-0: First line!? there"] : []),
      `arrived-${marked ? 1 : 0}: Last line there`,
    ]);
  } finally {
    pages.end();
  }
});

it("lets each mark go once it has played, while others keep arriving", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const pages = twoPages();
  try {
    pages.type("First line", " a");
    pages.arrive();
    let last = "Last line";
    for (let count = 0; count < 3; count++) {
      vi.setSystemTime(Date.now() + 1_000);
      pages.type(last, ".");
      last += ".";
      pages.arrive();
    }
    expect(pages.page.marked()).toEqual(["arrived-1: Last line..."]);
  } finally {
    pages.end();
  }
});

it("marks a list turned into numbers, and an item indented", () => {
  const pages = twoPages("- Tea\n- Milk\n\nLast line\n");
  try {
    const item = [...pages.other.mount.querySelectorAll("p")][1]!;
    const range = document.createRange();
    range.setStart(item.firstChild!, 1);
    pages.other.handle.focus();
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    expect(pages.other.handle.outline("indent")).toBe(true);
    pages.arrive();
    expect(pages.page.marked()).toEqual(["arrived-0: Milk"]);
    expect(pages.other.handle.toggleOrderedList()).toBe(true);
    pages.arrive();
    expect(pages.page.marked()).toContain("arrived-1: Milk");
    expect(pages.page.marked().join()).not.toContain("Last line");
  } finally {
    pages.end();
  }
});

it("takes a mark away when the person changes that line, so moving it never plays it again", () => {
  const pages = twoPages();
  try {
    pages.type("Milk", " x2");
    pages.type("Last line", " too");
    pages.arrive();
    expect(pages.page.marked()).toEqual(["arrived-0: Milk x2", "arrived-0: Last line too"]);
    const item = [...pages.page.mount.querySelectorAll("p")].find(
      (p) => p.textContent === "Milk x2",
    )!;
    const range = document.createRange();
    range.setStart(item.firstChild!, 1);
    pages.page.handle.focus();
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    expect(pages.page.handle.outline("indent")).toBe(true);
    expect(pages.page.marked()).toEqual(["arrived-0: Last line too"]);
  } finally {
    pages.end();
  }
});

it("plays again on a line that changes once its last cue has played", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const pages = twoPages();
  try {
    pages.type("First line", "!");
    pages.arrive();
    vi.setSystemTime(Date.now() + 3_000);
    pages.type("First line!", "?");
    pages.arrive();
    expect(pages.page.marked()).toEqual(["arrived-1: First line!?"]);
  } finally {
    pages.end();
  }
});

it("marks each line that changed when one comes to read as another did", () => {
  const plans = twoPages("Plan\n\nPlan B\n\nEnd\n");
  try {
    plans.type("Plan B", "!");
    plans.type("Plan", " B");
    plans.arrive();
    expect(plans.page.marked()).toEqual(["arrived-0: Plan B", "arrived-0: Plan B!"]);
  } finally {
    plans.end();
  }
  const tasks = twoPages("- [ ] Call\n- [x] Call\n- [x] Call\n");
  try {
    for (let at = 0; at < 3; at++)
      tasks.other.mount.querySelectorAll<HTMLInputElement>("li input")[at]!.click();
    tasks.arrive();
    expect(tasks.page.marked()).toHaveLength(3);
  } finally {
    tasks.end();
  }
});

it("keeps the class of a marked line being composed when a line is added elsewhere in the same change", () => {
  const pages = twoPages();
  try {
    pages.type("First line", "!", pages.page);
    Y.applyUpdate(pages.other.doc, Y.encodeStateAsUpdate(pages.here));
    pages.type("First line!", "?");
    pages.arrive();
    pages.type("First line!?", "!");
    pages.type("Last line", "\n\nNew line");
    pages.page.mount
      .querySelector('[role="textbox"]')!
      .dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    pages.arrive();
    expect(pages.page.mount.querySelectorAll("p")).toHaveLength(5);
    expect(pages.page.marked()).toEqual(["arrived-0: First line!?!", "arrived-1: New line"]);
  } finally {
    pages.end();
  }
});

it("marks a line moved elsewhere, and not the ones it passed", () => {
  const pages = twoPages("- Tea\n- Milk\n- Bread\n");
  try {
    const item = [...pages.other.mount.querySelectorAll("p")][2]!;
    const range = document.createRange();
    range.setStart(item.firstChild!, 1);
    pages.other.handle.focus();
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    pages.other.handle.outline("moveUp");
    pages.other.handle.outline("moveUp");
    pages.arrive();
    expect(pages.page.mount.textContent).toBe("BreadTeaMilk");
    expect(pages.page.marked()).toEqual(["arrived-0: Bread"]);
  } finally {
    pages.end();
  }
});

it("leaves the marks on the lines beside one the person changes", () => {
  const pages = twoPages("One\n\nTwo\n\nThree\n");
  try {
    for (const line of ["One", "Two", "Three"]) pages.type(line, "!");
    pages.arrive();
    const line = [...pages.page.mount.querySelectorAll("p")][1]!;
    const range = document.createRange();
    range.setStart(line.firstChild!, 1);
    pages.page.handle.focus();
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    pages.page.handle.setHeading(2);
    expect(pages.page.mount.querySelector("h2")?.textContent).toBe("Two!");
    expect(pages.page.marked()).toEqual(["arrived-0: One!", "arrived-0: Three!"]);
  } finally {
    pages.end();
  }
});

it("starts the cue only on what changed, whichever elements the editor draws it with", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const pages = twoPages("One\n\nTwo\n\nThree\n");
  const starts = (was: ReturnType<typeof pages.page.drawn>) =>
    [...pages.page.drawn()]
      .filter(([element, name]) => name !== "" && was.get(element) !== name)
      .map(([element]) => element.textContent);
  try {
    pages.type("Two", "!");
    pages.arrive();
    vi.setSystemTime(Date.now() + 3_000);
    let was = pages.page.drawn();
    pages.type("One", "\n\nApple");
    pages.type("Three", "!");
    pages.arrive();
    expect(pages.page.mount.textContent).toBe("OneAppleTwo!Three!");
    expect(starts(was)).toEqual(["Apple", "Three!"]);

    vi.setSystemTime(Date.now() + 3_000);
    was = pages.page.drawn();
    pages.type("One", "\n\nTwo!");
    pages.type("Apple", " pie");
    pages.arrive();
    expect(pages.page.mount.textContent).toBe("OneTwo!Apple pieTwo!Three!");
    expect(starts(was)).toEqual(["Two!", "Apple pie"]);

    // A line added right above one whose cue has played, as a log written newest first.
    vi.setSystemTime(Date.now() + 9_000);
    was = pages.page.drawn();
    pages.type("One", "\n\nNewest");
    pages.arrive();
    expect(pages.page.mount.textContent).toBe("OneNewestTwo!Apple pieTwo!Three!");
    expect(starts(was)).toEqual(["Newest"]);
  } finally {
    pages.end();
  }
});

it("marks a new line that reads as the one below it, though the page's words start to differ later", () => {
  const pages = twoPages("One\n\nTwo\n\nThree\n");
  try {
    pages.type("Two", "!");
    pages.type("One", "\n\nTwo");
    pages.arrive();
    expect(pages.page.mount.textContent).toBe("OneTwoTwo!Three");
    expect(pages.page.marked()).toEqual(["arrived-0: Two", "arrived-0: Two!"]);
  } finally {
    pages.end();
  }
});

it("never replays a played cue on another line while one is being composed", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const pages = twoPages("Intro\n\nOne\n\nTwo\n\nThree\n");
  try {
    pages.type("Intro", ".", pages.page);
    Y.applyUpdate(pages.other.doc, Y.encodeStateAsUpdate(pages.here));
    pages.type("Two", "!");
    pages.arrive();
    vi.setSystemTime(Date.now() + 3_000);
    pages.page.mount
      .querySelector('[role="textbox"]')!
      .dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    pages.type("One", "\n\nApple");
    pages.type("Three", "!");
    pages.arrive();
    expect(pages.page.marked().map((mark) => mark.split(": ")[1])).toEqual(["Apple", "Three!"]);
  } finally {
    pages.end();
  }
});

it("starts again on the first of many lines that changed one after another", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // As fast as edits come in: one every 100 ms for as long as a cue plays.
  const count = ARRIVAL_CUE_MS / 100;
  expect(count).toBeLessThan(ARRIVAL_CUES);
  const pages = twoPages(
    Array.from({ length: count }, (_, at) => `Line ${at};`).join("\n\n") + "\n",
  );
  try {
    for (let at = 0; at < count; at++) {
      pages.type(`Line ${at};`, "!");
      pages.arrive();
      vi.setSystemTime(Date.now() + 100);
    }
    vi.setSystemTime(Date.now() + 3_000);
    const was = pages.page.drawn();
    pages.type("Line 0;!", "?");
    pages.arrive();
    const first = pages.page.mount.querySelector("p")!;
    expect(first.className).toMatch(/^arrived-/u);
    expect(first.className).not.toBe(was.get(first));
    expect(pages.page.marked()).toHaveLength(1);
  } finally {
    pages.end();
  }
});
