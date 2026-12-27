// @vitest-environment jsdom
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import { FileInspector } from "./FileInspector";
import { NO_REFRESH_CAUSES } from "./refreshCauses";
import { heldOpenBridge } from "./FileInspector.bridge-fixture";
import { resetOrphanedDrafts } from "./orphanedDrafts";
import {
  ONE_FRAME_MS,
  advanceAutosaveDebounce,
  useAutoAdvancingFakeTimers,
  stubEditorGlobals,
} from "./FileInspector.editor-fixture";
import { settleAfterUnmount, resetOrphanedDraftsAndSettle } from "./FileInspector.draft-fixture";
import { hasPendingEditorDrafts, settlePendingEditorDrafts } from "./pendingEditorDrafts";

setupFileInspectorTests();

describe("markdown document opening state", () => {
  const DOC_MARKDOWN = "# Plan\n\nBase paragraph.\n";

  async function renderLegacyMarkdown(held: ReturnType<typeof heldOpenBridge>) {
    vi.stubGlobal("dohcDesktop", held.bridge);
    const view = render(
      <FileInspector
        workspaceId="ws-1"
        path="a.md"
        refreshCauses={{ ...NO_REFRESH_CAUSES, version: 1 }}
      />,
    );
    await waitFor(() => expect(held.bridge.openEngineYDocSession).toHaveBeenCalledTimes(1));
    held.answerNotEngineBacked();
    await waitFor(() => expect(screen.queryByTestId("markdown-open-state")).toBeNull());
    return view;
  }

  beforeEach(() => {
    stubEditorGlobals();
    // The set-aside drafts live in a module store on purpose (they must
    // outlive the keyed view), so tests must not inherit each other's.
    resetOrphanedDrafts();
  });

  afterEach(async () => {
    // Real timers before cleanup: settleAfterUnmount below awaits real
    // promise settlement, which a still-fake, still-frozen clock would hang.
    vi.useRealTimers();
    cleanup();
    await settleAfterUnmount();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    await resetOrphanedDraftsAndSettle();
  });

  async function attemptToType(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByTestId("markdown-edit-toggle"));
    const textarea = screen.queryByTestId("markdown-editor");
    if (textarea) await user.type(textarea, "Draft!");
    const title = screen.queryByTestId("page-title");
    if (title) await user.type(title, "Retitled");
    // Past the 800ms autosave debounce, so a scheduled write has fired.
    await advanceAutosaveDebounce();
  }

  it("refuses every disk write while the open is held, then takes the keystroke into the bound session", async () => {
    useAutoAdvancingFakeTimers();
    const user = userEvent.setup();
    const { bridge: bridgeMock, bind } = heldOpenBridge(DOC_MARKDOWN);
    vi.stubGlobal("dohcDesktop", bridgeMock);
    render(<FileInspector workspaceId="ws-1" path="a.md" />);
    await screen.findByTestId("view-markdown");

    await attemptToType(user);
    expect(bridgeMock.writeWorkspaceText.mock.calls).toEqual([]);

    expect(screen.getByTestId("markdown-open-state").textContent).toBe("Opening…");
    await waitFor(() =>
      expect(screen.getByTestId("view-markdown").textContent).toContain("Base paragraph."),
    );
    expect(screen.getByTestId("markdown-edit-toggle").getAttribute("aria-disabled")).toBe("true");
    expect((screen.getByTestId("page-title") as HTMLTextAreaElement).readOnly).toBe(true);

    // The opening indicator renders before the bridge creates the pending request.
    await waitFor(() => expect(bridgeMock.openEngineYDocSession).toHaveBeenCalledTimes(1));
    bind();
    await screen.findByTestId("markdown-source-toggle");
    await user.type(screen.getByTestId("page-title"), "Retitled");
    await waitFor(() => expect(bridgeMock.applyEngineYDocUpdate).toHaveBeenCalled());
    expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
  });

  it("sets aside the live WYSIWYG draft when an older in-flight save conflicts", async () => {
    // ONE_FRAME_MS below stays far under the debounce, so firing it cannot
    // itself issue a save.
    useAutoAdvancingFakeTimers();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const held = heldOpenBridge(DOC_MARKDOWN);
    const initialHash = "4".repeat(64);
    const externalHash = "5".repeat(64);
    const externalBody = "# External\n\nChanged elsewhere.\n";
    held.bridge.readWorkspaceText
      .mockResolvedValueOnce({
        text: DOC_MARKDOWN,
        truncated: false,
        contentHash: initialHash,
      })
      .mockResolvedValue({
        text: externalBody,
        truncated: false,
        contentHash: externalHash,
      });
    const conflict = deferred<{ status: "conflict"; currentContentHash: string }>();
    held.bridge.writeWorkspaceText.mockImplementationOnce(() => conflict.promise);
    await renderLegacyMarkdown(held);
    const editor = await screen.findByTestId("markdown-editor");
    expect(editor.classList.contains("dohc-code-editor")).toBe(false);

    await user.type(editor, "L1");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ONE_FRAME_MS);
    });
    await waitFor(() =>
      expect(screen.getByTestId("markdown-save-state").dataset.state).toBe("saving"),
    );
    await waitFor(() => expect(hasPendingEditorDrafts()).toBe(true));
    const firstFlush = settlePendingEditorDrafts();
    await waitFor(() => expect(held.bridge.writeWorkspaceText).toHaveBeenCalledTimes(1));
    const firstIssuedBody = held.bridge.writeWorkspaceText.mock.calls[0]?.[0].text;
    expect(firstIssuedBody).toContain("L1");

    await user.type(editor, "L2");
    expect(editor.textContent).toBe("L1PlanBase paragraph.L2");
    const newestLocalBody = firstIssuedBody.replace("Base paragraph.", "Base paragraph.L2");
    await act(async () => {
      conflict.resolve({ status: "conflict", currentContentHash: externalHash });
      await conflict.promise;
      await firstFlush.catch(() => undefined);
    });

    await screen.findByText("Changed elsewhere.");
    await screen.findByTestId("orphaned-draft-notice");
    fireEvent.click(screen.getByTestId("orphaned-draft-copy"));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(newestLocalBody));
    expect((await screen.findByTestId("markdown-editor")).textContent).not.toContain("L2");
    expect(held.bridge.writeWorkspaceText).toHaveBeenCalledTimes(1);
  });
});
