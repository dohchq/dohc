// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { describe, expect, it, vi } from "vitest";
import type { RefreshSharedViewResult } from "../ipc/bridgeContract";
import { historyPageFields } from "../testing/historyPageFixture";
import {
  WORKSPACE,
  makeBridge,
  makeShareBridge,
  renderShell,
  storedStateWithTabs,
} from "./DesktopWorkspaceShell.testHarness";

// What an open view reads again, and why: History growth, a share pull, a
// version switch. These drive the whole shell, so a cause handed to the wrong
// view shows up as a read that should or should not happen.

const boundNote = () => ({
  available: true,
  initialUpdate: Y.encodeStateAsUpdate(markdownToYDoc("# Doc\n")),
  lineageGeneration: 1,
});

function withLiveSessions(
  bridge: ReturnType<typeof makeBridge>,
  openEngineYDocSession: () => Promise<unknown>,
) {
  const closeEngineYDocSession = vi.fn(async () => undefined);
  Object.assign(bridge, {
    openEngineYDocSession: vi.fn(openEngineYDocSession),
    closeEngineYDocSession,
    applyEngineYDocUpdate: vi.fn(async () => ({ accepted: true as const })),
    onEngineYDocRemoteUpdate: vi.fn(() => () => undefined),
    onEngineYDocSaveState: vi.fn(() => () => undefined),
    onEngineYDocOwnerHandoff: () => () => undefined,
    prepareEngineYDocOwnerHandoff: async () => undefined,
    onEngineYDocLineageReplacement: vi.fn(() => () => undefined),
  });
  return bridge as typeof bridge & {
    openEngineYDocSession: ReturnType<typeof vi.fn>;
    closeEngineYDocSession: typeof closeEngineYDocSession;
  };
}

const reads = (bridge: ReturnType<typeof makeBridge>, path: string) =>
  bridge.readWorkspaceText.mock.calls.filter(([payload]) => payload.relativePath === path).length;

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("what an open view reads again", () => {
  it("reads a live Page once per History entry for Links, and its file not at all", async () => {
    // History starts empty (-1), so its first read moves nothing.
    let newest = -1;
    const bridge = withLiveSessions(
      makeBridge(Promise.resolve(storedStateWithTabs(["b.md"], "b.md"))),
      async () => boundNote(),
    );
    bridge.listEngineMoments = vi.fn(async () => ({
      moments: [],
      nextCursor: null,
      latestMomentOrder: newest,
      activeVersionId: "main",
      ...historyPageFields,
    }));
    renderShell(bridge);
    await waitFor(() => expect(bridge.openEngineYDocSession).toHaveBeenCalledTimes(1));
    // The session is bound before History grows: an unbound note rereads.
    await screen.findByTestId("markdown-edit-toggle");
    await waitFor(() => expect(screen.queryByTestId("markdown-open-state")).toBeNull());
    await waitFor(() =>
      expect(bridge.listEngineMoments).toHaveBeenCalledWith(expect.objectContaining({ limit: 1 })),
    );
    await waitFor(() => expect(bridge.linksIn).toHaveBeenCalled());
    await waitFor(() => expect(reads(bridge, "b.md")).toBeGreaterThan(0));
    await settle();
    const fileReads = reads(bridge, "b.md");
    const linkReads = bridge.linksIn.mock.calls.length;

    // Each settlement lands one History entry, and each entry lands before the next.
    for (let entry = 0; entry < 10; entry += 1) {
      newest = entry;
      act(() => bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId }));
      await waitFor(() => expect(bridge.linksIn.mock.calls.length - linkReads).toBe(entry + 1));
    }
    await settle();

    // The Y.Doc is the text while the session is bound: no file read per entry.
    expect(reads(bridge, "b.md")).toBe(fileReads);
    // Links come from the settled Markdown, so each entry reads them again.
    expect(bridge.linksIn.mock.calls.length - linkReads).toBe(10);
    expect(bridge.openEngineYDocSession).toHaveBeenCalledTimes(1);
  });

  it("keeps an open note's live session through a pull that changed files", async () => {
    const bridge = withLiveSessions(
      makeShareBridge(Promise.resolve(storedStateWithTabs(["b.md"], "b.md"))),
      async () => boundNote(),
    );
    const changed: RefreshSharedViewResult = {
      ok: true,
      status: "unchanged",
      changedPaths: 1,
      excludedPaths: [],
      unjournalablePaths: [],
      refusedOps: 0,
      refusedDetail: null,
    };
    bridge.refreshSharedView = vi.fn(async () => changed);
    renderShell(bridge, {
      ...WORKSPACE,
      shareView: { shareId: "share-1", granterEmail: "granter@dohc.test", access: "edit" },
    });
    await waitFor(() => expect(bridge.openEngineYDocSession).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(bridge.refreshSharedView).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect((screen.getByTestId("shared-view-refresh") as HTMLButtonElement).disabled).toBe(false),
    );
    await waitFor(() => expect(reads(bridge, "b.md")).toBeGreaterThan(0));
    const fileReads = reads(bridge, "b.md");

    await userEvent.click(screen.getByTestId("shared-view-refresh"));
    await waitFor(() => expect(bridge.refreshSharedView).toHaveBeenCalledTimes(2));
    // The pull changed files, so the open file reads again.
    await waitFor(() => expect(reads(bridge, "b.md")).toBeGreaterThan(fileReads));
    await settle();

    // Words typed into the live note go to the session the pull left open.
    expect(bridge.closeEngineYDocSession).not.toHaveBeenCalled();
    expect(bridge.openEngineYDocSession).toHaveBeenCalledTimes(1);
  });
});
