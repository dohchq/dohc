// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import type { UseEngineDoc } from "../collab/useEngineDoc";
import type { RecordSourceCheck } from "./recordSourceCheck";
import {
  collectionWriteFailures,
  CollectionFieldWriteHost,
  enqueueCollectionFieldWrite,
  hasPendingCollectionFieldWrites,
  retainedCollectionFieldWritePaths,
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

it("reports queued and failed paths only for their workspace before Stop and restore", () => {
  enqueue();
  enqueue({ ...CHANGE, recordPath: "tasks/Second.md", recordId: "rec-2" });
  expect(retainedCollectionFieldWritePaths("ws-1")).toEqual(["tasks/Plan.md", "tasks/Second.md"]);
  expect(retainedCollectionFieldWritePaths("other")).toEqual([]);
  act(() => setCollectionFieldWriteAccess("ws-1", "No connection"));
  expect(collectionWriteFailures()).toHaveLength(2);
  expect(retainedCollectionFieldWritePaths("ws-1")).toEqual(["tasks/Plan.md", "tasks/Second.md"]);
});

function settleHead(host: ReturnType<typeof render>, doc: Y.Doc) {
  docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saving" } });
  host.rerender(<CollectionFieldWriteHost />);
  docMock.current = engineDocState({ available: true, doc, saveState: { kind: "saved-here" } });
  host.rerender(<CollectionFieldWriteHost />);
}

describe("retained failures", () => {
  it.each(["ended", "changed"])(
    "retains waiting edits and refuses retries after access %s",
    (access) => {
      docMock.current = engineDocState({
        sharedWaiting: { state: "pending", message: "Waiting to send" },
      });
      const host = render(<CollectionFieldWriteHost />);
      enqueue();
      const message = `Your access to this share ${access}.`;
      act(() => setCollectionFieldWriteAccess("ws-1", message));
      expect(hasPendingCollectionFieldWrites()).toBe(false);
      const failure = collectionWriteFailures()[0]!;
      expect(failure.change).toEqual(CHANGE);
      expect(failure.message).toBe("dohc did not save this change.");
      expect(screen.getByTestId("collection-write-failure").textContent).toContain(message);
      expect(screen.getByTestId("collection-write-retry").hasAttribute("disabled")).toBe(true);
      const doc = new Y.Doc();
      try {
        doc.getMap("frontmatter").set("id", CHANGE.recordId);
        docMock.current = engineDocState({ available: true, doc });
        act(() => retryCollectionFieldWrite(failure.id));
        host.rerender(<CollectionFieldWriteHost />);
        expect(doc.getMap("frontmatter").get("status")).toBeUndefined();
        expect(enqueue()).toBe(false);
        expect(collectionWriteFailures()).toHaveLength(2);
        expect(enqueueCollectionFieldWrite("other", "tasks", CHANGE)).toBe(true);
      } finally {
        host.unmount();
        doc.destroy();
      }
    },
  );

  it.each([
    "&root {id: rec-1, status: draft, score: .nan}",
    "!!map &root {id: rec-1, status: draft, score: .nan}",
    ": note\nid: rec-1\nstatus: draft\nscore: .nan",
    "id: rec-1\nstatus: &v .nan\nscore: *v",
    "id: rec-1\nstatus: &v .nan\nscore: {nested: [*v]}",
  ])("refuses a field write before changing the document: %s", (yaml) => {
    const markdown = `---\n${yaml}\n---\n\nBody`;
    const doc = markdownToYDoc(markdown);
    const before = Y.encodeStateAsUpdate(doc);
    try {
      docMock.current = engineDocState({ available: true, doc });
      const host = render(<CollectionFieldWriteHost />);
      enqueue();
      expect(collectionWriteFailures()[0]?.message).toContain("without rewriting the others");
      expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
      expect(yDocToMarkdown(doc)).toBe(`${markdown}\n`);
      host.unmount();
    } finally {
      doc.destroy();
    }
  });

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
});
