import { engineSaveState } from "../../workspaces/engineYDocSaveState";
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { EngineYDocSaveStateEvent } from "../../ipc/bridgeContract";
import { resetOrphanedDrafts } from "../orphanedDrafts";
import { documentKey } from "../documentVersionKey";
import { sharedBodySequenceHistory } from "../editor/sharedCollaborationHistory";
import {
  closeHiddenEngineDocs,
  disposeEngineDocLeasesForTests,
  keepEngineDocHistories,
  stopKeepingEngineDocs,
  withClosedEngineDocSession,
} from "./engineDocLease";
import { useEngineDoc } from "./useEngineDoc";

type SaveStateListener = (event: EngineYDocSaveStateEvent) => void;

function sharedBridge() {
  const saveStateListeners = new Set<SaveStateListener>();
  const remoteUpdateListeners = new Set<
    (event: { sessionId: string; update: Uint8Array; lineageGeneration: number }) => void
  >();
  const openedSessionIds: string[] = [];
  let closeGate: Promise<void> | null = null;
  let openGate: Promise<void> | null = null;
  let openError: Error | null = null;
  let remoteUnsubscribeError: Error | null = null;
  const source = new Y.Doc();
  source.getMap("meta").set("contentKind", "plain-text");
  source.getText("plainText").insert(0, "seed");

  const api = {
    openEngineYDocSession: vi.fn(async (payload: { sessionId: string }) => {
      openedSessionIds.push(payload.sessionId);
      await openGate;
      if (openError) {
        const error = openError;
        openError = null;
        throw error;
      }
      return {
        available: true,
        initialUpdate: Y.encodeStateAsUpdate(source),
        lineageGeneration: 1,
      };
    }),
    applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true as const })),
    onEngineYDocRemoteUpdate: (
      listener: (event: {
        sessionId: string;
        update: Uint8Array;
        lineageGeneration: number;
      }) => void,
    ) => {
      remoteUpdateListeners.add(listener);
      return () => {
        remoteUpdateListeners.delete(listener);
        if (remoteUnsubscribeError) {
          const error = remoteUnsubscribeError;
          remoteUnsubscribeError = null;
          throw error;
        }
      };
    },
    onEngineYDocSaveState: (listener: SaveStateListener) => {
      saveStateListeners.add(listener);
      return () => saveStateListeners.delete(listener);
    },
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: () => () => undefined,
    acknowledgeEngineYDocLineageReplacement: vi.fn(async () => ({
      accepted: true as const,
      updates: [],
    })),
    closeEngineYDocSession: vi.fn(async () => {
      await closeGate;
    }),
  };

  function emit(state: import("../../ipc/channels").EngineYDocSaveStateName, seq: number): void {
    const sessionId = openedSessionIds.at(-1);
    if (!sessionId) throw new Error("session not open yet");
    act(() => {
      for (const listener of [...saveStateListeners]) {
        listener({
          sessionId,
          workspaceId: "ws-1",
          path: "notes/a.md",
          ...engineSaveState(state),
          seq,
        });
      }
    });
  }

  return {
    api,
    emit,
    openedSessionIds,
    failNextOpen(error = new Error("engine unavailable")) {
      openError = error;
    },
    holdNextOpen() {
      let release!: () => void;
      openGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        openGate = null;
        release();
      };
    },
    failNextRemoteUnsubscribe(error = new Error("unsubscribe failed")) {
      remoteUnsubscribeError = error;
    },
    holdClose() {
      let release!: () => void;
      closeGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        closeGate = null;
        release();
      };
    },
  };
}

const renderedDocs = new Map<string, Y.Doc | null>();

function pageHistory(doc: Y.Doc): Y.UndoManager {
  return sharedBodySequenceHistory(doc, (page) => new Y.UndoManager(page.getText("plainText")));
}

