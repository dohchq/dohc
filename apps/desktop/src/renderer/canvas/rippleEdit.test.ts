// @vitest-environment jsdom
import { CURRENT_READING, markdownToYDoc, yDocToArtifactMarkdown } from "@dohc/ydoc-projection";
import { expect, it, vi } from "vitest";
import { canvasContext } from "./canvasContext.testSupport";
import { changeOne } from "./rippleEdit";
import { scanNotes, type Ripple } from "./rippleNotes";
import type { StoryFile } from "./storyFiles";

vi.mock("./prepareStory", () => ({ verifyStoryFiles: async () => new Set() }));
vi.mock("../bridge", () => ({ bridge: () => api }));
vi.mock("../pendingEditorDrafts", () => ({ editorHoldsDraft: () => false }));
vi.mock("../documentVersionKey", () => ({ openVersionOf: () => "main", reopenKeyOf: () => 0 }));
vi.mock("../collab/engineDocLease", () => ({
  engineDocRequestKey: () => "",
  retainEngineDocLease: ({ path }: { path: string }) => lease(path),
}));
vi.mock("@dohc/ydoc-projection/lossy-markdown", () => ({
  isLossyMarkdown: (text: string) => text === change.latest,
  isLossyDocument: (_doc: unknown, hash: string) => hash === change.latest,
}));

function page(id: string): StoryFile {
  return {
    id,
    reference: id,
    source: { kind: "file", path: id + ".md" },
    bounds: { x: 0, y: 0, width: 280, height: 220 },
    z: 1,
  };
}
const ctx = canvasContext({ folder: "Show", versionEpoch: 0 });
const signal = new AbortController().signal;
const change: Ripple = {
  source: page("Plan"),
  save: {
    moment: {
      id: "yesterday",
      path: "Plan.md",
      objectId: "Plan.md",
      versionId: "main",
      recordedAtMs: 1,
      momentOrder: 1,
      operation: "write",
      origin: "ydoc",
    },
  },
  past: "Doors at 4 PM. Tickets $10.\n",
  latest: "Doors at 11 AM. Tickets $10.\n",
  oldAt: 9,
  newAt: 9,
  wording: { before: "4 PM", after: "11 AM" },
};
const files = new Map([["Plan.md", change.latest]]);
const api = {
  getWorkspaceRegistry: () => ({
    workspaces: [{ workspaceId: ctx.workspaceId, mode: "local-first", kind: "personal" }],
  }),
  readEngineMoment: () => ({ moment: { ...change.save.moment, afterText: change.past } }),
  listFileChats: ({ path }: { path: string }) => ({ fileObjectId: path }),
  readWorkspaceText: ({ relativePath }: { relativePath: string }) => {
    const text = files.get(relativePath)!;
    return { text, contentHash: text };
  },
  retryEngineYDocSave: () => "settled",
};

function lease(path: string) {
  const doc = markdownToYDoc(files.get(path)!, CURRENT_READING);
  return {
    getSnapshot: () => ({
      outcome: {
        kind: "bound",
        objectId: path,
        versionId: "main",
        headSha256: files.get(path),
        doc,
        flushPendingLocalUpdates: () => files.set(path, yDocToArtifactMarkdown(doc)),
      },
      saveState: { kind: "saved-here" },
    }),
    unsavedEditsPending: () => false,
    release: () => doc.destroy(),
  };
}

it("keeps noncanonical matches readable and discloses incomplete checks", async () => {
  files.set("Flyer.md", "Doors at 4 PM.");
  files.set("Old.md", "* Doors at 4 PM\n");
  files.set("Mixed.md", "4 PM.\n\n&#49;4 PM.\n");
  const result = await scanNotes(ctx, change, ["Flyer", "Old", "Mixed"].map(page), signal);
  expect(result.checked).toBe(3);
  expect(result.matches.map((n) => n.places)).toEqual([[{ at: 9 }], [{ at: 11 }], [{ at: 0 }]]);
  expect(result.matches[0]!.manual).toBeTruthy();
  expect(result.matches[1]!.manual).toBeTruthy();
  expect(result.skipped).toEqual([
    { page: page("Mixed"), reason: expect.stringMatching(/partial/i) },
  ]);
});

it("reports a paragraph full of unmatched strikes and keeps nearby prose read-only", async () => {
  const paragraph = "~~a ".repeat(12_249) + "4 PM";
  expect(paragraph).toHaveLength(49_000);
  files.set("Flyer.md", `Doors at 4 PM.\n\n${paragraph}\n`);
  const { matches, skipped, checked } = await scanNotes(ctx, change, [page("Flyer")], signal);
  expect(checked).toBe(1);
  expect(matches[0]!.places).toEqual([{ at: 9 }]);
  expect(matches[0]!.manual).toMatch(/24\D?498 tildes.*4\D?096/);
  expect(skipped).toEqual([
    { page: page("Flyer"), reason: expect.stringMatching(/^Partial review.*tildes/) },
  ]);

  const latest = change.latest + "\n" + paragraph;
  files.set("Plan.md", latest);
  try {
    await expect(scanNotes(ctx, { ...change, latest }, [], signal)).rejects.toThrow(
      matches[0]!.manual,
    );
  } finally {
    files.set("Plan.md", change.latest);
  }
});

