// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { UseEngineDoc } from "../collab/useEngineDoc";
import type { RecordSourceCheck } from "./recordSourceCheck";
import {
  collectionWriteFailures,
  CollectionFieldWriteHost,
  enqueueCollectionFieldWrite,
  hasPendingCollectionFieldWrites,
  resetCollectionFieldWritesForTests,
  retryCollectionFieldWrite,
  setCollectionFieldWriteAccess,
} from "./recordFieldWrites";

const docMock = vi.hoisted(() => ({
  current: null as UseEngineDoc | ((input: unknown) => UseEngineDoc) | null,
}));
vi.mock("../collab/useEngineDoc", () => ({
  useEngineDoc: (input: unknown): unknown => {
    const current = docMock.current;
    if (current === null) throw new Error("docMock.current unset");
    return typeof current === "function" ? current(input) : current;
  },
}));
// The record's file check runs in a worker; these tests set its answer.
const sourceMock = vi.hoisted(() => ({ current: null as RecordSourceCheck | null }));
vi.mock("./recordSourceCheck", () => ({
  useRecordSourceCheck: (): RecordSourceCheck =>
    sourceMock.current ?? { state: "clear", contentHash: "c".repeat(64) },
}));

function engineDocState(
  partial: Partial<
    Pick<
      UseEngineDoc,
      | "available"
      | "opening"
      | "doc"
      | "headSha256"
      | "saveState"
      | "saveError"
      | "sharedWaiting"
      | "readOnlyWhileEditing"
      | "deletedWhileEditing"
    >
  >,
): UseEngineDoc {
  return {
    available: false,
    opening: false,
    engineMayEdit: true,
    readOnlyReason: null,
    doc: null,
    saveState: { kind: "saved-here" },
    saveError: null,
    readOnlyWhileEditing: false,
    deletedWhileEditing: false,
    ...partial,
  } as UseEngineDoc;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  docMock.current = null;
  sourceMock.current = null;
  resetCollectionFieldWritesForTests();
});

const CHANGE = {
  recordId: "rec-1",
  recordPath: "tasks/Plan.md",
  field: "status",
  value: "done",
};

function enqueue(change: Parameters<typeof enqueueCollectionFieldWrite>[2] = CHANGE) {
  let accepted = false;
  act(() => {
    accepted = enqueueCollectionFieldWrite("ws-1", "tasks", change);
  });
  return accepted;
}

function settleHead(host: ReturnType<typeof render>, doc: Y.Doc) {
  docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saving" } });
  host.rerender(<CollectionFieldWriteHost />);
  docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saved-here" } });
  host.rerender(<CollectionFieldWriteHost />);
}

