import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  DaemonRefusalError,
  type EngineYdocProviderSessionOptions,
} from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { mockLiveSessions } from "../testing/liveEngineSessions";
import {
  createWorkspaceEngineCapture,
  isYDocPathNotInVersionError,
  YDocUncapturedArtifactError,
} from "./workspaceEngineCapture";
import { engineSaveState } from "./engineYDocSaveState";
import {
  flushTypingCheckpoints,
  readTypingCheckpoints,
  typingRecoveryStateVectorSha256,
} from "./outageTypingRecovery";
import { workspaceDraftStore } from "./liveDraftRecovery";
import { createTestScratch } from "./testTemp";

// Counts checkpoint snapshots: only a snapshot hashes its base's state vector.
vi.mock("./outageTypingRecovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./outageTypingRecovery")>();
  return {
    ...actual,
    typingRecoveryStateVectorSha256: vi.fn(actual.typingRecoveryStateVectorSha256),
  };
});

it.each(["clean", "unchecked"])(
  "publishes only checked save states on open and lineage replacement (%s)",
  async (mode) => {
    const rootPath = await createTestScratch("dohc-save-state-");
    const workspaceId = "save-state-test";
    const text = "checked text\n";
    const sha256 = createHash("sha256").update(text).digest("hex");
    await writeFile(join(rootPath, "note.md"), mode === "outside" ? "outside edit" : text);
    const loopback = new VersionedLoopbackEngine();
    if (mode !== "unchecked")
      loopback.seedTextFile({ workspace: workspaceId, versionId: "main", path: "note.md", text });
    let replace!: () => void;
    const settle = vi.fn();
    const capture = createWorkspaceEngineCapture({
      rootPath,
      workspaceId,
      attachmentId: Symbol("save-state"),
      rustEngineSessions: mockLiveSessions(loopback),
      openRustYDocProviderSession: async (options: EngineYdocProviderSessionOptions) => {
        const doc = new Y.Doc();
        replace = () => options.onLineageReplaced?.(new Y.Doc(), []);
        return {
          doc,
          initialUpdate: Y.encodeStateAsUpdate(doc),
          path: options.path,
          contentKind: "plaintext",
          head: "present",
          lineage: "existing",
          unsettled: false,
          applyLocalUpdate: async () => undefined,
          evict: async () => undefined,
          close: async () => undefined,
          settleNow: async () => {
            settle();
            options.onSettleStart?.(1);
            const result = {
              sha256,
              content: text,
              materialized: true,
              momentId: "settle",
              path: options.path,
              projection: {
                contentKind: "plaintext" as const,
                sourceStateVectorSha256: "a".repeat(64),
                destructive: false,
              },
            };
            await options.onSettled?.(result, 1);
            return result;
          },
        };
      },
    });
    const states: string[] = [];
    const session = await capture.openYDocSession({
      path: "note.md",
      onRemoteUpdate: () => undefined,
      onSaveState: (state) => states.push(engineSaveState(state).state.kind),
      onLineageReplaced: () => states.push("replacement"),
    });
    try {
      expect(states).toEqual(
        mode === "clean" ? ["saved-here"] : mode === "outside" ? ["error"] : [],
      );
      expect(settle).not.toHaveBeenCalled();
      await writeFile(join(rootPath, "note.md"), text);
      replace();
      await vi.waitFor(() => expect(states.at(-1)).toBe("saved-here"));
      expect(states).toContain("replacement");
      expect(settle).toHaveBeenCalledTimes(1);
    } finally {
      await session.close({ settle: false });
      await capture.stop();
    }
  },
);

