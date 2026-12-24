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
import { createWorkspaceEngineCapture } from "./workspaceEngineCapture";
import { engineSaveState } from "./engineYDocSaveState";
import { flushTypingCheckpoints, readTypingCheckpoints } from "./outageTypingRecovery";
import { workspaceDraftStore } from "./liveDraftRecovery";
import { createTestScratch } from "./testTemp";

it("publishes only checked save states on open and lineage replacement", async () => {
  const rootPath = await createTestScratch("dohc-save-state-");
  const workspaceId = "save-state-test";
  const text = "checked text\n";
  const sha256 = createHash("sha256").update(text).digest("hex");
  await writeFile(join(rootPath, "note.md"), text);
  let replace!: () => void;
  const settle = vi.fn();
  const capture = createWorkspaceEngineCapture({
    rootPath,
    workspaceId,
    attachmentId: Symbol("save-state"),
    rustEngineSessions: mockLiveSessions(new VersionedLoopbackEngine()),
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
    expect(states).toEqual([]);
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
});

// The engine leaves each edit unanswered, as it does while an earlier save of
// the note holds it. The note's copy gets an edit only once it is recorded, as
// in a session reconnected after the engine restarted.
async function openBusyNote() {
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

it("keeps typing the engine has not recorded in a typing checkpoint when quit begins", async () => {
  const { workspaceId, capture, refused, recorded, retire, type, saved, close } =
    await openBusyNote();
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
});
