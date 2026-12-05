// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  BLOCK_ELEMENT,
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  BODY_SEQUENCE_SCHEMA_VERSION,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { DismissDraftControls, RecoveryList } from "./RecoveryList";
import { ShellErrorReporter } from "./shell/useShellError";
import { durableMarkdownFromSnapshot } from "./collab/recoverySnapshot";
import type { OrphanedDraftRow } from "./orphanedDrafts";

// These tests drive the lazy projection import itself — held, and failed — so
// the mock sits between the decoder and the real module.
//
// This file must therefore never import `@dohc/ydoc-projection` at the top
// level: the first successful load is cached for the whole file, and a later
// gate has nothing left to hold. The fixture below is built with plain yjs
// for the same reason.
let projectionShouldFail = false;

it("reports failed dismissal through the shell with retry", async () => {
  const error = new Error("disk full"),
    report = vi.fn(),
    dismiss = vi.fn(async () => {
      throw error;
    });
  render(
    <ShellErrorReporter.Provider value={report}>
      <DismissDraftControls onDismiss={dismiss} />
    </ShellErrorReporter.Provider>,
  );
  fireEvent.click(screen.getByTestId("recovery-dismiss"));
  fireEvent.click(screen.getByTestId("recovery-dismiss-confirm"));
  await waitFor(() =>
    expect(report).toHaveBeenCalledWith({
      message: "dohc could not dismiss this draft. Your saved copy is still here.",
      cause: error,
      retry: expect.any(Function),
    }),
  );
});
let projectionCalls = 0;
let failProjectionCall: number | null = null;
let projectionGate: { promise: Promise<void>; release: () => void } | null = null;
vi.mock("@dohc/ydoc-projection", async (importOriginal) => {
  if (projectionGate) await projectionGate.promise;
  if (projectionShouldFail) throw new Error("projection import failed");
  const original = await importOriginal<typeof import("@dohc/ydoc-projection")>();
  return {
    ...original,
    yDocToArtifactMarkdown: (doc: Y.Doc) => {
      projectionCalls += 1;
      if (projectionCalls === failProjectionCall) {
        throw new Error("projection failed");
      }
      return original.yDocToArtifactMarkdown(doc);
    },
  };
});

function armProjectionGate(): () => void {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  projectionGate = { promise, release };
  return () => {
    projectionGate = null;
    release();
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  projectionShouldFail = false;
  projectionGate = null;
  projectionCalls = 0;
  failProjectionCall = null;
});

function rowFor(text: string): OrphanedDraftRow {
  return {
    workspaceId: "ws-1",
    workspaceLabel: "Personal notes",
    path: "notes/rich.md",
    draft: { id: 1, text, capturedAtMs: 1 },
    persisted: true,
  };
}

// A heading, a linked list item and a table: the crude walk flattens all
// three, so the projected text ("# My Heading") and the fallback
// ("My Heading") are told apart by one character.
function encodedDraftText(): string {
  const doc = new Y.Doc();
  doc.getMap("meta").set("schemaVersion", BODY_SEQUENCE_SCHEMA_VERSION);
  const containers = doc.getMap(BODY_CONTAINERS_FIELD);
  containers.set("list", "bulletList");
  containers.set("item", "listItem");
  containers.set("table", "table");
  containers.set("row", "tableRow");
  containers.set("cell", "tableCell");
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  const line = (attributes: Record<string, unknown>, text: string, marks = {}) => {
    const boundary = new Y.XmlElement(BLOCK_ELEMENT);
    for (const [key, value] of Object.entries(attributes))
      boundary.setAttribute(key, value as string);
    sequence.insertEmbed(sequence.length, boundary, {});
    sequence.insert(sequence.length, text, marks);
  };
  line({ type: "heading", level: 1, path: [] }, "My Heading");
  line({ type: "paragraph", path: ["list", "item"] }, "linked", {
    link: { href: "https://example.test" },
  });
  line({ type: "paragraph", path: ["table", "row", "cell"] }, "Cell");
  // The producer's own output, so this pins the real contract and not a
  // hand-written imitation of it.
  return durableMarkdownFromSnapshot(doc, Y.encodeStateAsUpdate(doc));
}