it.each(["empty", "missing", "update"])(
  "checks a fresh absent-head document before reporting Saved (%s)",
  async (mode) => {
    const rootPath = await createTestScratch("dohc-new-file-save-state-");
    const workspaceId = "new-file-save-state-test";
    if (mode !== "missing")
      await writeFile(join(rootPath, "new.md"), mode === "nonempty" ? "not captured yet" : "");
    const settle = vi.fn();
    const capture = createWorkspaceEngineCapture({
      rootPath,
      workspaceId,
      attachmentId: Symbol("new-file-save-state"),
      rustEngineSessions: mockLiveSessions(new VersionedLoopbackEngine()),
      openRustYDocProviderSession: async (options) => {
        const doc = new Y.Doc();
        if (mode === "update") {
          doc.getText("content").insert(0, "peer update");
          options.onRemoteUpdate(Y.encodeStateAsUpdate(doc));
        }
        return {
          doc,
          initialUpdate: Y.encodeStateAsUpdate(doc),
          path: options.path,
          contentKind: "plaintext",
          head: "absent",
          lineage: "absent",
          unsettled: mode === "update",
          applyLocalUpdate: async () => undefined,
          evict: async () => undefined,
          close: async () => undefined,
          settleNow: async () => {
            settle();
            return {
              sha256: createHash("sha256").update("").digest("hex"),
              content: "",
              materialized: true,
              momentId: "settle",
              path: options.path,
              projection: {
                contentKind: "plaintext" as const,
                sourceStateVectorSha256: "a".repeat(64),
                destructive: false,
              },
            };
          },
        };
      },
    });
    const states: string[] = [];
    try {
      const opening = capture.openYDocSession({
        path: "new.md",
        onRemoteUpdate: () => undefined,
        onSaveState: (state) => states.push(state),
      });
      if (mode === "nonempty") {
        await expect(opening).rejects.toBeInstanceOf(YDocUncapturedArtifactError);
      } else if (mode === "missing") {
        await expect(opening).rejects.toSatisfy(isYDocPathNotInVersionError);
      } else {
        const session = await opening;
        expect(states).toEqual(mode === "empty" ? ["saved"] : []);
        await session.close({ settle: false });
      }
      expect(states).toEqual(mode === "empty" ? ["saved"] : []);
      expect(settle).not.toHaveBeenCalled();
    } finally {
      await capture.stop();
    }
  },
);