it("uses a lossy source, stops at the limit and still permits Undo", async () => {
  const text = "4 PM. 4 PM. " + "x".repeat(49_986) + "\n";
  expect(text).toHaveLength(49_999);
  files.set("Flyer.md", text);
  const { source, matches } = await scanNotes(ctx, change, [page("Flyer")], signal);
  expect(matches[0]!.manual).toBeUndefined();
  const saving = vi.fn();
  const first = await changeOne(ctx, change, source, matches[0]!, 0, signal, saving);
  expect(files.get("Flyer.md")).toBe(text.replace("4 PM", "11 AM"));
  expect(first.manual).toMatch(/50\D?001 UTF-16 units.*50\D?000/);
  const second = changeOne(ctx, change, source, first, 1, signal, saving);
  await expect(second).rejects.toThrow(first.manual);
  expect(saving).toHaveBeenCalledTimes(1);
  const restored = await changeOne(ctx, change, source, first, 0, signal, saving);
  expect(restored.manual).toBeUndefined();
  expect(files.get("Flyer.md")).toBe(text);
  expect(files.get("Plan.md")).toBe(change.latest);
});

it("refuses before saving when the editor cannot undo the first of several times", async () => {
  // The repeated time needs context around the struck link for the edit.
  // On Undo, the unique '11 AM' alone gives the editor a different range.
  const text = "~~old [a](b)~~ 4 PM\n**4 PM**, Crew at 4 PM\n";
  files.set("Flyer.md", text);
  const { source, matches } = await scanNotes(ctx, change, [page("Flyer")], signal);
  const target = matches[0]!;
  expect(target.manual).toBeUndefined();
  expect(target.places[0]!.at).toBe(text.indexOf("4 PM"));
  const saving = vi.fn();
  await expect(changeOne(ctx, change, source, target, 0, signal, saving)).rejects.toThrow(
    /isolate/,
  );
  expect(saving).not.toHaveBeenCalled();
  expect(files.get("Flyer.md")).toBe(text);
});

it("clears a refusal after Undo verifies the note again and permits a new edit", async () => {
  const text = "Doors@4 PM. Crew at 4 PM. ~~4 PM~~.\n";
  files.set("Flyer.md", text);
  const { source, matches } = await scanNotes(ctx, change, [page("Flyer")], signal);
  const saving = vi.fn();
  const first = await changeOne(ctx, change, source, matches[0]!, 0, signal, saving);
  expect(first.text).toBe("Doors@11 AM. Crew at 4 PM. ~~4 PM~~.\n");
  files.set("Flyer.md", "Different draft.\n");
  await expect(changeOne(ctx, change, source, first, 1, signal, saving)).rejects.toThrow(/changed/);
  files.set("Flyer.md", first.text);
  const refused = { ...first, failure: "Nothing changed here." };
  const restored = await changeOne(ctx, change, source, refused, 0, signal, saving);
  expect(restored).not.toHaveProperty("failure");
  expect(restored.text).toBe(text);
  const second = await changeOne(ctx, change, source, restored, 1, signal, saving);
  expect(second.text).toBe("Doors@4 PM. Crew at 11 AM. ~~4 PM~~.\n");
  expect(saving).toHaveBeenCalledTimes(3);
});

it("won’t submit a change the editor sees as struck even if review misreads the file", async () => {
  const text = "Doors at **4 PM**. ~~4 PM~~.\n";
  files.set("Flyer.md", text);
  const { source, matches } = await scanNotes(ctx, change, [page("Flyer")], signal);
  const saving = vi.fn();
  const struck = text.lastIndexOf("4 PM");
  const mistaken = { ...matches[0]!, places: [{ at: struck }] };
  const scan = vi.spyOn(await import("./rippleNotes"), "prosePlaces").mockReturnValue([struck]);
  try {
    await expect(changeOne(ctx, change, source, mistaken, 0, signal, saving)).rejects.toThrow(
      /isolate/,
    );
    expect(scan).toHaveBeenCalledTimes(2);
    expect(saving).not.toHaveBeenCalled();
    expect(files.get("Flyer.md")).toBe(text);
  } finally {
    scan.mockRestore();
  }
  const edited = await changeOne(ctx, change, source, matches[0]!, 0, signal, saving);
  expect(edited.text).toBe("Doors at **11 AM**. ~~4 PM~~.\n");
});

it("invalidates the review when the source changes and isolates a stale target", async () => {
  files.set("Flyer.md", "Doors at 4 PM.\n");
  const { source, matches } = await scanNotes(ctx, change, [page("Flyer")], signal);
  const saving = vi.fn();
  const edit = () => changeOne(ctx, change, source, matches[0]!, 0, signal, saving);
  files.set("Flyer.md", "Doors at 5 PM.\n");
  const stale = edit();
  await expect(stale).rejects.toThrow(/changed/);
  await expect(stale).rejects.not.toMatchObject({ scope: "review" });
  files.set("Flyer.md", matches[0]!.text);
  files.set("Plan.md", "Doors at 7 PM.\n");
  try {
    await expect(edit()).rejects.toMatchObject({ scope: "review" });
    expect(saving).not.toHaveBeenCalled();
  } finally {
    files.set("Plan.md", change.latest);
  }
});
