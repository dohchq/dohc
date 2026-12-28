// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import {
  BLOCK_ELEMENT,
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  BODY_SEQUENCE_SCHEMA_VERSION,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { noteOpenVersion } from "./documentVersionKey";
import { RecoveryList } from "./RecoveryList";
import { durableMarkdownFromSnapshot } from "./collab/recoverySnapshot";
import type { OrphanedDraftRow } from "./orphanedDrafts";

afterEach(cleanup);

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

it("copies the projected document, not the encoded recovery snapshot", async () => {
  const text = encodedDraftText();
  expect(text).toContain("dohc-ydoc-recovery-v1");
  const user = userEvent.setup();
  render(<RecoveryList rows={[rowFor(text)]} />);

  await user.click(screen.getByRole("button", { name: "Copy edits" }));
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

it("names text made in a version that isn't open", () => {
  noteOpenVersion("ws-1", "main");
  const row = rowFor("Draft words");
  const rows = [
    { ...row, draft: { ...row.draft, versionId: "draft" } },
    { ...row, path: "notes/main.md", draft: { ...row.draft, id: 2, versionId: "main" } },
  ];
  render(<RecoveryList rows={rows} />);
  expect(screen.getAllByTestId("recovery-list-version")).toHaveLength(1);
});
