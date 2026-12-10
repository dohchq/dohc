import { describe, expect, it, vi } from "vitest";
import { acquireSharedLocalDocument, getSharedLocalDocument } from "./sharedLocalDocument";
import { documentVersionKey } from "./documentVersionKey";

describe("SharedLocalDocument", () => {
  it("keeps a plain-file write conflict in the existing error state", async () => {
    const buffer = getSharedLocalDocument(documentVersionKey("ws", "save-state-conflict.txt", 1));
    const source = {};
    buffer.initializeRead("before", "hash-1", buffer.beginRead());
    buffer.publishDraft("draft", source);
    const result = await buffer.write(source, async () => ({
      status: "conflict",
      currentContentHash: "hash-2",
    }));
    expect(result.status).toBe("conflict");
    expect(buffer.getSnapshot().saveState).toEqual({
      kind: "error",
      reason: "The file changed on disk.",
      issueId: null,
    });
    expect(buffer.getSnapshot().body).toBe("draft");
  });

  it("waits for the final writer before releasing an unused dirty identity", async () => {
    const key = documentVersionKey("ws", "writer-release.md", 1);
    const buffer = getSharedLocalDocument(key);
    const release = buffer.retain();
    buffer.initializeRead("before", "hash-1", buffer.beginRead());
    buffer.publishDraft("after", {});
    let finishWrite!: () => void;
    const writePending = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const writing = buffer.write({}, async () => {
      await writePending;
      return { status: "conflict", currentContentHash: "hash-2" };
    });

    release();
    buffer.releaseUnusedDraft();
    expect(getSharedLocalDocument(key)).toBe(buffer);

    finishWrite();
    await writing;
    expect(getSharedLocalDocument(key)).not.toBe(buffer);
  });

  it("does not release a dirty identity while another pane retains it", () => {
    const key = documentVersionKey("ws", "peer-retained.md", 1);
    const buffer = getSharedLocalDocument(key);
    const releaseUnmountedPane = buffer.retain();
    buffer.initializeRead("before", "hash-1", buffer.beginRead());
    buffer.publishDraft("first draft", {});
    releaseUnmountedPane();

    const peer = acquireSharedLocalDocument(key);
    buffer.releaseUnusedDraft();
    peer.buffer.publishDraft("peer draft", {});
    peer.release();

    expect(getSharedLocalDocument(key)).toBe(buffer);
  });

  it("does not retire an owned draft while its writer is active", async () => {
    const key = documentVersionKey("ws", "captured-writing.txt", 2);
    const buffer = getSharedLocalDocument(key);
    const source = {};
    buffer.initializeRead("before", "hash-1", buffer.beginRead());
    buffer.publishDraft("captured draft", source);
    let finishWrite!: () => void;
    const heldWrite = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const writing = buffer.write(source, async () => {
      await heldWrite;
      return { status: "conflict", currentContentHash: "hash-2" };
    });

    buffer.retireCapturedDraft(source);

    expect(buffer.getSnapshot()).toMatchObject({
      body: "captured draft",
      dirty: true,
      saveState: { kind: "saving" },
      source,
    });
    finishWrite();
    await writing;
  });

  it("serializes overlapping saves and writes the newest draft with the new hash", async () => {
    const buffer = getSharedLocalDocument(documentVersionKey("ws", "overlap.txt", 1));
    const release = buffer.retain();
    buffer.initializeRead("zero", "hash-0", buffer.beginRead());
    buffer.publishDraft("one", {});

    let finishFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const writes: Array<[string, string]> = [];
    const writer = vi.fn(async (body: string, hash: string) => {
      writes.push([body, hash]);
      if (writes.length === 1) await firstPending;
      return { status: "written" as const, contentHash: `hash-${writes.length}` };
    });

    const first = buffer.write({}, writer);
    buffer.publishDraft("two", {});
    const second = buffer.write({}, writer);
    finishFirst();
    await Promise.all([first, second]);

    expect(writes).toEqual([
      ["one", "hash-0"],
      ["two", "hash-1"],
    ]);
    expect(buffer.getSnapshot()).toMatchObject({
      body: "two",
      contentHash: "hash-2",
      dirty: false,
    });
    release();
  });

  it("keeps a newer peer as the source when an older writer succeeds", async () => {
    const buffer = getSharedLocalDocument(documentVersionKey("ws", "source-owner.txt", 1));
    const release = buffer.retain();
    const writerSource = {};
    const peerSource = {};
    buffer.initializeRead("zero", "hash-0", buffer.beginRead());
    buffer.publishDraft("writer", writerSource);
    let finishWrite!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const writing = buffer.write(writerSource, async () => {
      await pending;
      return { status: "written", contentHash: "hash-1" };
    });
    buffer.publishDraft("peer", peerSource);

    finishWrite();
    await writing;

    expect(buffer.getSnapshot()).toMatchObject({
      body: "peer",
      contentHash: "hash-1",
      dirty: true,
      saveState: { kind: "saving" },
    });
    expect(buffer.getSnapshot().source).toBe(peerSource);
    release();
  });

  it("rejects a read that started before a shared write completed", async () => {
    const buffer = getSharedLocalDocument(documentVersionKey("ws", "write-before-read.txt", 1));
    const release = buffer.retain();
    const source = {};
    buffer.initializeRead("before", "hash-0", buffer.beginRead());
    const staleRead = buffer.beginRead();
    buffer.publishDraft("after", source);

    await buffer.write(source, async () => ({
      status: "written",
      contentHash: "hash-1",
    }));

    expect(buffer.acceptRead("before", "hash-0", {}, false, staleRead)).toBe(false);
    expect(buffer.getSnapshot()).toMatchObject({
      body: "after",
      contentHash: "hash-1",
      dirty: false,
      saveState: { kind: "saved-here" },
    });
    const freshRead = buffer.beginRead();
    expect(buffer.acceptRead("fresh", "hash-2", {}, false, freshRead)).toBe(true);
    release();
  });

  it("recovers after a writer rejects without poisoning later writes", async () => {
    const buffer = getSharedLocalDocument(documentVersionKey("ws", "retry-after-error.txt", 1));
    const release = buffer.retain();
    const source = {};
    buffer.initializeRead("before", "hash-1", buffer.beginRead());
    buffer.publishDraft("after", source);

    const writeError = new Error("disk unavailable");
    await expect(buffer.write(source, vi.fn().mockRejectedValue(writeError))).rejects.toBe(
      writeError,
    );
    expect(buffer.getSnapshot()).toMatchObject({
      body: "after",
      contentHash: "hash-1",
      dirty: true,
      saveState: { kind: "error" },
      source,
    });

    const retryWriter = vi.fn().mockResolvedValue({
      status: "written" as const,
      contentHash: "hash-2",
    });
    await expect(buffer.write(source, retryWriter)).resolves.toMatchObject({
      status: "written",
      body: "after",
      expectedContentHash: "hash-1",
      contentHash: "hash-2",
    });
    await expect(buffer.settled()).resolves.toBeUndefined();
    expect(retryWriter).toHaveBeenCalledWith("after", "hash-1");
    expect(buffer.getSnapshot()).toMatchObject({
      body: "after",
      contentHash: "hash-2",
      dirty: false,
      saveState: { kind: "saved-here" },
    });
    release();
  });

  it("refuses an external reread while a lazy draft still owns the clean baseline", () => {
    const buffer = getSharedLocalDocument(documentVersionKey("ws", "pending-read.md", 1));
    const release = buffer.retain();
    const draftSource = {};
    const readSource = {};
    const materialize = vi.fn(() => "local draft");
    buffer.initializeRead("before", "hash-1", buffer.beginRead());
    buffer.setPendingDraft({ source: draftSource, materialize });

    expect(buffer.acceptRead("external", "hash-2", readSource, false, buffer.beginRead())).toBe(
      false,
    );
    expect(materialize).not.toHaveBeenCalled();
    expect(buffer.getSnapshot()).toMatchObject({
      body: "before",
      contentHash: "hash-1",
      dirty: false,
    });

    expect(buffer.materializePendingDraft()).toBe("local draft");
    expect(buffer.getSnapshot()).toMatchObject({
      body: "local draft",
      contentHash: "hash-1",
      dirty: true,
    });
    release();
  });

  it("preserves a queued peer draft when a conflict reread is forced", async () => {
    const buffer = getSharedLocalDocument(documentVersionKey("ws", "conflict.txt", 1));
    const release = buffer.retain();
    const writerSource = {};
    const peer = {};
    buffer.initializeRead("disk before", "hash-1", buffer.beginRead());
    buffer.publishDraft("writer draft", writerSource);
    let finishWrite!: () => void;
    const writePending = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const writing = buffer.write(writerSource, async () => {
      await writePending;
      return { status: "conflict", currentContentHash: "hash-2" };
    });
    buffer.publishDraft("peer draft", peer);
    finishWrite();
    await writing;

    expect(buffer.acceptRead("disk after", "hash-2", writerSource, true, buffer.beginRead())).toBe(
      false,
    );

    expect(buffer.getSnapshot()).toMatchObject({
      body: "peer draft",
      contentHash: "hash-1",
      dirty: true,
      saveState: { kind: "error" },
    });
    release();
  });

  it("refuses a newer initialization while local work is busy and blocks older responses", async () => {
    const buffer = getSharedLocalDocument(documentVersionKey("ws", "busy-initialization.md", 1));
    const release = buffer.retain();
    const source = {};
    buffer.initializeRead("before", "hash-0", buffer.beginRead());
    const older = buffer.beginRead();
    const newer = buffer.beginRead();
    buffer.publishDraft("local draft", source);

    expect(buffer.initializeRead("newer", "hash-2", newer)).toBe(false);
    await buffer.write(source, async () => ({
      status: "written",
      contentHash: "hash-written",
    }));
    expect(buffer.initializeRead("older", "hash-1", older)).toBe(false);
    expect(buffer.getSnapshot()).toMatchObject({
      body: "local draft",
      contentHash: "hash-written",
      dirty: false,
      saveState: { kind: "saved-here" },
    });
    release();
  });

  it("isolates the same path across workspaces and version reopen keys", () => {
    const first = getSharedLocalDocument(documentVersionKey("ws-a", "a.txt", 1));
    const otherWorkspace = getSharedLocalDocument(documentVersionKey("ws-b", "a.txt", 1));
    const otherVersion = getSharedLocalDocument(documentVersionKey("ws-a", "a.txt", 2));
    const releases = [first.retain(), otherWorkspace.retain(), otherVersion.retain()];

    first.initializeRead("first", "hash-a", first.beginRead());
    otherWorkspace.initializeRead("workspace", "hash-b", otherWorkspace.beginRead());
    otherVersion.initializeRead("version", "hash-c", otherVersion.beginRead());

    expect(first.getSnapshot().body).toBe("first");
    expect(otherWorkspace.getSnapshot().body).toBe("workspace");
    expect(otherVersion.getSnapshot().body).toBe("version");
    for (const release of releases) release();
  });

  it("replaces a refused switch draft with the authoritative version read", () => {
    const buffer = getSharedLocalDocument(documentVersionKey("ws", "a.md", 2));
    const release = buffer.retain();
    buffer.publishDraft("old-version edit", {});

    buffer.reset("new version", "hash-new", {});

    expect(buffer.getSnapshot()).toMatchObject({
      body: "new version",
      contentHash: "hash-new",
      dirty: false,
      saveState: { kind: "saved-here" },
    });
    release();
  });
});