function Consumer(props: { id: string; reopenKey: number; retryKey: number; path?: string }) {
  const engine = useEngineDoc({
    workspaceId: "ws-1",
    path: props.path ?? "notes/a.md",
    enabled: true,
    reopenKey: props.reopenKey,
    retryKey: props.retryKey,
  });
  renderedDocs.set(props.id, engine.doc);
  return (
    <div>
      <span data-testid={"available-" + props.id}>{String(engine.available)}</span>
      <span data-testid={"opening-" + props.id}>{String(engine.opening)}</span>
      <span data-testid={"state-" + props.id}>{engine.goneCause ?? engine.saveState.kind}</span>
      <span data-testid={"deleted-" + props.id}>{String(engine.deletedWhileEditing)}</span>
      <button
        data-testid={"type-" + props.id}
        type="button"
        onClick={() => {
          const text = engine.doc?.getText("plainText");
          text?.insert(text.length, "!");
        }}
      >
        type
      </button>
      <button
        data-testid={"edit-" + props.id}
        type="button"
        onClick={() => {
          if (!engine.doc) return;
          pageHistory(engine.doc);
          engine.doc.getText("plainText").insert(0, "typed ");
        }}
      >
        edit
      </button>
    </div>
  );
}

function Pair(props: {
  showFirst?: boolean;
  reopenKey?: number;
  retryKey?: number;
  firstRetryKey?: number;
  secondRetryKey?: number;
}) {
  const reopenKey = props.reopenKey ?? 0;
  const retryKey = props.retryKey ?? 0;
  return (
    <>
      {props.showFirst === false ? null : (
        <Consumer id="first" reopenKey={reopenKey} retryKey={props.firstRetryKey ?? retryKey} />
      )}
      <Consumer id="second" reopenKey={reopenKey} retryKey={props.secondRetryKey ?? retryKey} />
    </>
  );
}

function SplitAfterRetry(props: {
  showSecond: boolean;
  firstRetryKey?: number;
  secondRetryKey?: number;
  secondReopenKey?: number;
}) {
  return (
    <>
      <Consumer id="first" reopenKey={0} retryKey={props.firstRetryKey ?? 1} />
      {props.showSecond ? (
        <Consumer
          id="second"
          reopenKey={props.secondReopenKey ?? 0}
          retryKey={props.secondRetryKey ?? 0}
        />
      ) : null}
    </>
  );
}

let harness: ReturnType<typeof sharedBridge>;

beforeEach(() => {
  renderedDocs.clear();
  resetOrphanedDrafts();
  harness = sharedBridge();
  vi.stubGlobal("dohcDesktop", harness.api);
});

afterEach(async () => {
  cleanup();
  await disposeEngineDocLeasesForTests();
  vi.unstubAllGlobals();
  resetOrphanedDrafts();
});

async function waitForPair(): Promise<void> {
  await waitFor(() => {
    expect(screen.getByTestId("available-first").textContent).toBe("true");
    expect(screen.getByTestId("available-second").textContent).toBe("true");
  });
}

it("shares one document lease until the final consumer unmounts", async () => {
  const view = render(<Pair />);
  await waitForPair();

  const sharedDoc = renderedDocs.get("first");
  expect(sharedDoc).toBeInstanceOf(Y.Doc);
  expect(renderedDocs.get("second")).toBe(sharedDoc);
  expect(harness.api.openEngineYDocSession).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByTestId("type-first"));
  await waitFor(() => {
    expect(screen.getByTestId("state-first").textContent).toBe("saving");
    expect(screen.getByTestId("state-second").textContent).toBe("saving");
  });
  await waitFor(() => expect(harness.api.applyEngineYDocUpdate).toHaveBeenCalledTimes(1));

  harness.emit("saved", 1);
  expect(screen.getByTestId("state-first").textContent).toBe("saved-here");
  expect(screen.getByTestId("state-second").textContent).toBe("saved-here");

  harness.emit("deleted", 1);
  expect(screen.getByTestId("deleted-first").textContent).toBe("true");
  expect(screen.getByTestId("deleted-second").textContent).toBe("true");
  expect(screen.getByTestId("state-first").textContent).toBe("deleted");
  expect(screen.getByTestId("state-second").textContent).toBe("deleted");

  view.rerender(<Pair showFirst={false} />);
  expect(harness.api.closeEngineYDocSession).not.toHaveBeenCalled();
  expect(screen.getByTestId("available-second").textContent).toBe("true");
  expect(renderedDocs.get("second")).toBe(sharedDoc);

  view.unmount();
  await waitFor(() => expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(1));
});

