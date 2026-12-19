// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LossyNoteNotice,
  OrphanedDraftNotices,
  REPLACED_HISTORY_DRAFT_NOTICE,
} from "./fileInspectorUi";
import { captureOrphanedDraft, resetOrphanedDrafts } from "./orphanedDrafts";
import { draftFilesForTests } from "./orphanedDraftFiles.testHarness";

afterEach(cleanup);

describe("OrphanedDraftNotices", () => {
  // The rows need main only for the draft files.
  let disk = draftFilesForTests();
  beforeEach(() => {
    disk = draftFilesForTests();
    const calls: Record<string | symbol, unknown> = disk.calls;
    vi.stubGlobal(
      "dohcDesktop",
      new Proxy(calls, { get: (target, key) => target[key] ?? (() => undefined) }),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetOrphanedDrafts();
  });

  it("asks for a copy of a replaced history's edits that storage refused", async () => {
    disk.fail(new Error("No space left on device"));
    const refused = captureOrphanedDraft("ws-1", "refused.md", "earlier edits");
    render(
      <OrphanedDraftNotices workspaceId="ws-1" path="refused.md" replacedDraftIds={[refused]} />,
    );
    const row = await screen.findByTestId("orphaned-draft-notice");
    expect(row.textContent).not.toContain(REPLACED_HISTORY_DRAFT_NOTICE);
    expect(row.textContent).toContain("Copy your edits to keep them.");
    expect(within(row).getByRole("button", { name: "Copy edits" })).toBeTruthy();
  });
});

describe("LossyNoteNotice Edit anyway", () => {
  const text = "# Readme\n";
  const hash = createHash("sha256").update(text).digest("hex");
  // History's answer for the note, as listFileChats and its latest moment give it.
  function history(answer: "kept" | "untracked" | "not-recorded" | "error") {
    const calls = {
      readExternalOpen: vi.fn(async () => ({ readOnlyCopy: false })),
      listFileChats: vi.fn(async () => {
        if (answer === "error") throw new Error("History is unavailable");
        return { fileObjectId: answer === "untracked" ? null : "object-1", threads: [] };
      }),
      listEngineMoments: vi.fn(async () => ({ moments: [{ id: "moment-1" }] })),
      readEngineMoment: vi.fn(async () => ({
        moment: { afterText: answer === "kept" ? text : "# Older\n" },
      })),
    };
    const all: Record<string | symbol, unknown> = calls;
    vi.stubGlobal(
      "dohcDesktop",
      new Proxy(all, { get: (target, key) => target[key] ?? (() => undefined) }),
    );
    return calls;
  }
  function notice(held = false) {
    const edit = vi.fn();
    const told = vi.fn();
    render(
      <LossyNoteNotice
        workspaceId="ws-1"
        path="a.md"
        contentHash={hash}
        held={held}
        onEditAnyway={edit}
        onNotice={told}
      />,
    );
    fireEvent.click(screen.getByTestId("lossy-note-edit-anyway"));
    return { edit, told };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("starts editing without a warning when History keeps the original", async () => {
    history("kept");
    const { edit, told } = notice();
    await waitFor(() => expect(edit).toHaveBeenCalledOnce());
    expect(told).toHaveBeenCalledWith("Editing. History keeps the original.");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["untracked", "History does not track this file, so dohc cannot restore the original."],
    ["not-recorded", "dohc could not confirm that History can restore the original."],
    ["error", null],
  ] as const)("warns first when History answers %s", async (answer, line) => {
    const calls = history(answer);
    const { edit, told } = notice();
    const dialog = await screen.findByRole("dialog", { name: "Edit this note anyway?" });
    if (line) expect(dialog.textContent).toContain(line);
    else expect(dialog.textContent).not.toContain("History");
    expect(calls.listFileChats).toHaveBeenCalledOnce();
    expect(edit).not.toHaveBeenCalled();
    expect(told).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("lossy-note-edit-anyway-confirm"));
    expect(edit).toHaveBeenCalledOnce();
  });

  it("warns first about a held change even when History keeps the original", async () => {
    history("kept");
    const { edit } = notice(true);
    const dialog = screen.getByRole("dialog", { name: "Edit this note anyway?" });
    await waitFor(() => expect(dialog.textContent).toContain("History keeps the original."));
    expect(edit).not.toHaveBeenCalled();
  });
});
