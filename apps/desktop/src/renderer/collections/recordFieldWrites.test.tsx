// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { engineDocState } from "../engineDoc.testHarness";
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
  current: null as UseEngineDoc | null,
}));
vi.mock("../collab/useEngineDoc", () => ({
  useEngineDoc: (): UseEngineDoc => {
    const current = docMock.current;
    if (current === null) throw new Error("docMock.current unset");
    return current;
  },
}));
vi.mock("./recordSourceCheck", () => ({
  useRecordSourceCheck: (): RecordSourceCheck => ({ state: "clear", contentHash: "c".repeat(64) }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  docMock.current = null;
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

  it.each([
    { saved: ["a", "b"], current: ["c"], original: ["a"] },
    { saved: null, current: undefined, original: "done" },
    { saved: [], current: null, original: ["a"] },
    { saved: "done", current: null, original: undefined },
  ])("keeps $current when undoing $saved", async ({ saved, current, original }) => {
    render(<CollectionFieldWriteHost />);
    const ended = vi.fn();
    const undo = { ...CHANGE, value: original ?? null, previousValues: [saved] };
    const doc = new Y.Doc();
    doc.getMap("frontmatter").set("id", "rec-1");
    if (current !== undefined) doc.getMap("frontmatter").set("status", current);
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
        original === undefined ? "remove-field" : "put-back",
        refused,
      );
    act(undoIt);
    expect(doc.getMap("frontmatter").get("status")).toEqual(current);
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