// "busy" refuses every edit. "held" leaves each edit unanswered, as an engine
// does while an earlier save of the note holds it. "held apart" does the same
// from a document of its own, as a session reconnected after the engine
// restarted does: the note's copy gets an edit only once it is recorded.
async function openBusyNote(engine: "busy" | "held" | "held apart" = "busy") {
  const rootPath = await createTestScratch("dohc-busy-typing-");
  const workspaceId = "busy-typing-test";
  const directory = join(rootPath, "recovery");
  await writeFile(join(rootPath, "note.md"), "");
  const loopback = new VersionedLoopbackEngine();
  loopback.seedTextFile({ workspace: workspaceId, versionId: "main", path: "note.md", text: "" });
  const busy = () =>
    new DaemonRefusalError(
      { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" },
      new Error("daemon response"),
    );
  // The provider keeps each edit the busy store refused and resends it itself.
  const refused: string[] = [];
  let recorded!: (id: string) => void;
  const held = new Map<string, () => void>();
  // The checkpoint calls main gives the capture.
  const checkpoints = workspaceDraftStore(directory, workspaceId, () => {});
  const retire = vi.fn(checkpoints.retireTypingCheckpoint);
  const capture = createWorkspaceEngineCapture({
    rootPath,
    workspaceId,
    attachmentId: Symbol("busy-typing"),
    rustEngineSessions: mockLiveSessions(loopback),
    onError: () => undefined,
    writeTypingCheckpoint: checkpoints.writeTypingCheckpoint,
    retireTypingCheckpoint: retire,
    openRustYDocProviderSession: async (options: EngineYdocProviderSessionOptions) => {
      const doc = new Y.Doc();
      recorded = (id) => {
        const edit = [...(options.pendingEdits ?? [])].find((e) => e.idempotencyKey === id);
        if (edit) options.pendingEdits!.settle(edit, { kind: "acknowledged", lane: "journal" });
        held.get(id)?.();
      };
      return {
        doc,
        initialUpdate: Y.encodeStateAsUpdate(doc),
        path: options.path,
        objectId: "object",
        versionId: "main",
        contentKind: "plaintext",
        head: "present",
        lineage: "existing",
        unsettled: false,
        applyLocalUpdate: async (_update, applyOptions) => {
          const id = applyOptions!.idempotencyKey!;
          refused.push(id);
          if (engine === "busy") throw busy();
          // The engine's session applies an edit to its document before recording it.
          if (engine === "held") Y.applyUpdate(doc, _update);
          return await new Promise<undefined>((resolve) => held.set(id, () => resolve(undefined)));
        },
        evict: async () => undefined,
        close: async () => undefined,
        settleNow: async () => {
          throw busy();
        },
      };
    },
  });
  const session = await capture.openYDocSession({
    path: "note.md",
    onRemoteUpdate: () => undefined,
  });
  const renderer = new Y.Doc();
  Y.applyUpdate(renderer, session.initialUpdate);
  const type = (text: string) => {
    const before = Y.encodeStateVector(renderer);
    const body = renderer.getText("plainText");
    body.insert(body.length, text);
    session.applyLocalUpdate(Y.encodeStateAsUpdate(renderer, before));
  };
  const saved = async () =>
    (await readTypingCheckpoints(directory, workspaceId)).map((row) => row.checkpoint);
  const close = async () => {
    for (const answer of held.values()) answer();
    await session.close({ settle: false });
    await capture.stop();
    renderer.destroy();
  };
  return {
    rootPath,
    workspaceId,
    capture,
    refused,
    recorded: (id: string) => recorded(id),
    retire,
    type,
    saved,
    close,
  };
}

it("keeps typing a busy store refused in a typing checkpoint, retired once the engine records all of it", async () => {
  const { workspaceId, refused, recorded, retire, type, saved, close } = await openBusyNote();
  try {
    type("BUSY");
    await vi.waitFor(async () => expect((await saved())[0]?.text).toBe("BUSY"));
    // The checkpoint has started, so its timer alone writes later typing.
    type(" MORE");
    await vi.waitFor(() => expect(refused).toHaveLength(2));
    await vi.waitFor(async () => expect((await saved())[0]?.text).toBe("BUSY MORE"));
    const [checkpoint] = await saved();
    expect(checkpoint!.updates.map((update) => update.requestId)).toEqual(refused);
    // After a crash, recovery replays these edits over the admitted base the
    // engine checks, or keeps the text when the file changed since.
    expect(checkpoint!.text).toBe("BUSY MORE");
    const recovered = new Y.Doc();
    Y.applyUpdate(recovered, Buffer.from(checkpoint!.admittedBaseBase64, "base64"));
    expect(typingRecoveryStateVectorSha256(Y.encodeStateVector(recovered))).toBe(
      checkpoint!.expectedStateVectorSha256,
    );
    for (const update of checkpoint!.updates)
      Y.applyUpdate(recovered, Buffer.from(update.updateBase64, "base64"));
    expect(recovered.getText("plainText").toString()).toBe("BUSY MORE");
    recovered.destroy();

    // The engine records the first edit. The second still needs the checkpoint.
    recorded(refused[0]!);
    await flushTypingCheckpoints(workspaceId);
    expect(retire).not.toHaveBeenCalled();
    expect((await saved()).map((row) => row.updates.map((update) => update.requestId))).toEqual([
      [refused[1]],
    ]);
    recorded(refused[1]!);
    await vi.waitFor(async () => expect(await saved()).toEqual([]));
    expect(retire).toHaveBeenCalledOnce();
  } finally {
    await close();
  }
});

it.each(["held", "held apart"] as const)(
  "keeps typing the engine has not recorded in a typing checkpoint when quit begins (%s)",
  async (engine) => {
    const { workspaceId, capture, refused, recorded, retire, type, saved, close } =
      await openBusyNote(engine);
    try {
      type("QUIT");
      await vi.waitFor(() => expect(refused).toHaveLength(1));
      await flushTypingCheckpoints(workspaceId);
      expect(await saved()).toEqual([]);

      capture.beginShutdown();
      await flushTypingCheckpoints(workspaceId);
      const [checkpoint] = await saved();
      expect(checkpoint?.text).toBe("QUIT");
      expect(checkpoint!.updates.map((update) => update.requestId)).toEqual(refused);

      // The engine records the edit before the process exits: nothing is left to import.
      recorded(refused[0]!);
      await vi.waitFor(async () => expect(await saved()).toEqual([]));
      expect(retire).toHaveBeenCalledOnce();
    } finally {
      await close();
    }
  },
);

// Quit cancels capture waits at once, but a save accepted before quit keeps the
// capture busy until it lands, and a large Page's save can outlast the quit
// budget. The typing checkpoint must not wait for that save.
it.each(["held", "held apart"] as const)(
  "keeps typing in a typing checkpoint when quit begins during a save accepted before it (%s)",
  async (engine) => {
    const { rootPath, workspaceId, capture, refused, type, saved, close } =
      await openBusyNote(engine);
    const admitted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      const accepted = capture
        .writeAuthoredFile(
          join(rootPath, "large.md"),
          "large\n",
          { kind: "human", humanId: "local-person" },
          {
            beforeWrite: async () => {
              admitted.resolve();
              await release.promise;
            },
          },
        )
        .catch(() => undefined);
      await admitted.promise;
      type("QUIT");
      await vi.waitFor(() => expect(refused).toHaveLength(1));

      capture.beginShutdown();
      await flushTypingCheckpoints(workspaceId);
      expect((await saved()).map((checkpoint) => checkpoint.text)).toEqual(["QUIT"]);
      release.resolve();
      await accepted;
    } finally {
      release.resolve();
      await close();
    }
  },
);