it("does not reuse a retained lease from another active version", async () => {
  const view = render(<SplitAfterRetry showSecond={false} />);
  await waitFor(() => expect(screen.getByTestId("available-first").textContent).toBe("true"));
  const firstVersionDoc = renderedDocs.get("first");

  view.rerender(<SplitAfterRetry showSecond secondReopenKey={1} />);
  await waitForPair();

  expect(harness.api.openEngineYDocSession).toHaveBeenCalledTimes(2);
  expect(renderedDocs.get("second")).not.toBe(firstVersionDoc);

  view.unmount();
  await waitFor(() => expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(2));
});

const page = (path: string) => documentKey("ws-1", path);

async function openPage(id: string, path: string) {
  const view = render(<Consumer id={id} reopenKey={0} retryKey={0} path={path} />);
  await waitFor(() => expect(screen.getByTestId("available-" + id).textContent).toBe("true"));
  return view;
}

async function editAndLeave(id: string, path: string) {
  const view = await openPage(id, path);
  fireEvent.click(screen.getByTestId("edit-" + id));
  const doc = renderedDocs.get(id)!;
  view.unmount();
  await Promise.resolve();
  return doc;
}

it("keeps an edited page's history when its tab is hidden and shows it again", async () => {
  keepEngineDocHistories(new Set([page("notes/a.md")]), new Set());
  const doc = await editAndLeave("first", "notes/a.md");
  expect(harness.api.closeEngineYDocSession).not.toHaveBeenCalled();

  const view = await openPage("again", "notes/a.md");
  expect(renderedDocs.get("again")).toBe(doc);
  expect(harness.api.openEngineYDocSession).toHaveBeenCalledTimes(1);
  pageHistory(doc).undo();
  expect(doc.getText("plainText").toString()).toBe("seed");

  view.unmount();
  keepEngineDocHistories(new Set(), new Set());
  await waitFor(() => expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(1));
});

it("closes a hidden page with nothing to undo, or whose tab is not open", async () => {
  keepEngineDocHistories(new Set([page("notes/a.md")]), new Set());
  const view = await openPage("unedited", "notes/a.md");
  view.unmount();
  await waitFor(() => expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(1));

  await editAndLeave("other", "notes/b.md");
  await waitFor(() => expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(2));
});

it("keeps only the three pages left most recently, and drops one when its tab closes", async () => {
  const paths = ["notes/1.md", "notes/2.md", "notes/3.md", "notes/4.md"];
  keepEngineDocHistories(new Set(paths.map(page)), new Set());
  for (const [index, path] of paths.entries()) await editAndLeave("p" + index, path);

  await waitFor(() => expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(1));
  expect(harness.api.closeEngineYDocSession).toHaveBeenLastCalledWith({
    sessionId: harness.openedSessionIds[0],
  });

  keepEngineDocHistories(new Set(paths.slice(2).map(page)), new Set());
  await waitFor(() => expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(2));
  expect(harness.api.closeEngineYDocSession).toHaveBeenLastCalledWith({
    sessionId: harness.openedSessionIds[1],
  });
});

it("closes a hidden page for good before a restore changes it", async () => {
  keepEngineDocHistories(new Set([page("notes/a.md")]), new Set());
  await editAndLeave("first", "notes/a.md");

  let closedBeforeRestore = false;
  await withClosedEngineDocSession("ws-1", { path: "notes/a.md" }, async () => {
    closedBeforeRestore = harness.api.closeEngineYDocSession.mock.calls.length === 1;
  });
  expect(closedBeforeRestore).toBe(true);
  expect(harness.api.openEngineYDocSession).toHaveBeenCalledTimes(1);
});

