import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exportPortableScene } from "@dohc/excalidraw-scene";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { liveInk } from "../renderer/canvas/canvasInk";
import { appendToLine } from "../testing/noteLines";
import { listLiveDraftRecovery, workspaceDraftStore } from "./liveDraftRecovery";
import { createTestScratch } from "./testTemp";
import { waitForPathMoments } from "./waitForPathMoments";
import { engine, openRealCapture } from "./workspaceEngineCaptureRust.fixture";

// A version change never stops for a page whose file is gone: text no save
// recorded is kept as a draft first, and the person is told once, by name.

function draw(doc: Y.Doc, id: string): Y.Doc {
  const line = { id, index: "a0", type: "line", x: 0, y: 0, width: 3, height: 4 };
  const points = [
    [0, 0],
    [3, 4],
  ];
  liveInk(doc, "").write([
    { ...line, points, version: 1, versionNonce: 1, isDeleted: false } as never,
  ]);
  return doc;
}
const drawing = (id: string) => exportPortableScene(draw(new Y.Doc(), id));
const isDrawing = (path: string) => path.endsWith(".excalidraw");

// A workspace on a version called Draft, made from Main while both hold
// `paths`, with drafts in a real store as the app keeps them.
async function openDraftVersion(paths: readonly string[]) {
  const workspaceId = "page-gone";
  const draftStore = await createTestScratch("dohc-page-gone-drafts-");
  const store = workspaceDraftStore(draftStore, workspaceId, () => {});
  const told: string[] = [];
  const disk = { full: false };
  const opened = await openRealCapture(
    workspaceId,
    {
      settleDebounceMs: 60_000,
      preserveUnsentState: async (draft) => {
        if (disk.full) throw Object.assign(new Error("ENOSPC: /private/x"), { code: "ENOSPC" });
        return store.preserveUnsentState(draft);
      },
      discardUnsentState: store.discardUnsentState,
      onTextKept: (path) => told.push(path),
    },
    undefined,
    2,
  );
  const { capture, root } = opened;
  const file = (path: string) => join(root, path);
  try {
    for (const path of paths)
      await writeFile(file(path), isDrawing(path) ? drawing("base") : "base\n");
    for (const path of paths) await waitForPathMoments(capture, path, 1);
    const draft = (await capture.createVersion("Draft")).activeVersionId;
    const openPage = async (path: string) => {
      const editor = new Y.Doc();
      const states: string[] = [];
      const session = await capture.openYDocSession({
        path,
        contentKind: isDrawing(path) ? "scene" : "richdoc",
        onRemoteUpdate: (update) => Y.applyUpdate(editor, update),
        onSaveState: (state) => states.push(state),
      });
      Y.applyUpdate(editor, session.initialUpdate);
      const type = (text: string) => {
        const before = Y.encodeStateVector(editor);
        if (isDrawing(path)) draw(editor, text.trim());
        else appendToLine(editor, 0, text);
        session.applyLocalUpdate(Y.encodeStateAsUpdate(editor, before));
      };
      return { session, states, type };
    };
    return {
      ...opened,
      draft,
      file,
      told,
      disk,
      openPage,
      // A page dohc saved, closed and opened again: the engine has only the
      // file to prove it, and the file goes.
      reopened: async (path: string) => {
        const first = await openPage(path);
        first.type(" saved");
        await first.session.settleNow();
        await first.session.close();
        return openPage(path);
      },
      deleteFile: async (path: string) => {
        await rm(file(path));
        capture.observeFileEvents([{ path, operation: "delete" }]);
      },
      drafts: async () =>
        (await listLiveDraftRecovery(draftStore, workspaceId)).map(
          ({ path, text }) => `${path}: ${text}`,
        ),
    };
  } catch (error) {
    await opened.stop();
    throw error;
  }
}
type Opened = Awaited<ReturnType<typeof openDraftVersion>>;

const outside: [string, (opened: Opened, path: string) => Promise<unknown>][] = [
  ["deleted", ({ deleteFile }, path) => deleteFile(path)],
  [
    "written again",
    async ({ file }, path) => {
      await rm(file(path));
      await writeFile(file(path), isDrawing(path) ? drawing("outside") : "outside\n");
    },
  ],
  ["replaced by a folder", ({ file }, path) => rm(file(path)).then(() => mkdir(file(path)))],
  [
    "replaced by a link",
    ({ file }, path) => rm(file(path)).then(() => symlink("elsewhere", file(path))),
  ],
];
const cases = ["note.md", "Drawing.excalidraw"].flatMap((path) =>
  outside.map(([what, change]) => [path, what, change] as const),
);

