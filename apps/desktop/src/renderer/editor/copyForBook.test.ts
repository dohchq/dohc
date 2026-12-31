// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { registerYDocDelivery } from "../pendingYDocDeliveries";
import { readBook, saveBook, type Note } from "./copyForBook";
import { commitCopy, prepareCopy, readReceipt, receipt, threads, type Copy } from "./copyReceipt";

const note: Note = {
  workspaceId: "home",
  objectId: "page",
  room: "room",
  folder: "canvas-a",
  path: "canvas-a/Friday run.md",
  reference: "ref",
  refresh() {},
  open() {},
};
const current = "canvas-a/Copies of Friday run.md";
const old = "canvas-a/Copies of Run (#2).md";
const copy: Copy = {
  text: "Doors at four",
  audience: "Crew",
  place: "0/0/-/-/1.2",
  saved: { moment: "first", block: 1 },
  prepared: "2026-12-31T01:00:00.000Z",
  sent: "2026-12-31T01:01:00.000Z",
};
const signal = new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

function desk(path = note.path, receiptPath = current, saves = 2) {
  const files = new Map([[receiptPath, receipt({ ...note, path }, [copy])]]);
  const reads: string[] = [];
  const lookups: string[] = [];
  const rules: { path: string; visibility: "hidden" }[] = [];
  const room = {
    id: note.room,
    kind: "channel",
    type: "chat",
    fileLinks: { kind: "any" },
    folderPath: note.folder,
  };
  const other = { ...room, id: "other", folderPath: "canvas-b", roomShared: false };
  const api = {
    platform: "win32",
    listChatChannels: async () => ({ channels: [room, other] }),
    describeWorkReferences: async () => ({
      links: [{ reference: note.reference, open: { to: "file", path: note.path } }],
    }),
    listWorkspaceVersions: async () => ({ activeVersionId: "main" }),
    listFileChats: async () => ({ fileObjectId: note.objectId }),
    listWorkspaceFiles: async ({ filePath }: { filePath: string }) => {
      lookups.push(filePath);
      return {
        files: files.has(filePath) ? [{ path: filePath, kind: "file" }] : [],
        visibility: { status: "ready", rules, ignoresCase: true },
      };
    },
    retryEngineYDocSave: async () => "settled",
    listEngineMoments: async (query: { objectId: string; limit: number; cursor?: number }) => {
      assert.equal(query.objectId, note.objectId);
      const end = query.cursor ?? saves;
      const count = Math.min(query.limit, end);
      return {
        activeVersionId: "main",
        nextCursor: end > count ? end - count : null,
        moments: Array.from({ length: count }, (_, i) => ({
          objectId: note.objectId,
          versionId: "main",
          momentOrder: end - i,
          operation: end - i === 2 ? "rename" : "write",
          path: end - i === 1 ? path : note.path,
        })),
      };
    },
    readWorkspaceText: async ({ relativePath }: { relativePath: string }) => {
      reads.push(relativePath);
      return { text: files.get(relativePath), contentHash: "original" };
    },
    writeWorkspaceText: async (input: {
      relativePath: string;
      expectedContentHash: string;
      localMainOnly: boolean;
      text: string;
    }) => {
      assert.equal(input.expectedContentHash, "original");
      assert.equal(input.localMainOnly, true);
      assert.ok(files.has(input.relativePath));
      files.set(input.relativePath, input.text);
      return { status: "written" };
    },
  };
  vi.stubGlobal("dohcDesktop", api);
  return { api, files, reads, lookups, rules, other };
}

it("flushes a just-typed edit and waits for the engine before reviewing saved passages", async () => {
  const { api } = desk();
  let state = "typing";
  const stop = registerYDocDelivery({
    target: note,
    pending: () => state === "typing",
    flush: async () => {
      state = "delivered";
    },
  });
  api.retryEngineYDocSave = async () => {
    assert.equal(state, "delivered");
    await Promise.resolve();
    state = "settled";
    return state;
  };
  try {
    await readBook(note, signal);
    assert.equal(state, "settled");
  } finally {
    stop();
  }
  api.retryEngineYDocSave = async () => "closed";
  await assert.rejects(readBook(note, signal), /[Rr]eopen this note/);
});

