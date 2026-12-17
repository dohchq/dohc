import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { VERSIONED_METHOD, DaemonRefusalError, type Request } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { mockDaemonSessions } from "../testing/liveEngineSessions";
import {
  createWorkspaceEngineCapture,
  type RestoreOutcome,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";
import { RESTORE_REFUSAL_WORDS } from "../ipc/errorWords";
import { restoreRequestId } from "./restoreWriteIdentity";

import { createTestScratch } from "./testTemp";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import {
  hasRetainedLiveDraft,
  preserveUnsentLiveDraft,
  removeLiveDraftCopies,
} from "./liveDraftRecovery";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const RESTORER = { kind: "human", humanId: "local-person" } as const;

// A keyed restore while `momentId` is still the file's newest moment.
function keyed(momentId: string, extra?: { aloneInFolder: true }) {
  return {
    expectedHeadMomentId: momentId,
    requestId: restoreRequestId("engine-restore-test", momentId),
    ...extra,
  };
}

function restoredOf(outcome: RestoreOutcome) {
  if (outcome.kind !== "restored") throw new Error(`Expected a restore, got ${outcome.kind}`);
  return outcome;
}

async function write(root: string, path: string, contents: string) {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, contents);
}

async function readText(root: string, path: string): Promise<string> {
  return readFile(join(root, path), "utf8");
}

function capture(
  root: string,
  loopback: VersionedLoopbackEngine,
  requests?: Request[],
  hasRetainedLiveDraft?: (path: string, objectId: string) => Promise<boolean>,
): WorkspaceEngineCapture {
  const workspaceId = "engine-restore-test";
  return createWorkspaceEngineCapture({
    workspaceId,
    rootPath: root,
    attachmentId: Symbol("test-workspace-attachment"),
    rustEngineSessions: mockDaemonSessions({ rootPath: root, workspaceId, loopback, requests }),
    hasRetainedLiveDraft,
  });
}

describe("engine history reads", () => {
  it("classifies the synced deletion refusal without writing the restored text", async () => {
    const root = await createTestScratch("dohc-engine-restore-guard-");
    const loopback = new VersionedLoopbackEngine();
    const engine = capture(root, loopback);
    try {
      await write(root, "a.md", "Paris");
      await engine.flush();
      await write(root, "a.md", "Tokyo");
      engine.observeFileEvents([{ path: "a.md", operation: "update" }]);
      await engine.flush();
      const source = (await engine.listMoments()).moments[0]!;
      const send = loopback.sendRequest.bind(loopback);
      vi.spyOn(loopback, "sendRequest").mockImplementation(async (request) => {
        if (request.method === VERSIONED_METHOD.textWrite)
          throw new DaemonRefusalError(
            { code: "INVALID_PARAMS", message: "synced-deletion-revival-refused", retry: "no" },
            null,
          );
        return send(request);
      });
      await expect(engine.restoreFileToBeforeMoment(source.id, RESTORER)).rejects.toMatchObject({
        name: "SyncedDeletionRevivalError",
        path: "a.md",
        restore: true,
      });
      expect(await readText(root, "a.md")).toBe("Tokyo");
    } finally {
      await engine.stop();
    }
  });
  it("lists the active version's moments newest first and reads one payload", async () => {
    const root = await createTestScratch("dohc-engine-restore-");
    await write(root, "a.md", "first\n");
    const loopback = new VersionedLoopbackEngine();
    const requests: Request[] = [];
    const engine = capture(root, loopback, requests);
    engine.start();
    await engine.flush();
    await write(root, "a.md", "second\n");
    engine.observeFileEvents([{ path: "a.md", operation: "update" }]);
    await engine.flush();

    const page = await engine.listMoments();
    const methods = requests.map((request) => request.method);
    expect(methods).toContain("workspace.open");
    expect(methods).not.toContain(VERSIONED_METHOD.textWrite);
    expect(methods).toContain(VERSIONED_METHOD.historyPage);
    expect(loopback.requests.map((request) => request.method)).toContain(
      VERSIONED_METHOD.textWrite,
    );
    expect(page.activeVersionId).toBe("main");
    expect(page.moments).toHaveLength(2);
    expect(page.moments[0].recordedAtMs).toBeGreaterThanOrEqual(page.moments[1].recordedAtMs);
    expect(page.nextCursor).toBeNull();

    const detail = await engine.readMoment(page.moments[0].id);
    expect(detail?.protected).toBe(false);
    const payload = detail?.protected === false ? detail.moment.payload : undefined;
    expect(payload?.before?.text).toBe("first\n");
    expect(payload?.after.text).toBe("second\n");
    await engine.stop();
  });
});