// What the engine itself says of a folder or link in a file's place.
const switches = async (opened: Opened, what: string) => {
  const switched = opened.capture.switchVersion("main");
  if (!what.startsWith("replaced")) return await switched;
  return await switched.catch((error: Error & { keptPages?: string[] }) => {
    expect(error.message).toBe("file-write-incomplete");
    return error;
  });
};

it.skipIf(engine.missing).each(cases)(
  "closes %s without a word when it was %s and nothing is unsaved",
  async (path, what, change) => {
    const opened = await openDraftVersion([path]);
    const { capture, file, draft } = opened;
    try {
      const page = await opened.reopened(path);
      page.states.length = 0;
      await change(opened, path);
      const made = await capture.createVersion("Ideas").catch((error: Error) => error.message);
      if (what.startsWith("replaced")) expect(made).not.toBe("conflict-stale-target");
      else expect(made).toHaveProperty("activeVersionId");
      expect(made).not.toHaveProperty("keptPages");
      await switches(opened, what);
      expect(page.states).not.toContain("error");
      expect(await opened.drafts()).toEqual([]);
      expect(opened.told).toEqual([]);
      if (what !== "deleted") return;
      expect(await readFile(file(path), "utf8")).toContain("base");
      await capture.switchVersion(draft);
      expect(existsSync(file(path))).toBe(false);
    } finally {
      await opened.stop();
    }
  },
  60_000,
);

it.skipIf(engine.missing).each(cases)(
  "keeps the unsaved text of %s and goes on when it was %s",
  async (path, what, change) => {
    const opened = await openDraftVersion([path]);
    const { capture, root, file, draft } = opened;
    try {
      const page = await opened.reopened(path);
      await change(opened, path);
      page.type(" unsaved");
      const switched = await switches(opened, what);
      expect(switched.keptPages).toEqual([path]);
      expect(opened.told).toEqual([path]);
      const [kept, ...more] = await opened.drafts();
      expect(more).toEqual([]);
      expect(kept).toContain("unsaved");
      if (switched instanceof Error) return;
      expect(await readdir(root)).toEqual([".dohc", path].toSorted());
      expect(await readFile(file(path), "utf8")).not.toContain("saved");
      expect(page.states.at(-1)).not.toBe("error");
      await capture.switchVersion(draft);
      expect(existsSync(file(path))).toBe(what !== "deleted");
      // Making a version checks every page of this one.
      await expect(capture.createVersion("Ideas")).resolves.not.toHaveProperty("keptPages");
      expect(await opened.drafts()).toEqual([kept]);
    } finally {
      await opened.stop();
    }
  },
  60_000,
);

const changes: [string, (opened: Opened) => Promise<{ keptPages?: string[] }>][] = [
  ["create", ({ capture }) => capture.createVersion("Ideas")],
  ["merge", ({ capture, draft }) => capture.mergeVersionIntoMain(draft)],
  ["update", ({ capture, draft }) => capture.updateVersionFromMain(draft)],
  [
    "conflict resolution",
    async ({ capture }) => {
      const [conflict] = (await capture.listOpenConflictsPage()).conflicts;
      return capture.resolveConflict(conflict!.id, { kind: "keep-current" });
    },
  ],
];

it.skipIf(engine.missing).each(changes)(
  "names the one page a %s kept text of, and saves one still on its file",
  async (name, change) => {
    const opened = await openDraftVersion(["typed.md", "clean.md", "saved.md", "clash.md"]);
    const { capture, file, draft } = opened;
    try {
      if (name === "conflict resolution") {
        await writeFile(file("clash.md"), "draft\n");
        await capture.switchVersion("main");
        await writeFile(file("clash.md"), "main\n");
        await capture.mergeVersionIntoMain(draft);
      }
      const typed = await opened.openPage("typed.md");
      await opened.openPage("clean.md");
      const saved = await opened.openPage("saved.md");
      await opened.deleteFile("typed.md");
      await opened.deleteFile("clean.md");
      typed.type(" unsaved");
      saved.type(" on its file");
      expect((await change(opened)).keptPages).toEqual(["typed.md"]);
      expect(opened.told).toEqual(["typed.md"]);
      expect(await opened.drafts()).toEqual(["typed.md: base unsaved\n"]);
      expect(await readFile(file("saved.md"), "utf8")).toBe("base on its file\n");
      expect(existsSync(file("typed.md"))).toBe(false);
      expect(existsSync(file("clean.md"))).toBe(false);
    } finally {
      await opened.stop();
    }
  },
  60_000,
);

