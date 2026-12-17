import { describe, expect, it, vi } from "vitest";
import { getSharedLocalDocument } from "./sharedLocalDocument";
import { documentVersionKey } from "./documentVersionKey";

describe("SharedLocalDocument", () => {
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
});
