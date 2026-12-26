import { engineSaveState } from "../../workspaces/engineYDocSaveState";
import { act } from "@testing-library/react";
import * as Y from "yjs";
import { declareSceneRoots, insertElementRevision } from "@dohc/excalidraw-scene";
import type {
  EngineYDocLineageReplacementEvent,
  EngineYDocSaveStateEvent,
} from "../../ipc/bridgeContract";
import type { EngineYDocSaveStateName } from "../../ipc/channels";
import { draftFilesForTests } from "../orphanedDraftFiles.testHarness";

type SaveStateListener = (event: EngineYDocSaveStateEvent) => void;
type LineageReplacementListener = (event: EngineYDocLineageReplacementEvent) => void;

export function harnessBridge(seed?: "scene" | Uint8Array) {
  const saveStateListeners = new Set<SaveStateListener>();
  const drafts = draftFilesForTests();
  const lineageReplacementListeners = new Set<LineageReplacementListener>();
  const applied: Array<{ sessionId: string; seq: number }> = [];
  const applyAttempts: Array<{ sessionId: string; seq: number }> = [];
  const closed: string[] = [];
  let rejectUpdates = false;
  let deferredApplyFailure: Promise<never> | null = null;
  const acknowledgedGenerations: number[] = [];
  let openedSessionId: string | null = null;
  let openCount = 0;
  // The lineage main stamps on each remote update: the open's, then the
  // newest replacement's.
  let currentLineageGeneration = 1;
  // Main's copy of the document: the open's, then the newest replacement's.
  let doc = new Y.Doc();
  if (seed instanceof Uint8Array) Y.applyUpdate(doc, seed);
  else if (seed === "scene") {
    declareSceneRoots(doc);
    insertElementRevision(doc, {
      id: "recovered-shape",
      type: "rectangle",
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      index: "a0",
    });
  } else {
    doc.getMap("meta").set("contentKind", "plain-text");
    // Format 2, so a Markdown editor opens on it.
    doc.getMap("meta").set("schemaVersion", 2);
    doc.getText("plainText").insert(0, "seed");
  }
  const api = {
    platform: "linux" as const,
    ...drafts.calls,
    async openEngineYDocSession(payload: { sessionId: string }) {
      openCount += 1;
      openedSessionId = payload.sessionId;
      return {
        available: true,
        initialUpdate: Y.encodeStateAsUpdate(doc),
        artifactAssets: [],
        lineageGeneration: currentLineageGeneration,
      };
    },
    async applyEngineYDocUpdate(payload: { sessionId: string; update: Uint8Array; seq: number }) {
      applyAttempts.push({ sessionId: payload.sessionId, seq: payload.seq });
      if (deferredApplyFailure) {
        const failure = deferredApplyFailure;
        deferredApplyFailure = null;
        await failure;
      }
      if (rejectUpdates) {
        throw new Error("IPC request rejected");
      }
      Y.applyUpdate(doc, payload.update);
      applied.push({ sessionId: payload.sessionId, seq: payload.seq });
      return { accepted: true as const };
    },
    onEngineYDocRemoteUpdate: () => () => undefined,
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: (listener: LineageReplacementListener) => {
      lineageReplacementListeners.add(listener);
      return () => lineageReplacementListeners.delete(listener);
    },
    async acknowledgeEngineYDocLineageReplacement(payload: { lineageGeneration: number }) {
      acknowledgedGenerations.push(payload.lineageGeneration);
      return { accepted: true as const, updates: [] };
    },
    onEngineYDocSaveState: (listener: SaveStateListener) => {
      saveStateListeners.add(listener);
      return () => saveStateListeners.delete(listener);
    },
    async closeEngineYDocSession(payload: { sessionId: string }) {
      closed.push(payload.sessionId);
      return undefined;
    },
  };

  function emitLineageReplacement(text: string): void {
    if (openedSessionId === null) throw new Error("session not open yet");
    const lineageGeneration = ++currentLineageGeneration;
    const replacement = new Y.Doc();
    replacement.getMap("meta").set("contentKind", "plain-text");
    replacement.getMap("meta").set("schemaVersion", 2);
    replacement.getText("plainText").insert(0, text);
    doc = replacement;
    const event = {
      sessionId: openedSessionId,
      update: Y.encodeStateAsUpdate(replacement),
      recoveredPaths: [],
      artifactAssets: [],
      lineageGeneration,
    };
    act(() => {
      for (const listener of [...lineageReplacementListeners]) listener(event);
    });
  }

  function emitNow(
    state: EngineYDocSaveStateName,
    seq: number,
    authorCapacity?: boolean,
    saveFailure?: EngineYDocSaveStateEvent["saveFailure"],
  ): void {
    if (openedSessionId === null) throw new Error("session not open yet");
    const event = {
      sessionId: openedSessionId,
      workspaceId: "ws-1",
      path: "notes/a.md",
      ...engineSaveState(state),
      seq,
      authorCapacity,
      ...(saveFailure ? { saveFailure } : {}),
    };
    for (const listener of [...saveStateListeners]) listener(event);
  }

  return {
    api,
    drafts,
    emit: (...args: Parameters<typeof emitNow>) => act(() => emitNow(...args)),
    emitNow,
    emitLineageReplacement,
    applied,
    applyAttempts,
    closed,
    mainText: () => doc.getText("plainText").toString(),
    acknowledgedGenerations,
    openCount: () => openCount,
    rejectUpdates() {
      rejectUpdates = true;
    },
    deferNextApplyFailure() {
      let rejectFailure!: (error: Error) => void;
      deferredApplyFailure = new Promise<never>((_resolve, reject) => {
        rejectFailure = reject;
      });
      return () => rejectFailure(new Error("renderer update delivery failed"));
    },
  };
}