describe("engine restore", () => {
  it("restores after the unseen main draft is reviewed and does not block a new object at its path", async () => {
    const root = await createTestScratch("dohc-engine-leftover-draft-");
    const recovery = await createTestScratch("dohc-live-draft-recovery-");
    const workspaceId = "engine-restore-test";
    await write(root, "a.txt", "saved original\n");
    const engine = capture(root, new VersionedLoopbackEngine(), undefined, (path, objectId) =>
      hasRetainedLiveDraft(recovery, workspaceId, path, objectId),
    );
    const seen = new Y.Doc(),
      unseen = new Y.Doc();
    engine.start();
    try {
      await engine.flush();
      const original = (await engine.listMoments()).moments[0]!;
      await write(root, "a.txt", "saved revision\n");
      engine.observeFileEvents([{ path: "a.txt", operation: "update" }]);
      await engine.flush();
      const edit = (await engine.listMoments()).moments[0]!;
      if (!edit.objectId) throw new Error("Expected a file object");
      seen.getText("plainText").insert(0, "renderer copy");
      unseen.getText("plainText").insert(0, "unseen main copy");
      for (const doc of [seen, unseen]) {
        await preserveUnsentLiveDraft(recovery, workspaceId, {
          path: "a.txt",
          objectId: edit.objectId,
          contentKind: "plaintext",
          doc,
        });
      }
      const remaining = await removeLiveDraftCopies(
        recovery,
        workspaceId,
        edit.objectId,
        createHash("sha256").update(Y.encodeStateAsUpdate(seen)).digest("hex"),
        Date.now(),
        "a.txt",
      );
      await expect(
        engine.tryRestoreFileToBeforeMoment(edit.id, RESTORER, keyed(edit.id)),
      ).resolves.toEqual({ kind: "local-changes" });
      expect(remaining).toEqual([expect.objectContaining({ text: "unseen main copy" })]);
      await removeLiveDraftCopies(
        recovery,
        workspaceId,
        edit.objectId,
        createHash("sha256").update(Y.encodeStateAsUpdate(unseen)).digest("hex"),
        Date.now(),
        "a.txt",
        remaining[0]!.recordId,
      );
      restoredOf(await engine.tryRestoreFileToBeforeMoment(edit.id, RESTORER, keyed(edit.id)));
      expect(await readText(root, "a.txt")).toBe("saved original\n");
      await rm(join(root, "a.txt"));
      engine.observeFileEvents([{ path: "a.txt", operation: "delete" }]);
      await engine.flush();
      await write(root, "a.txt", "new file\n");
      engine.observeFileEvents([{ path: "a.txt", operation: "update" }]);
      await engine.flush();
      const created = (await engine.listMoments()).moments[0]!;
      if (!created.objectId) throw new Error("Expected a new file object");
      expect(created.objectId).not.toBe(edit.objectId);
      // History can still show the original creation next to the replacement.
      await expect(engine.restoreFileToBeforeMoment(original.id, RESTORER)).rejects.toThrow(
        RESTORE_REFUSAL_WORDS["path-collision"],
      );
      expect(await readText(root, "a.txt")).toBe("new file\n");
      expect(await hasRetainedLiveDraft(recovery, workspaceId, "a.txt", created.objectId)).toBe(
        false,
      );
      await expect(
        engine.tryRestoreFileToBeforeMoment(created.id, RESTORER, keyed(created.id)),
      ).resolves.toMatchObject({ kind: "restored", restored: "deleted" });
      expect(existsSync(join(root, "a.txt"))).toBe(false);
    } finally {
      seen.destroy();
      unseen.destroy();
      await engine.stop();
    }
  });

  it("brings a removed binary file back with its original identity, so widgets find it", async () => {
    const root = await createTestScratch("dohc-engine-undo-");
    const bytes = Buffer.from("%PDF-1.7 flyer");
    await writeFile(join(root, "flyer.pdf"), bytes);
    const requests: Request[] = [];
    const engine = capture(root, new VersionedLoopbackEngine(), requests);
    engine.start();
    try {
      await engine.flush();
      const created = (await engine.listMoments()).moments[0]!;
      const removed = restoredOf(
        await engine.tryRestoreFileToBeforeMoment(created.id, RESTORER, keyed(created.id)),
      );
      expect(existsSync(join(root, "flyer.pdf"))).toBe(false);
      const undone = restoredOf(
        await engine.tryRestoreFileToBeforeMoment(
          removed.restoredMomentId,
          RESTORER,
          keyed(removed.restoredMomentId),
        ),
      );
      expect(await readFile(join(root, "flyer.pdf"))).toEqual(bytes);
      expect((await engine.listMoments()).moments[0]).toMatchObject({
        id: undone.restoredMomentId,
        objectId: created.objectId,
      });
      expect(
        requests.filter((request) => request.method === VERSIONED_METHOD.binaryWrite).at(-1)
          ?.params,
      ).toMatchObject({ restoreBeforeMomentId: removed.restoredMomentId });
    } finally {
      await engine.stop();
    }
  });

  it("guarded Undo recreates a removed record with its original identity and History", async () => {
    const root = await createTestScratch("dohc-engine-undo-");
    await write(root, "new.md", "recipient text\n");
    const requests: Request[] = [];
    const engine = capture(root, new VersionedLoopbackEngine(), requests);
    engine.start();
    try {
      await engine.flush();
      const created = (await engine.listMoments()).moments[0]!;
      const removed = restoredOf(
        await engine.tryRestoreFileToBeforeMoment(created.id, RESTORER, keyed(created.id)),
      );
      expect(existsSync(join(root, "new.md"))).toBe(false);
      const undone = restoredOf(
        await engine.tryRestoreFileToBeforeMoment(
          removed.restoredMomentId,
          RESTORER,
          keyed(removed.restoredMomentId),
        ),
      );
      expect(await readText(root, "new.md")).toBe("recipient text\n");
      const moments = (await engine.listMoments()).moments;
      expect(moments).toHaveLength(3);
      expect(moments[0]).toMatchObject({
        id: undone.restoredMomentId,
        objectId: created.objectId,
        operation: "write",
        authors: [RESTORER],
      });
      expect(
        requests.filter((request) => request.method === VERSIONED_METHOD.textWrite).at(-1)?.params,
      ).toMatchObject({
        createOnly: true,
        restoreBeforeMomentId: removed.restoredMomentId,
        publish: true,
      });
    } finally {
      await engine.stop();
    }
  });

  it.each(["created", "edited"] as const)(
    "keeps current disk content that differs from the planned %s head",
    async (kind) => {
      const root = await createTestScratch("dohc-engine-restore-");
      await write(root, "new.md", "recipient text\n");
      const requests: Request[] = [];
      const loopback = new VersionedLoopbackEngine();
      const engine = capture(root, loopback, requests);
      engine.start();
      try {
        await engine.flush();
        if (kind === "edited") {
          await write(root, "new.md", "recipient revision\n");
          engine.observeFileEvents([{ path: "new.md", operation: "update" }]);
          await engine.flush();
        }
        const head = (await engine.listMoments()).moments[0]!;
        const send = loopback.sendRequest.bind(loopback);
        vi.spyOn(loopback, "sendRequest").mockImplementation(async (request) => {
          if (request.method === VERSIONED_METHOD.momentsGet)
            await write(root, "new.md", "Owner text KEEP\n");
          return send(request);
        });
        const before = requests.length;
        await expect(
          engine.tryRestoreFileToBeforeMoment(head.id, RESTORER, keyed(head.id)),
        ).resolves.toEqual({ kind: "local-changes" });
        expect(await readText(root, "new.md")).toBe("Owner text KEEP\n");
        expect(
          requests
            .slice(before)
            .some(
              (request) =>
                request.method === VERSIONED_METHOD.textDelete ||
                request.method === VERSIONED_METHOD.textWrite,
            ),
        ).toBe(false);
      } finally {
        await engine.stop();
      }
    },
  );

  it.each(["ordinary", "guarded"] as const)(
    "refuses %s deletion when current bytes change after the History check",
    async (kind) => {
      const root = await createTestScratch("dohc-engine-restore-");
      await write(root, "new.md", "recipient text\n");
      const loopback = new VersionedLoopbackEngine();
      const sessions = mockDaemonSessions({
        rootPath: root,
        workspaceId: "engine-restore-test",
        loopback,
        beforeRequest: async (request) => {
          if (request.method === VERSIONED_METHOD.textDelete)
            await write(root, "new.md", "Owner text KEEP\n");
        },
      });
      const engine = createWorkspaceEngineCapture({
        workspaceId: "engine-restore-test",
        rootPath: root,
        attachmentId: Symbol("test"),
        rustEngineSessions: sessions,
      });
      engine.start();
      try {
        await engine.flush();
        const created = (await engine.listMoments()).moments[0]!;
        if (kind === "guarded") {
          await expect(
            engine.tryRestoreFileToBeforeMoment(created.id, RESTORER, keyed(created.id)),
          ).resolves.toEqual({ kind: "local-changes" });
        } else {
          await expect(engine.restoreFileToBeforeMoment(created.id, RESTORER)).rejects.toThrow(
            RESTORE_REFUSAL_WORDS["local-changes"],
          );
        }
        expect(await readText(root, "new.md")).toBe("Owner text KEEP\n");
        expect(
          (await engine.listMoments()).moments.some((moment) => moment.operation === "delete"),
        ).toBe(false);
      } finally {
        await engine.stop();
      }
    },
  );

  it("restores a file to before a moment: forward moment, disk write, no re-capture", async () => {
    const root = await createTestScratch("dohc-engine-restore-");
    await write(root, "doc.md", "original\n");
    const loopback = new VersionedLoopbackEngine();
    const engine = capture(root, loopback);
    engine.start();
    await engine.flush();
    await write(root, "doc.md", "edited\n");
    engine.observeFileEvents([{ path: "doc.md", operation: "update" }]);
    await engine.flush();

    const page = await engine.listMoments();
    const editMoment = page.moments[0];
    const result = await engine.restoreFileToBeforeMoment(editMoment.id, RESTORER);
    expect(result.restored).toBe("text");
    expect(result.path).toBe("doc.md");
    expect(await readText(root, "doc.md")).toBe("original\n");

    const after = await engine.listMoments();
    expect(after.moments.length).toBe(page.moments.length + 1);
    expect(after.moments[0].id).toBe(result.restoredMomentId);
    expect(after.moments[0].metadata.summary).toBe("Restored doc.md");
    expect(after.moments[0].metadata.origin).toBe("restore");
    expect(after.moments[0].authors).toEqual([RESTORER]);
    expect(after.moments[1].authors).toBeUndefined();

    // The watcher's observation of our own materialized write consumes the
    // registered expected event instead of re-capturing a duplicate moment.
    engine.observeFileEvents([{ path: "doc.md", operation: "update" }]);
    await engine.flush();
    expect((await engine.listMoments()).moments.length).toBe(after.moments.length);
    await engine.stop();
  });

  it("restoring to before a create removes the file; undo brings it back", async () => {
    const root = await createTestScratch("dohc-engine-restore-");
    const loopback = new VersionedLoopbackEngine();
    const engine = capture(root, loopback);
    engine.start();
    await engine.flush();
    await write(root, "new.md", "created\n");
    engine.observeFileEvents([{ path: "new.md", operation: "update" }]);
    await engine.flush();
    const createMomentId = (await engine.listMoments()).moments[0].id;

    const restore = await engine.restoreFileToBeforeMoment(createMomentId, RESTORER);
    expect(restore.restored).toBe("deleted");
    expect(existsSync(join(root, "new.md"))).toBe(false);
    const authorsOf = async (momentId: string) =>
      (await engine.listMoments()).moments.find((moment) => moment.id === momentId)?.authors;
    expect(await authorsOf(restore.restoredMomentId)).toEqual([RESTORER]);

    const undo = await engine.restoreFileToBeforeMoment(restore.restoredMomentId, RESTORER);
    expect(undo.restored).toBe("text");
    expect(await readText(root, "new.md")).toBe("created\n");
    expect(await authorsOf(undo.restoredMomentId)).toEqual([RESTORER]);
    await engine.stop();
  });

  it("rejects restoring a moment that belongs to another version", async () => {
    const root = await createTestScratch("dohc-engine-restore-");
    await write(root, "plan.md", "main body\n");
    const loopback = new VersionedLoopbackEngine();
    const engine = capture(root, loopback);
    engine.start();
    await engine.flush();
    const mainMomentId = (await engine.listMoments()).moments[0].id;
    await engine.createVersion("Draft");

    await expect(engine.restoreFileToBeforeMoment(mainMomentId, RESTORER)).rejects.toThrow(
      /different version/i,
    );
    await engine.stop();
  });
});