it("closes the workspace's hidden pages before a History restore, and keeps shown ones open", async () => {
  keepEngineDocHistories(new Set([page("notes/a.md"), page("notes/b.md")]), new Set());
  await editAndLeave("hidden", "notes/a.md");
  const shown = await openPage("shown", "notes/b.md");

  const resume = await closeHiddenEngineDocs("ws-1");
  resume();
  expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(1);
  expect(harness.api.closeEngineYDocSession).toHaveBeenLastCalledWith({
    sessionId: harness.openedSessionIds[0],
  });
  expect(screen.getByTestId("available-shown").textContent).toBe("true");
  shown.unmount();
});

it("closes hidden pages as soon as the workspace turns on sync, and keeps none after", async () => {
  keepEngineDocHistories(new Set([page("notes/a.md"), page("notes/b.md")]), new Set());
  await editAndLeave("before", "notes/a.md");
  expect(harness.api.closeEngineYDocSession).not.toHaveBeenCalled();

  stopKeepingEngineDocs("ws-1");
  await waitFor(() => expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(1));
  await editAndLeave("after", "notes/b.md");
  await waitFor(() => expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(2));
});

it("keeps hidden pages again when turning on sync fails", async () => {
  keepEngineDocHistories(new Set([page("notes/a.md")]), new Set());
  const keepAgain = stopKeepingEngineDocs("ws-1");
  keepAgain();
  await editAndLeave("after", "notes/a.md");
  await Promise.resolve();
  expect(harness.api.closeEngineYDocSession).not.toHaveBeenCalled();
});

it("keeps a page whose edits were all undone, so Redo still works", async () => {
  keepEngineDocHistories(new Set([page("notes/a.md")]), new Set());
  const view = await openPage("undone", "notes/a.md");
  fireEvent.click(screen.getByTestId("edit-undone"));
  const doc = renderedDocs.get("undone")!;
  const edited = doc.getText("plainText").toString();
  pageHistory(doc).undo();
  view.unmount();
  await Promise.resolve();
  expect(harness.api.closeEngineYDocSession).not.toHaveBeenCalled();

  await openPage("redo", "notes/a.md");
  expect(renderedDocs.get("redo")).toBe(doc);
  pageHistory(doc).redo();
  expect(doc.getText("plainText").toString()).toBe(edited);
});

it("keeps no hidden page while a restore runs, and keeps them again once it ends", async () => {
  keepEngineDocHistories(new Set([page("notes/a.md")]), new Set());
  const resume = await closeHiddenEngineDocs("ws-1");
  await editAndLeave("during", "notes/a.md");
  await waitFor(() => expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(1));

  resume();
  await editAndLeave("after", "notes/a.md");
  expect(harness.api.closeEngineYDocSession).toHaveBeenCalledTimes(1);
});

it("keeps the page being shown again while it reads its file, however many pages are hidden", async () => {
  const paths = ["notes/1.md", "notes/2.md", "notes/3.md", "notes/4.md"];
  keepEngineDocHistories(new Set(paths.map(page)), new Set());
  const first = await editAndLeave("p0", paths[0]!);
  await editAndLeave("p1", paths[1]!);
  await editAndLeave("p2", paths[2]!);
  // The first page's tab shows again as the fourth page leaves.
  keepEngineDocHistories(new Set(paths.map(page)), new Set([page(paths[0]!)]));
  await editAndLeave("p3", paths[3]!);
  expect(harness.api.closeEngineYDocSession).not.toHaveBeenCalled();

  const view = await openPage("back", paths[0]!);
  expect(renderedDocs.get("back")).toBe(first);
  view.unmount();
});

it("opens a hidden page afresh when its file was deleted while it was hidden", async () => {
  keepEngineDocHistories(new Set([page("notes/a.md")]), new Set());
  const doc = await editAndLeave("first", "notes/a.md");
  harness.emit("deleted", 1);

  const view = await openPage("again", "notes/a.md");
  expect(renderedDocs.get("again")).not.toBe(doc);
  expect(harness.api.openEngineYDocSession).toHaveBeenCalledTimes(2);
  view.unmount();
});
