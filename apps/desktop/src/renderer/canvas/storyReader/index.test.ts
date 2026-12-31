// @ts-expect-error jsdom ships no types.
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import type { PortableStory, StoryStop } from "../portableStory";
import { renderStory } from "./index";

function note(title: string, markdown = title): StoryStop {
  return { title, body: { kind: "note", markdown }, exits: [] };
}

function picture(title: string, url = "data:image/png;base64,AA=="): StoryStop {
  return { title, body: { kind: "image", url }, exits: [] };
}

let reader: Window & typeof globalThis;

function open(story: PortableStory) {
  reader = new JSDOM(renderStory(story), { runScripts: "outside-only" }).window;
  reader.scrollTo = vi.fn();
  const { document } = reader;
  // Only the bundled, constant program runs. No browser globals or storage
  // from the application should be needed to read the document.
  reader.eval(document.scripts[0]!.textContent!);
  return (selector: string) => document.querySelector<HTMLElement>(selector)!;
}

afterEach(() => reader.close());

it("keeps author text inert and leaves workspace metadata out of the file", () => {
  const title = '"></title></script><img src="https://example.invalid/" onerror="alert()">';
  const first = note(
    title,
    `# ${title}\n\n**Hello** [you](https://example.invalid/)\n\n${title}\n\n` +
      "![Map & key](floor(1).png) and ![](https://example.invalid/empty.png)",
  );
  first.exits.push({ to: 1, label: title });
  const story = { title, start: 0, stops: [first, note("Last")], workspaceId: "private-id" };
  const find = open(story);
  const { document } = reader;
  expect(document.title).toBe(title);
  expect(document.scripts).toHaveLength(1);
  expect(document.scripts[0]!.textContent).not.toContain(title);
  expect(document.documentElement.outerHTML).not.toContain("private-id");
  expect(document.querySelector("[src], [onerror], [href]:not([href^='#s'])")).toBeNull();
  expect(find("article a bdi").textContent).toBe(title);
  expect(find(".prose strong").textContent).toBe("Hello");
  expect(find(".prose").dataset.source).toContain(title);
  const text = find(".prose").textContent;
  expect(text).toContain("Map & key");
  expect(text).toMatch(/Image not included.*Image not included/);
  expect(text).not.toContain("floor(1).png");
  expect(text).not.toContain("empty.png");
  const external = picture("Bad", "https://example.invalid/");
  expect(() => renderStory({ ...story, stops: [external] })).toThrow();
});

it("can read both choices, return to the fork and stop at either ending", () => {
  const fork = note("Start");
  fork.exits.push({ to: 3, label: "Stay" }, { to: 0 });
  const find = open({
    title: "A fork",
    start: 1,
    stops: [note("Early"), fork, note("Unconnected"), note("Late")],
  });
  expect(find("article:not([hidden])").id).toBe("s1");
  find("#s1 nav button").click();
  expect(find("#letters").textContent).toMatch(/Late.*Early/);
  const selection = reader.getSelection()!;
  for (const heading of reader.document.querySelectorAll("#letters h2")) {
    selection.selectAllChildren(heading);
    reader.document.dispatchEvent(new reader.Event("selectionchange"));
    find("#take").click();
  }
  expect((find("#draft") as HTMLTextAreaElement).value).toBe("Late\n\nEarly");
  find("#back").click();
  find("#s1 a").click();
  expect(find("article:not([hidden])").id).toBe("s3");
  find("#back").click();
  find("#s1 a:last-of-type").click();
  expect(find("article:not([hidden])").id).toBe("s0");
  expect(find("#s0 nav a")).toBeNull();
  find("#again").click();
  expect(find("#back").hidden).toBe(true);
  expect(find("article:not([hidden])").id).toBe("s1");
});

