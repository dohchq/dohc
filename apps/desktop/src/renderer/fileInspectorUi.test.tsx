// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OrphanedDraftNotices, REPLACED_HISTORY_DRAFT_NOTICE } from "./fileInspectorUi";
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