// Must run before any test that lets a real projection load complete: a
// resolved import is cached for the lifetime of this file, and neither the
// failure nor the gate below can act on it afterwards.
it("reports a failed projection instead of copying the readable half", async () => {
  const text = encodedDraftText();
  projectionShouldFail = true;
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, "writeText");
  render(<RecoveryList rows={[rowFor(text)]} />);

  // The bytes are intact, so the readable half is not the answer here: taking
  // it would let the user dismiss the row believing they have their document.
  await user.click(screen.getByTestId("recovery-list-copy"));
  await waitFor(() =>
    expect(
      screen.getByTestId("recovery-list-copy").textContent,
      "fold the projection failure back into the crude fallback — the button reports Copied and the lossy text reaches the clipboard.",
    ).toBe("Could not copy"),
  );
  expect(writeText).not.toHaveBeenCalled();

  projectionShouldFail = false;
  const release = armProjectionGate();
  await user.click(screen.getByTestId("recovery-list-copy"));
  expect(writeText).not.toHaveBeenCalled();

  release();
  // The label settles only after the lazy import, projection and clipboard
  // write have all finished. Reading first can observe the still-empty stub
  // while that chain is delayed by the full suite.
  await waitFor(() => expect(screen.getByTestId("recovery-list-copy").textContent).toBe("Copied"));
  const copied = await navigator.clipboard.readText();
  expect(copied).toContain("# My Heading");
  expect(copied).toContain("[linked](https://example.test)");
  expect(copied).toMatch(/\| Cell\s*\|/u);
});

it("copies the projected document, not the encoded recovery snapshot", async () => {
  const text = encodedDraftText();
  expect(text).toContain("dohc-ydoc-recovery-v1");
  const user = userEvent.setup();
  render(<RecoveryList rows={[rowFor(text)]} />);

  await user.click(screen.getByTestId("recovery-list-copy"));
  await waitFor(async () => {
    const copied = await navigator.clipboard.readText();
    expect(
      copied,
      "copy `row.draft.text` straight through — the user gets the opaque blob, and the list, the table and the link stay locked in it.",
    ).not.toContain("dohc-ydoc-recovery-v1");
    expect(copied).toContain("# My Heading");
    expect(copied).toContain("[linked](https://example.test)");
    expect(copied).toMatch(/\| Cell\s*\|/u);
  });
});

it("copies the readable half when the recovery snapshot cannot be decoded", async () => {
  // Valid base64, not a Y.Doc update: the decode has to degrade to the text
  // beside it instead of throwing or handing over the encoding.
  const text = "Crude fallback text\n\n<!-- dohc-ydoc-recovery-v1:AAECAwQ= -->";
  const user = userEvent.setup();
  render(<RecoveryList rows={[rowFor(text)]} />);

  await user.click(screen.getByRole("button", { name: "Copy edits" }));
  await waitFor(async () =>
    expect(await navigator.clipboard.readText()).toBe("Crude fallback text"),
  );
  await waitFor(() => expect(screen.getByTestId("recovery-list-copy").textContent).toBe("Copied"));
});

it("reports a projection that fails over intact snapshot bytes", async () => {
  const text = encodedDraftText();
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, "writeText");
  // The import resolves; the projection itself throws. Same rule as the
  // failed import: the document is whole, so the copy must fail loudly.
  failProjectionCall = projectionCalls + 1;
  render(<RecoveryList rows={[rowFor(text)]} />);

  await user.click(screen.getByTestId("recovery-list-copy"));
  await waitFor(() =>
    expect(screen.getByTestId("recovery-list-copy").textContent).toBe("Could not copy"),
  );
  expect(writeText).not.toHaveBeenCalled();
});
