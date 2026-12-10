// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DocumentControls,
  OPENING_TITLE,
  OrphanedDraftNotices,
  REPLACED_HISTORY_DRAFT_NOTICE,
} from "./fileInspectorUi";
import { captureOrphanedDraft, resetOrphanedDrafts } from "./orphanedDrafts";
import { draftFilesForTests } from "./orphanedDraftFiles.testHarness";

afterEach(cleanup);

describe("DocumentControls", () => {
  it.each([
    "dohc could not open this file.",
    "This note has parts dohc cannot save without rewriting.",
    OPENING_TITLE,
  ])("keeps a disabled toggle reachable and describes why: %s", async (reason) => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <DocumentControls
        toggle={{ label: "Edit", disabled: true, title: reason, onClick }}
        menu={null}
      />,
    );
    const toggle = screen.getByRole("button", { name: "Edit", description: reason });
    expect(toggle.getAttribute("title")).toBe(reason);
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    await user.tab();
    expect(document.activeElement).toBe(toggle);
    await user.keyboard("{Enter} ");
    await user.click(toggle);
    expect(onClick).not.toHaveBeenCalled();
  });
});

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

  it("says a replaced history's edits are set aside only once storage keeps them", async () => {
    const kept = captureOrphanedDraft("ws-1", "kept.md", "earlier edits");
    render(<OrphanedDraftNotices workspaceId="ws-1" path="kept.md" replacedDraftIds={[kept]} />);
    expect((await screen.findByTestId("orphaned-draft-notice")).textContent).toContain(
      REPLACED_HISTORY_DRAFT_NOTICE,
    );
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