it("keeps the chosen sides and sweep position through Difference and spatial navigation", () => {
  const find = open({
    title: "Before and after",
    start: 0,
    stops: [note("First"), picture("Night"), picture("Day"), picture("Dusk")],
  });
  const seam = find("#seam") as HTMLInputElement;
  seam.value = "28";
  seam.dispatchEvent(new reader.Event("input"));
  find("#swap").click();
  find("#difference").click();
  expect(seam.hidden).toBe(true);
  find("#s0 a").click();
  expect(find("article:not([hidden])").id).toBe("s1");
  find("#back").click();
  expect(find("#frame").classList.contains("difference")).toBe(true);
  find("#difference").click();
  expect(seam.getAttribute("aria-valuetext")).toBe("28% Day, 72% Night");
  const left = find("#left") as HTMLSelectElement;
  left.value = "3";
  left.dispatchEvent(new reader.Event("change"));
  expect(find("#over").getAttribute("alt")).toBe("Dusk");
  find("#center").click();
  expect(seam.value).toBe("50");
  const draft = find("#draft") as HTMLTextAreaElement;
  expect(draft.value).toBe("");
  draft.value = "One for the window.";
  draft.dispatchEvent(new reader.Event("input"));
  find("#pick-left").click();
  expect(draft.value).toBe("One for the window.\n\nMy pick is “Dusk”.");
  find("#pick-right").click();
  expect(draft.value).toBe("One for the window.\n\nMy pick is “Night”.");
  draft.value += " Keep the stars.";
  draft.dispatchEvent(new reader.Event("input"));
  find("#pick-left").click();
  expect(draft.value).toContain("“Night”. Keep the stars.\n\nMy pick is “Dusk”.");
});

function pickPier() {
  const find = open({
    title: "Which poster?",
    start: 0,
    stops: [note("Handbill"), picture("Booth"), picture("Pier")],
  });
  const draft = find("#draft") as HTMLTextAreaElement;
  const edit = (from: number, to: number, value: string, inputType = "insertText") => {
    draft.setSelectionRange(from, to);
    draft.dispatchEvent(new reader.InputEvent("beforeinput", { inputType }));
    draft.setRangeText(value, from, to, inputType === "historyUndo" ? "select" : "preserve");
    draft.dispatchEvent(new reader.InputEvent("input", { inputType }));
  };
  find("#pick-right").click();
  return { draft, edit, find };
}

it("switches a picture pick without losing comments above or below it", () => {
  const { draft, edit, find } = pickPier();
  edit(draft.value.length, draft.value.length, "\nPlease add the time.");
  edit(0, 0, "For the window.\n");
  edit(8, 14, "door");
  find("#pick-left").click();
  expect(draft.value).toBe("For the door.\nMy pick is “Booth”.\nPlease add the time.");
  find("#pick-right").click();
  expect(draft.value).toBe("For the door.\nMy pick is “Pier”.\nPlease add the time.");
});

it("leaves a pasted quotation alone even when the final period was not selected", () => {
  const { draft, edit, find } = pickPier();
  edit(0, draft.value.length - 1, "My pick is “Pier”.\nThat was Sam’s vote", "insertFromPaste");
  find("#pick-left").click();
  expect(draft.value).toBe("My pick is “Pier”.\nThat was Sam’s vote.\n\nMy pick is “Booth”.");
});

it("can still switch after undoing a deletion and correcting a stray keystroke", () => {
  const { draft, edit, find } = pickPier();
  const pick = draft.value;
  for (let i = pick.length; i > 0; i--) {
    draft.setSelectionRange(i, i);
    draft.dispatchEvent(
      new reader.InputEvent("beforeinput", { inputType: "deleteContentBackward" }),
    );
    draft.value = pick.slice(0, i - 1);
    draft.dispatchEvent(new reader.InputEvent("input", { inputType: "deleteContentBackward" }));
  }
  draft.value = pick;
  draft.dispatchEvent(new reader.InputEvent("input", { inputType: "historyUndo" }));
  edit(pick.length, pick.length, " ");
  edit(pick.length, pick.length + 1, "", "deleteContentBackward");
  find("#pick-left").click();
  expect(draft.value).toBe("My pick is “Booth”.");
});

it("keeps a quotation restored with Undo separate from the identical pick above it", () => {
  const { draft, edit, find } = pickPier();
  const pick = draft.value;
  const quote = "\nSam’s vote:\n" + pick;
  edit(pick.length, pick.length, quote);
  edit(pick.length, draft.value.length, "", "deleteContentBackward");
  edit(pick.length, pick.length, quote, "historyUndo");
  find("#pick-left").click();
  expect(draft.value).toBe("My pick is “Booth”." + quote);
});

it("restores the position through grouped forward deletes above the choice", () => {
  const { draft, edit, find } = pickPier();
  const pick = draft.value;
  edit(0, 0, "Hi\n");
  while (draft.value) {
    draft.setSelectionRange(0, 0);
    draft.dispatchEvent(
      new reader.InputEvent("beforeinput", { inputType: "deleteContentForward" }),
    );
    draft.value = draft.value.slice(1);
    draft.dispatchEvent(new reader.InputEvent("input", { inputType: "deleteContentForward" }));
  }
  edit(0, 0, "\n" + pick, "historyUndo");
  edit(0, 0, "Hi", "historyUndo");
  find("#pick-left").click();
  expect(draft.value).toBe("Hi\nMy pick is “Booth”.");
});