it.skipIf(engine.missing)(
  "keeps the text of a page whose tab closed, or that only an agent held, and names it",
  async () => {
    const opened = await openDraftVersion(["note.md"]);
    try {
      const page = await opened.openPage("note.md");
      await opened.deleteFile("note.md");
      page.type(" unsaved");
      await expect(page.session.close()).rejects.toThrow("conflict-stale-target");
      await expect(opened.capture.switchVersion("main")).resolves.toMatchObject({
        keptPages: ["note.md"],
      });
      expect(await opened.drafts()).toEqual(["note.md: base unsaved\n"]);
      expect(opened.told).toEqual(["note.md"]);
    } finally {
      await opened.stop();
    }
  },
  60_000,
);

it.skipIf(engine.missing)(
  "refuses only when the draft cannot be stored, and leaves the page as it was",
  async () => {
    const opened = await openDraftVersion(["note.md"]);
    const { capture, disk } = opened;
    try {
      const page = await opened.openPage("note.md");
      await opened.deleteFile("note.md");
      page.type(" first");
      disk.full = true;
      await expect(capture.switchVersion("main")).rejects.toThrow(
        "“note.md” has edits that weren't saved to it, and dohc couldn't keep them (ENOSPC). Nothing changed. Check this computer's free space and folder access, then try again.",
      );
      expect((await capture.listVersions()).activeVersionId).toBe(opened.draft);
      expect(opened.told).toEqual([]);
      disk.full = false;
      page.type(" second");
      await expect(capture.switchVersion("main")).resolves.toMatchObject({
        keptPages: ["note.md"],
      });
      expect(await opened.drafts()).toEqual(["note.md: base first second\n"]);
    } finally {
      await opened.stop();
    }
  },
  60_000,
);

it.skipIf(engine.missing)(
  "still has the draft, and both versions, when the engine crashes right after the switch",
  async () => {
    const opened = await openDraftVersion(["note.md"]);
    let restarted: Awaited<ReturnType<typeof openRealCapture>> | undefined;
    try {
      const page = await opened.openPage("note.md");
      await opened.deleteFile("note.md");
      page.type(" unsaved");
      await opened.capture.switchVersion("main");
      opened.killEngine();
      await opened.stopEngine();
      expect(await opened.drafts()).toEqual(["note.md: base unsaved\n"]);

      restarted = await openRealCapture(opened.workspaceId, {}, opened.root);
      await restarted.health();
      expect(await readFile(opened.file("note.md"), "utf8")).toBe("base\n");
      await restarted.capture.switchVersion(opened.draft);
      expect(existsSync(opened.file("note.md"))).toBe(false);
      await vi.waitFor(async () => expect(await readdir(opened.root)).toEqual([".dohc"]));
    } finally {
      await restarted?.stop();
      await opened.stop();
    }
  },
  60_000,
);

it.skipIf(engine.missing).each(["clean", "unsaved"] as const)(
  "changes version over an idle %s page after its engine was killed",
  async (state) => {
    const opened = await openDraftVersion(["note.md"]);
    const { capture, file } = opened;
    try {
      const page = await opened.openPage("note.md");
      if (state === "unsaved") {
        page.type(" unsaved");
        // Its turn comes once the engine has the edit.
        await page.session.applyDecidedLocalUpdate(() => null);
      }
      opened.killEngine();
      const { keptPages } = await capture.switchVersion("main");
      expect(keptPages).toEqual(state === "clean" ? undefined : ["note.md"]);
      expect(await opened.drafts()).toEqual(state === "clean" ? [] : ["note.md: base unsaved\n"]);
      expect(await readFile(file("note.md"), "utf8")).toBe("base\n");
      // The page opens again, so no lease is left behind.
      await (await opened.openPage("note.md")).session.close();
      await capture.createVersion("Ideas");
    } finally {
      await opened.stop();
    }
  },
  60_000,
);

// Making a version refuses while the engine still holds what the page's file
// lacks, and a killed engine holds the edits it had recorded.
it.skipIf(engine.missing).each(["note.md", "Drawing.excalidraw"])(
  "makes a version straight after the engine under an unsaved %s was killed",
  async (path) => {
    const opened = await openDraftVersion([path]);
    const { capture, file } = opened;
    try {
      const page = await opened.openPage(path);
      page.type(" unsaved");
      // Its turn comes once the engine has the edit.
      await page.session.applyDecidedLocalUpdate(() => null);
      opened.killEngine();
      expect((await capture.createVersion("Ideas")).keptPages).toEqual([path]);
      expect((await opened.drafts()).join()).toContain("unsaved");
      await vi.waitFor(async () => expect(await readFile(file(path), "utf8")).toContain("unsaved"));
      await expect(capture.createVersion("More")).resolves.not.toHaveProperty("keptPages");
    } finally {
      await opened.stop();
    }
  },
  60_000,
);