describe("keyed restore outcomes", () => {
  const WORKSPACE = "engine-restore-test";
  const refusal = (message: string) =>
    new DaemonRefusalError(
      { code: message === "file-locked" ? "OVERLOADED" : "INVALID_PARAMS", message, retry: "no" },
      null,
    );
  const isRestore = (request: Request, method: string) =>
    request.method === method && (request.params as { origin?: string }).origin === "restore";

  // a.md was "original", then "edited"; `edit` is its newest moment.
  async function edited(drafts?: (path: string, objectId: string) => Promise<boolean>) {
    const root = await createTestScratch("dohc-engine-restore-outcome-");
    await write(root, "a.md", "original\n");
    const loopback = new VersionedLoopbackEngine();
    const engine = capture(root, loopback, undefined, drafts);
    engine.start();
    await engine.flush();
    await write(root, "a.md", "edited\n");
    engine.observeFileEvents([{ path: "a.md", operation: "update" }]);
    await engine.flush();
    const edit = (await engine.listMoments()).moments[0]!;
    return { root, loopback, engine, edit };
  }

  it.each([
    {
      name: "restored",
      arrange: async () => {},
      outcome: { kind: "restored", restored: "text" },
      disk: "original\n",
    },
    {
      name: "changed",
      arrange: async ({ root, engine }: Awaited<ReturnType<typeof edited>>) => {
        await write(root, "a.md", "later\n");
        engine.observeFileEvents([{ path: "a.md", operation: "update" }]);
        await engine.flush();
      },
      outcome: { kind: "changed" },
      disk: "later\n",
    },
    {
      // This device kept a live draft of the file that was never saved.
      name: "local-changes",
      drafts: async () => true,
      arrange: async () => {},
      outcome: { kind: "local-changes" },
      disk: "edited\n",
    },
    {
      // Another file took the path in another case since the checked head, as a sync from another computer can.
      name: "path-collision",
      arrange: async ({ loopback }: Awaited<ReturnType<typeof edited>>) => {
        loopback.seedTextFile({ workspace: WORKSPACE, path: "A.md", text: "other\n" });
      },
      outcome: { kind: "path-collision" },
      disk: "edited\n",
    },
    {
      name: "synced deletion",
      arrange: async ({ loopback }: Awaited<ReturnType<typeof edited>>) => {
        const send = loopback.sendRequest.bind(loopback);
        vi.spyOn(loopback, "sendRequest").mockImplementation(async (request) => {
          if (isRestore(request, VERSIONED_METHOD.textWrite))
            throw refusal("synced-deletion-revival-refused");
          return send(request);
        });
      },
      outcome: {
        kind: "refused",
        error: expect.objectContaining({ name: "SyncedDeletionRevivalError", path: "a.md" }),
      },
      disk: "edited\n",
    },
  ])("answers $name", async ({ drafts, arrange, outcome, disk }) => {
    const file = await edited(drafts);
    try {
      await arrange(file);
      await expect(
        file.engine.tryRestoreFileToBeforeMoment(file.edit.id, RESTORER, keyed(file.edit.id)),
      ).resolves.toEqual(outcome.kind === "restored" ? expect.objectContaining(outcome) : outcome);
      expect(await readText(file.root, "a.md")).toBe(disk);
    } finally {
      vi.restoreAllMocks();
      await file.engine.stop();
    }
  });

  it("answers drafts-unreadable when saved drafts cannot be checked", async () => {
    const file = await edited(async () => {
      throw new Error("drafts unreadable");
    });
    try {
      await expect(
        file.engine.tryRestoreFileToBeforeMoment(file.edit.id, RESTORER, keyed(file.edit.id)),
      ).resolves.toEqual({ kind: "drafts-unreadable" });
    } finally {
      await file.engine.stop();
    }
  });

  it("answers folder-in-use when a created file has company in its folder", async () => {
    const root = await createTestScratch("dohc-engine-restore-outcome-");
    await write(root, "trip/new.md", "created\n");
    const engine = capture(root, new VersionedLoopbackEngine());
    engine.start();
    try {
      await engine.flush();
      const created = (await engine.listMoments()).moments[0]!;
      await write(root, "trip/other.txt", "someone else's\n");
      await expect(
        engine.tryRestoreFileToBeforeMoment(
          created.id,
          RESTORER,
          keyed(created.id, { aloneInFolder: true }),
        ),
      ).resolves.toEqual({ kind: "folder-in-use" });
      expect(await readText(root, "trip/new.md")).toBe("created\n");
    } finally {
      await engine.stop();
    }
  });

  it.each([
    ["file-locked", "file-locked"],
    ["symlink-target", "symlink-target"],
    ["recovery-unavailable", "recovery-unavailable"],
    ["materialize-io", "not-written"],
  ] as const)("answers %s from the engine as %s", async (code, kind) => {
    const root = await createTestScratch("dohc-engine-restore-outcome-");
    await write(root, "new.md", "created\n");
    const loopback = new VersionedLoopbackEngine();
    const engine = capture(root, loopback);
    engine.start();
    try {
      await engine.flush();
      const created = (await engine.listMoments()).moments[0]!;
      const send = loopback.sendRequest.bind(loopback);
      vi.spyOn(loopback, "sendRequest").mockImplementation(async (request) => {
        if (isRestore(request, VERSIONED_METHOD.textDelete)) throw refusal(code);
        return send(request);
      });
      await expect(
        engine.tryRestoreFileToBeforeMoment(created.id, RESTORER, keyed(created.id)),
      ).resolves.toEqual({ kind });
      expect(await readText(root, "new.md")).toBe("created\n");
    } finally {
      vi.restoreAllMocks();
      await engine.stop();
    }
  });

  it("History names another file at the path, not an agent run", async () => {
    const file = await edited();
    try {
      file.loopback.seedTextFile({ workspace: WORKSPACE, path: "A.md", text: "other\n" });
      const refused = file.engine.restoreFileToBeforeMoment(file.edit.id, RESTORER);
      await expect(refused).rejects.toThrow(RESTORE_REFUSAL_WORDS["path-collision"]);
      await expect(refused).rejects.not.toThrow(/agent run/);
      expect(await readText(file.root, "a.md")).toBe("edited\n");
    } finally {
      await file.engine.stop();
    }
  });
});

describe("stable object ids for the linked-chat rail", () => {
  it("preserves the object id across an engine-coordinated rename", async () => {
    const root = await createTestScratch("dohc-engine-restore-");
    await write(root, "before.md", "body\n");
    const loopback = new VersionedLoopbackEngine();
    const engine = capture(root, loopback);
    engine.start();
    await engine.flush();
    const objectId = await engine.fileObjectIdForPath("before.md");
    expect(objectId).not.toBeNull();

    const finish = await engine.beginFileRename("before.md", "after.md");
    await rename(join(root, "before.md"), join(root, "after.md"));
    await finish(true);

    expect(await engine.fileObjectIdForPath("after.md")).toBe(objectId);
    expect(await engine.fileObjectIdForPath("before.md")).toBeNull();

    // The watcher's observation of the move consumes the registered expected
    // events instead of retiring the object and creating a fresh one.
    const before = (await engine.listMoments()).moments.length;
    engine.observeFileEvents([
      { path: "before.md", operation: "delete" },
      { path: "after.md", operation: "update" },
    ]);
    await engine.flush();
    expect((await engine.listMoments()).moments.length).toBe(before);
    expect(await engine.fileObjectIdForPath("after.md")).toBe(objectId);
    await engine.stop();
  });
});