it("does not claim a pasted vote restored after the reader deleted the original", () => {
  const { draft, edit, find } = pickPier();
  const quote = draft.value + "\nThat was Sam’s vote.";
  edit(0, draft.value.length, "", "deleteContentBackward");
  edit(0, 0, quote, "insertFromPaste");
  edit(0, draft.value.length, "", "deleteContentBackward");
  edit(0, 0, quote, "historyUndo");
  find("#pick-left").click();
  expect(draft.value).toBe(quote + "\n\nMy pick is “Booth”.");
});

it.each(["above", "beside", "below"])(
  "keeps the choice after one Undo of a long comment %s it",
  (where) => {
    const { draft, edit, find } = pickPier();
    const before = where === "above" ? "Earlier note.\n" : "";
    const after = where === "below" ? "\n" : "";
    edit(0, 0, before);
    edit(draft.value.length, draft.value.length, after);
    const at = where === "above" ? 2 : draft.value.length;
    for (let i = 0; i < 600; i++) edit(at + i, at + i, "a");
    edit(at, at + 600, "", "historyUndo");
    find("#pick-left").click();
    expect(draft.value).toBe(before + "My pick is “Booth”." + after);
  },
);

it("leaves a pasted quotation in place after backspacing down to the period", () => {
  const { draft, edit, find } = pickPier();
  const quote = draft.value + "\nThat was Sam’s vote";
  while (draft.value.length > 1) {
    const end = draft.value.length - 1;
    draft.setSelectionRange(end, end);
    draft.dispatchEvent(
      new reader.InputEvent("beforeinput", { inputType: "deleteContentBackward" }),
    );
    draft.value = draft.value.slice(0, end - 1) + ".";
    draft.dispatchEvent(new reader.InputEvent("input", { inputType: "deleteContentBackward" }));
  }
  edit(0, 0, quote, "insertFromPaste");
  find("#pick-left").click();
  expect(draft.value).toBe(quote + ".\n\nMy pick is “Booth”.");
});

it("copies a note only on request and downloads just the edited Markdown", async () => {
  const original = "# Jun,\n\n**Supper?**";
  const find = open({ title: "Letters", start: 0, stops: [note("Late", original), note("Early")] });
  let downloaded: Blob | undefined;
  reader.Blob = Blob;
  reader.URL.createObjectURL = (blob) => {
    downloaded = blob as Blob;
    return "blob:reply";
  };
  let filename = "";
  const click = vi.spyOn(reader.HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    filename = this.download;
  });
  find("#write").click();
  const draft = find("#draft") as HTMLTextAreaElement;
  const canLeave = () =>
    reader.dispatchEvent(new reader.Event("beforeunload", { cancelable: true }));
  expect(draft.value).toBe("");
  expect(canLeave()).toBe(true);
  find("#use").click();
  expect(draft.value).toBe(original);
  const answer = "# Tess,\n\nSunday at six. ☕\n";
  draft.value = answer;
  draft.dispatchEvent(new reader.Event("input"));
  find("#again").click();
  find("#use").click();
  expect(draft.value).toBe(answer);
  expect(canLeave()).toBe(false);
  expect(click).not.toHaveBeenCalled();
  find("#save").click();
  expect(click).toHaveBeenCalledOnce();
  expect(filename).toBe("Reply.md");
  expect(await downloaded!.text()).toBe(answer);
  // A click can open a Save As sheet that the reader then cancels.
  expect(canLeave()).toBe(false);
  const confirm = find("#confirm");
  expect(confirm.hidden).toBe(false);
  draft.value += "One more thing.";
  draft.dispatchEvent(new reader.Event("input"));
  expect(confirm.hidden).toBe(true);
  confirm.click();
  expect(canLeave()).toBe(false);
  const sign = find("#sign") as HTMLInputElement;
  sign.value = "  Ma / 李  ";
  sign.dispatchEvent(new reader.Event("input"));
  find("#save").click();
  expect(filename).toBe("Reply from Ma 李.md");
  expect(await downloaded!.text()).toBe(answer + "One more thing.");
  expect(canLeave()).toBe(false);
  confirm.click();
  expect(draft.value).toBe(answer + "One more thing.");
  expect(canLeave()).toBe(true);
  draft.value += "P.S. Bring everyone.";
  draft.dispatchEvent(new reader.Event("input"));
  expect(canLeave()).toBe(false);
});
