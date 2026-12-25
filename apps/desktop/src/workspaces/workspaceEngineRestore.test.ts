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

  it("refuses guarded deletion when current bytes change after the History check", async () => {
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
      await expect(
        engine.tryRestoreFileToBeforeMoment(created.id, RESTORER, keyed(created.id)),
      ).resolves.toEqual({ kind: "local-changes" });
      expect(await readText(root, "new.md")).toBe("Owner text KEEP\n");
      expect(
        (await engine.listMoments()).moments.some((moment) => moment.operation === "delete"),
      ).toBe(false);
    } finally {
      await engine.stop();
    }
  });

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

  it("says why it left a file History cannot keep before a restore", async () => {
    const root = await createTestScratch("dohc-engine-restore-");
    await write(root, "doc.md", "original\n");
    const loopback = new VersionedLoopbackEngine();
    const engine = capture(root, loopback);
    engine.start();
    try {
      await engine.flush();
      await write(root, "doc.md", "edited\n");
      engine.observeFileEvents([{ path: "doc.md", operation: "update" }]);
      await engine.flush();
      const edit = (await engine.listMoments()).moments[0];

      await rm(join(root, "doc.md"));
      await mkdir(join(root, "doc.md"));
      engine.observeFileEvents([{ path: "doc.md", operation: "update" }]);
      await engine.flush();
      await expect(engine.restoreFileToBeforeMoment(edit.id, RESTORER)).rejects.toMatchObject({
        message:
          "On disk it is not a file History can take in, so History cannot keep a copy and dohc did not replace it. Rename or move it, then try again.",
      });
      await rm(join(root, "doc.md"), { recursive: true });

      const big = "x".repeat(12 * 1024 * 1024);
      await write(root, "doc.md", big);
      engine.observeFileEvents([{ path: "doc.md", operation: "update" }]);
      await engine.flush();
      await expect(engine.restoreFileToBeforeMoment(edit.id, RESTORER)).rejects.toMatchObject({
        message:
          "On disk it is 12.0 MB, over the 10 MB History can take in, so History cannot keep a copy and dohc did not replace it. Rename or move it, then try again.",
      });
      expect((await readText(root, "doc.md")).length).toBe(big.length);

      // The way forward the words give.
      await rename(join(root, "doc.md"), join(root, "doc-big.md"));
      engine.observeFileEvents([
        { path: "doc.md", operation: "delete" },
        { path: "doc-big.md", operation: "update" },
      ]);
      await engine.flush();
      expect((await engine.restoreFileToBeforeMoment(edit.id, RESTORER)).restored).toBe("text");
      expect(await readText(root, "doc.md")).toBe("original\n");
      expect((await readText(root, "doc-big.md")).length).toBe(big.length);
    } finally {
      await engine.stop();
    }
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
  const refusal = (message: string) =>
    new DaemonRefusalError({ code: "INVALID_PARAMS", message, retry: "no" }, null);
  const isRestore = (request: Request, method: string) =>
    request.method === method && (request.params as { origin?: string }).origin === "restore";

  // a.md was "original", then "edited"; `edit` is its newest moment.
  async function edited() {
    const root = await createTestScratch("dohc-engine-restore-outcome-");
    await write(root, "a.md", "original\n");
    const loopback = new VersionedLoopbackEngine();
    const engine = capture(root, loopback);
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
  ])("answers $name", async ({ arrange, outcome, disk }) => {
    const file = await edited();
    try {
      await arrange(file);
      await expect(
        file.engine.tryRestoreFileToBeforeMoment(file.edit.id, RESTORER, keyed(file.edit.id)),
      ).resolves.toEqual(outcome);
      expect(await readText(file.root, "a.md")).toBe(disk);
    } finally {
      vi.restoreAllMocks();
      await file.engine.stop();
    }
  });
});