it("finds the old receipt by this page’s History and appends to it after 1,000 saves", async () => {
  const { files, reads, lookups } = desk("canvas-a/Run (#2).md", old, 1001);
  files.set("canvas-a/Copies of Dad.md", "Unrelated");
  const before = files.get(old);
  const book = await readBook(note, signal);
  assert.deepEqual(lookups, [current, old]);
  assert.deepEqual(reads, [old]);
  assert.equal(files.get(old), before);
  assert.equal(book.copies[0]?.sent, copy.sent);
  const passage = { text: "Doors at six", place: copy.place };
  const action = prepareCopy(book, "Crew", passage, threads(book.copies)[0]);
  await saveBook(note, action);
  assert.ok(!files.has(current));
  const entries = readReceipt(note, files.get(old)!);
  assert.equal(entries[0]?.sent, copy.sent);
  assert.equal(entries[1]?.original, 1);
  assert.equal((await readBook(note, signal)).copies[1]?.text, passage.text);

  const older = desk("canvas-a/Run (#2).md", old, 4101);
  const incomplete = await readBook(note, signal);
  assert.match(incomplete.notice ?? "", /82 History pages/);
  assert.deepEqual(older.reads, []);
});

it("points to a receipt left behind without reading across canvases, then accepts a moved receipt", async () => {
  const previous = "canvas-b/Copies of Run (#2).md";
  const { files, reads } = desk("canvas-b/Run (#2).md", previous);
  await assert.rejects(readBook(note, signal), /Copies of Run \(#2\).md.*Copies of Friday run.md/);
  assert.deepEqual(reads, []);
  files.set(current, files.get(previous)!);
  files.delete(previous);
  assert.equal((await readBook(note, signal)).copies[0]?.sent, copy.sent);
  assert.deepEqual(reads, [current]);
});

it("never opens hidden or shared candidates and rejects a relocated receipt before saving", async () => {
  const { files, reads, rules, other, lookups } = desk("canvas-b/Run (#2).md", old);
  other.roomShared = true;
  rules.push({ path: old.toLowerCase(), visibility: "hidden" });
  const skipped = await readBook(note, signal);
  assert.equal(skipped.hash, null);
  assert.match(skipped.notice ?? "", /previous canvas/);
  assert.deepEqual(reads, []);
  assert.ok(lookups.every((path) => !path.startsWith("canvas-b/")));
  rules.length = 0;
  const book = await readBook(note, signal);
  assert.equal(book.path, old);
  const action = prepareCopy(book, "Guests", { text: copy.text, place: copy.place });
  files.set(current, files.get(old)!);
  files.delete(old);
  const checked = await readBook(note, signal, action);
  await assert.rejects(
    commitCopy(
      action,
      checked,
      () => true,
      async () => assert.fail(),
      async () => assert.fail(),
    ),
    /receipt changed/,
  );
});

it("refuses a damaged receipt and never adopts another page’s old copies", async () => {
  const path = "canvas-a/Run (#2).md";
  const { files } = desk(path, old);
  const edited = files.get(old) + "My private notes\n";
  files.set(old, edited);
  await assert.rejects(readBook(note, signal), /edited/);
  assert.equal(files.get(old), edited);
  const replacement = receipt({ path, objectId: "different-page" }, [copy]);
  files.set(old, replacement);
  assert.deepEqual((await readBook(note, signal)).copies, []);
  assert.equal(files.get(old), replacement);
});

it("rechecks the canvas before opening an old receipt after paging History", async () => {
  const { api, reads } = desk("canvas-a/Run (#2).md", old, 51);
  const list = api.listEngineMoments;
  api.listEngineMoments = async (query) => {
    const page = await list(query);
    if (query.cursor) api.listChatChannels = async () => ({ channels: [] });
    return page;
  };
  await assert.rejects(readBook(note, signal), /private canvas/);
  assert.deepEqual(reads, []);
});