describe("retained failures", () => {
  it("does not replay a failed full-array edit over a newer saved selection", async () => {
    docMock.current = engineDocState({ available: false });
    const host = render(<CollectionFieldWriteHost />);
    const earlier = { ...CHANGE, field: "tags", value: ["alpha"] };
    enqueue(earlier);
    const failure = collectionWriteFailures()[0]!;
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    docMock.current = engineDocState({ available: true, doc });
    enqueue({ ...earlier, value: ["alpha", "beta"] });
    settleHead(host, doc);
    act(() => retryCollectionFieldWrite(failure.id));
    expect(doc.getMap("frontmatter").get("tags")).toEqual(["alpha", "beta"]);
    expect(collectionWriteFailures()[0]?.change.value).toEqual(["alpha"]);
    expect(screen.getByTestId("collection-write-retry")).toHaveProperty("disabled", true);
    expect(screen.getByLabelText("Unsaved Collection value")).toHaveProperty(
      "value",
      '[\n  "alpha"\n]',
    );
    expect(
      screen.getByText("Discard removes the input kept here. You cannot undo this."),
    ).toBeTruthy();
  });

  it("retries an undo of a field the record never had by taking the field out again", async () => {
    docMock.current = engineDocState({ available: false });
    render(<CollectionFieldWriteHost />);
    const undo = { ...CHANGE, value: null, previousValues: ["done"] };
    act(() => {
      enqueueCollectionFieldWrite(
        "ws-1",
        "tasks",
        undo,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        "remove-field",
      );
    });
    await waitFor(() => expect(collectionWriteFailures()).toHaveLength(1));
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    doc.getMap("frontmatter").set("status", "done");
    docMock.current = engineDocState({ available: true, doc });
    act(() => retryCollectionFieldWrite(collectionWriteFailures()[0]!.id));
    await waitFor(() => expect(doc.getMap("frontmatter").has("status")).toBe(false));
  });

  it("ends an undo that finds the field changed since, so nothing waits for it", async () => {
    render(<CollectionFieldWriteHost />);
    const ended = vi.fn();
    const undo = { ...CHANGE, value: ["a"], previousValues: [["a", "b"]] };
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    doc.getMap("frontmatter").set("status", ["c"]);
    docMock.current = engineDocState({ available: true, doc });
    const refused = vi.fn();
    const undoIt = () =>
      enqueueCollectionFieldWrite(
        "ws-1",
        "tasks",
        undo,
        undefined,
        undefined,
        undefined,
        undefined,
        ended,
        false,
        "put-back",
        refused,
      );
    act(undoIt);
    await waitFor(() => expect(ended).toHaveBeenCalledOnce());
    expect(collectionWriteFailures()).toEqual([]);
    expect(refused).toHaveBeenCalledOnce();
    // The field was edited again before it ended, so that edit answers for the field.
    act(() => {
      undoIt();
      enqueue();
    });
    await waitFor(() => expect(ended).toHaveBeenCalledTimes(2));
    expect(refused).toHaveBeenCalledOnce();
  });

  it("keeps the original value when the session cannot open, and shows it with no page mounted", async () => {
    docMock.current = engineDocState({ available: false });
    render(<CollectionFieldWriteHost />);
    enqueue();

    await waitFor(() => expect(collectionWriteFailures()).toHaveLength(1));
    expect(collectionWriteFailures()[0]?.change).toEqual(CHANGE);
    expect(hasPendingCollectionFieldWrites()).toBe(false);

    screen.getByTestId("collection-write-failures");
    // The host's region comes first; the copy control has its own.
    expect(screen.getAllByRole("status")[0]!.textContent).toContain(
      "1 unsaved Collection change needs attention.",
    );
    screen.getByTestId("collection-write-retry");
    expect(screen.getByTestId("collection-write-discard").textContent).toBe(
      "Discard unsaved change",
    );
  });

  it("tells the page once when a newer edit of the same field is refused with the older one", () => {
    docMock.current = engineDocState({ opening: true });
    render(<CollectionFieldWriteHost />);
    const refused = vi.fn();
    const no = undefined;
    act(() => {
      for (const value of ["one", "two"])
        enqueueCollectionFieldWrite(
          "ws-1",
          "tasks",
          { ...CHANGE, value },
          no,
          no,
          no,
          no,
          no,
          false,
          no,
          () => refused(value),
        );
      setCollectionFieldWriteAccess("ws-1", "You can no longer edit here.");
    });
    expect(refused).toHaveBeenCalledExactlyOnceWith("two");
  });

  it("tells the page that made an edit when the answer is no, and not when none came", async () => {
    render(<CollectionFieldWriteHost />);
    const refused = vi.fn();
    const attempt = async (doc: Partial<UseEngineDoc>) => {
      docMock.current = engineDocState(doc);
      const before = collectionWriteFailures().length;
      const no = undefined;
      act(() => {
        enqueueCollectionFieldWrite(
          "ws-1",
          "tasks",
          CHANGE,
          no,
          no,
          no,
          no,
          no,
          false,
          no,
          refused,
        );
      });
      await waitFor(() => expect(collectionWriteFailures()).toHaveLength(before + 1));
    };
    await attempt({ available: false });
    expect(refused).not.toHaveBeenCalled();
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "another record");
    await attempt({ available: true, doc });
    expect(refused).toHaveBeenCalledOnce();
    const held = new Y.Doc();
    held.getMap("frontmatter").set("id", CHANGE.recordId);
    const lost = {
      available: true,
      doc: held,
      saveState: { kind: "error", reason: "Lost.", issueId: null },
    } as const;
    await attempt({ ...lost, saveUnanswered: true });
    expect(refused).toHaveBeenCalledOnce();
    await attempt({ ...lost, readOnlyWhileEditing: true, readOnlyCause: "reconnecting" });
    expect(refused).toHaveBeenCalledOnce();
    await attempt({ ...lost, saveUnanswered: false });
    expect(refused).toHaveBeenCalledTimes(2);
    await attempt({ ...lost, readOnlyWhileEditing: true, readOnlyCause: "access-ended" });
    expect(refused).toHaveBeenCalledTimes(3);
  });
});
