import { describe, expect, it } from "vitest";
import { doneNotice, undoRefusedNotice, type RecordedTreeChange } from "./explorerOperationNotices";

const id = "dohc-operation:11111111-1111-4111-8111-111111111111";
const moved = (
  fromPath: string,
  toPath: string,
  undoable = true,
  noUndo?: string,
): RecordedTreeChange => ({
  change: { id: fromPath, kind: "file", fromPath, toPath },
  operationId: id,
  undoable,
  ...(noUndo ? { noUndo } : {}),
});
const deleted = (path: string): RecordedTreeChange => ({
  change: { id: path, kind: "delete-file", path },
  operationId: id,
  undoable: true,
});
const trashed = (
  path: string,
  system: boolean,
  kind: "delete-file" | "delete-folder" = "delete-file",
  noUndo?: string,
): RecordedTreeChange => ({
  change: { id: path, kind, path },
  operationId: id,
  undoable: noUndo === undefined,
  trashed: system,
  ...(noUndo ? { noUndo } : {}),
});

describe("what a finished tree change says", () => {
  it("names one item, and counts several as items", () => {
    expect(doneNotice([deleted("notes/budget.md")])).toEqual({
      message: "Deleted budget",
      undoable: true,
    });
    expect(doneNotice([deleted("a.md"), deleted("b")]).message).toBe("Deleted 2 items");
    expect(doneNotice([deleted("data/funnel.csv")]).message).toBe("Deleted funnel.csv");
    expect(doneNotice([trashed("Drafts.md", true, "delete-folder")]).message).toBe(
      "Deleted Drafts.md. It is in the system trash.",
    );
    expect(doneNotice([moved("notes/a.md", "notes/b.md")]).message).toBe("Renamed a to b");
    expect(doneNotice([moved("a.md", "archive/a.md")]).message).toBe("Moved a to archive");
    expect(doneNotice([moved("notes/a.md", "a.md")]).message).toBe("Moved a to Files");
    expect(doneNotice([moved("a.md", "archive/a.md"), moved("b.md", "archive/b.md")]).message).toBe(
      "Moved 2 items to archive",
    );
  });

  it("offers Undo only when main can reverse every change, and adds main's reason", () => {
    const reason = "Undo for a folder move isn't available yet. Move it back yourself.";
    expect(doneNotice([moved("a.md", "x/a.md"), moved("b", "x/b", false, reason)])).toEqual({
      message: `Moved 2 items to x. ${reason}`,
      undoable: false,
    });
    expect(doneNotice([moved("a.md", "x/a.md", false)])).toEqual({
      message: "Moved a to x",
      undoable: false,
    });
  });

  it("says a delete went to the system trash, beside Undo", () => {
    expect(doneNotice([trashed("notes/report.md", true)])).toEqual({
      message: "Deleted report. It is in the system trash.",
      undoable: true,
    });
    expect(
      doneNotice([
        trashed("a.md", true),
        trashed("b", true, "delete-folder"),
        trashed("c.md", true),
      ]).message,
    ).toBe("Deleted 3 items. They are in the system trash.");
  });

  it("says what failed and the one thing to do, when main named the refusal", () => {
    const occupied = (path: string) => ({ code: "old-path-occupied", path }) as const;
    expect(
      undoRefusedNotice(
        moved("docs/budget.md", "docs/costs.md").change,
        occupied("docs/budget.md"),
      ),
    ).toBe("dohc could not undo the rename. Move the new budget first.");
    expect(
      undoRefusedNotice(
        moved("Trips/notes.md", "archive/notes.md").change,
        occupied("Trips/notes.md"),
      ),
    ).toBe("dohc could not move notes back. Move the notes in Trips first.");
    expect(
      undoRefusedNotice(moved("notes.md", "archive/notes.md").change, occupied("notes.md")),
    ).toBe("dohc could not move notes back. Move the notes in Files first.");
    expect(undoRefusedNotice(deleted("docs/packing.md").change, occupied("docs/packing.md"))).toBe(
      "dohc could not restore packing. Move the new packing first.",
    );
  });

  it("says only what cannot happen when main did not name the refusal", () => {
    const unexplained = { code: "unexplained" } as const;
    expect(undoRefusedNotice(moved("docs/budget.md", "docs/costs.md").change, unexplained)).toBe(
      "dohc could not undo the rename.",
    );
    expect(undoRefusedNotice(moved("Trips/notes.md", "archive/notes.md").change, unexplained)).toBe(
      "dohc could not move notes back.",
    );
    expect(undoRefusedNotice(deleted("docs/packing.md").change, unexplained)).toBe(
      "dohc could not restore packing.",
    );
  });
});
