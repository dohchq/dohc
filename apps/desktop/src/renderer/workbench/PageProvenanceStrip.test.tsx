// @vitest-environment jsdom
import type { AccessAnswer } from "@dohc/workspace-contracts/access";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { PageProvenanceStrip } from "./PageProvenanceStrip";
import { publishFileComments } from "./fileComments";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ONLY_OWNER: AccessAnswer = {
  ref: { kind: "path", path: "docs/plan.md", versionId: null },
  rows: [],
  visibility: "visible",
  unknownReason: null,
  coverage: { kind: "granted", complete: true, observation: "interval" },
  checkedAtMs: 1,
  freshness: "fresh",
  nextCursor: null,
};

function stubBridge(overrides: Record<string, unknown> = {}) {
  const bridge = {
    listFileChats: vi.fn().mockResolvedValue({ fileObjectId: "object-1", threads: [] }),
    listEngineMoments: vi.fn().mockResolvedValue({
      moments: [
        {
          id: "moment-1",
          versionId: "main",
          path: "docs/plan.md",
          recordedAtMs: Date.now() - 12 * 60_000,
          operation: "write",
          origin: "ydoc",
          momentOrder: 4,
          personAuthorName: "Nova",
        },
      ],
      nextCursor: null,
    }),
    getObjectAccess: vi.fn().mockResolvedValue(ONLY_OWNER),
    requestAccessRefresh: vi.fn().mockResolvedValue({ status: "refreshed" }),
    ...overrides,
  };
  vi.stubGlobal("dohcDesktop", bridge);
  return bridge;
}

function Strip(props: Partial<Parameters<typeof PageProvenanceStrip>[0]> & { path?: string }) {
  return (
    <WorkspaceSessionProvider workspaceId="workspace-1">
      <PageProvenanceStrip
        workspaceId="workspace-1"
        path="docs/plan.md"
        engineObjectId={null}
        historyEnabled
        accessEnabled
        online
        signedIn
        receivedShare={false}
        onOpenMomentDiff={() => {}}
        onOpenAboutSection={() => {}}
        {...props}
      />
    </WorkspaceSessionProvider>
  );
}

it("shows the latest change, access and comments, each opening its own place", async () => {
  const bridge = stubBridge();
  publishFileComments("workspace-1", "docs/plan.md", {
    anchors: [],
    canComment: true,
    threadCount: 2,
    fileObjectId: "object-1",
  });
  const onOpenMomentDiff = vi.fn();
  const onOpenAboutSection = vi.fn();
  render(
    <Strip
      isActiveDocument
      onOpenMomentDiff={onOpenMomentDiff}
      onOpenAboutSection={onOpenAboutSection}
    />,
  );

  const change = await screen.findByTestId("page-provenance-change");
  expect(change.textContent).toContain("Nova · 12m");
  expect(bridge.listEngineMoments).toHaveBeenCalledWith({
    workspaceId: "workspace-1",
    objectId: "object-1",
    limit: 1,
  });
  // About already published this page's comments, so the strip reads none itself.
  expect(bridge.listFileChats).not.toHaveBeenCalled();
  expect((await screen.findByTestId("page-provenance-access")).textContent).toBe("Only you");
  expect(screen.getByTestId("page-provenance-comments").textContent).toBe("2 comments");

  fireEvent.click(change);
  expect(onOpenMomentDiff).toHaveBeenCalledWith("moment-1", "docs/plan.md");
  fireEvent.click(screen.getByTestId("page-provenance-access"));
  fireEvent.click(screen.getByTestId("page-provenance-comments"));
  expect(onOpenAboutSection.mock.calls).toEqual([["access"], ["chats"]]);
});

it("claims nothing offline, and hides what History and Access are not asked for", async () => {
  const bridge = stubBridge();
  const { rerender } = render(
    <Strip path="docs/other.md" engineObjectId="object-2" online={false} historyEnabled={false} />,
  );
  // A page About has not published reads its own comment count.
  await waitFor(() => expect(bridge.listFileChats).toHaveBeenCalledTimes(1));
  expect((await screen.findByTestId("page-provenance-access")).textContent).toBe("Access unknown");
  expect(bridge.listEngineMoments).not.toHaveBeenCalled();
  expect(screen.queryByTestId("page-provenance-change")).toBeNull();

  rerender(
    <Strip
      path="docs/other.md"
      engineObjectId="object-2"
      historyEnabled={false}
      accessEnabled={false}
    />,
  );
  await waitFor(() => expect(screen.queryByTestId("page-provenance")).toBeNull());
});

it("retries History after an updating response and reports read failures with Try again", async () => {
  vi.useFakeTimers();
  try {
    const listEngineMoments = vi
      .fn()
      .mockResolvedValueOnce({ status: "updating" })
      .mockResolvedValueOnce({
        moments: [
          {
            id: "moment-2",
            versionId: "main",
            path: "docs/third.md",
            recordedAtMs: Date.now() - 60_000,
            operation: "write",
            origin: "ydoc",
            momentOrder: 5,
            personAuthorName: "Sam",
          },
        ],
        nextCursor: null,
      });
    const getObjectAccess = vi
      .fn()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(ONLY_OWNER);
    const notices = { report: vi.fn(), clear: vi.fn() };
    stubBridge({ listEngineMoments, getObjectAccess });
    render(
      <Strip path="docs/third.md" engineObjectId="object-3" isActiveDocument notices={notices} />,
    );
    await vi.waitFor(() => expect(listEngineMoments).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(notices.report).toHaveBeenCalledTimes(1));
    expect(notices.report.mock.calls[0]![0]).toMatchObject({
      identity: "provenance-access:docs/third.md",
    });

    // Retrying the reported failure clears the notice and renders the Access pill.
    notices.report.mock.calls[0]![0].retry();
    await vi.waitFor(() =>
      expect(screen.getByTestId("page-provenance-access").textContent).toBe("Only you"),
    );
    expect(notices.clear).toHaveBeenCalledWith("provenance-access:docs/third.md");

    // Advancing the timer re-reads after `{ status: "updating" }` and renders the change pill.
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() =>
      expect(screen.getByTestId("page-provenance-change").textContent).toContain("Sam"),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("waits to ask History again while the window is hidden", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  try {
    const listEngineMoments = vi.fn().mockResolvedValue({ status: "updating" });
    stubBridge({ listEngineMoments });
    render(<Strip path="docs/hidden.md" engineObjectId="object-4" isActiveDocument />);
    await vi.waitFor(() => expect(listEngineMoments).toHaveBeenCalledTimes(1));
    for (let second = 0; second < 5; second += 1) await vi.advanceTimersByTimeAsync(1_000);
    expect(listEngineMoments).toHaveBeenCalledTimes(1);

    // Showing the window asks again a second later.
    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(listEngineMoments).toHaveBeenCalledTimes(2));
  } finally {
    visibility.mockRestore();
    vi.useRealTimers();
  }
});

it("refreshes comments on a visible split page even when an older published entry exists", async () => {
  publishFileComments("workspace-1", "docs/split.md", {
    anchors: [],
    canComment: true,
    threadCount: 1,
    fileObjectId: "object-split",
  });
  const listFileChats = vi.fn().mockResolvedValue({
    fileObjectId: "object-split",
    threads: [{ id: "t1" }, { id: "t2" }, { id: "t3" }],
  });
  stubBridge({ listFileChats });
  render(
    <Strip
      path="docs/split.md"
      historyEnabled={false}
      accessEnabled={false}
      isActiveDocument={false}
      refreshKey={2}
    />,
  );
  await waitFor(() => expect(listFileChats).toHaveBeenCalledTimes(1));
  expect((await screen.findByTestId("page-provenance-comments")).textContent).toBe("3 comments");
});

it("refreshes Access after the Share dialog closes so Only you does not stay stale", async () => {
  const withLink: AccessAnswer = {
    ...ONLY_OWNER,
    rows: [
      {
        kind: "share",
        shareId: "s1",
        grantId: "g1",
        via: "link",
        granterUserId: "owner",
        granterEmail: "owner@example.com",
        recipientUserId: null,
        recipientEmail: null,
        subjectName: null,
        sharerName: null,
        selector: { paths: ["docs/plan.md"], versionId: null },
        access: "view",
        status: "active",
        generation: 1,
      },
    ],
  };
  const bridge = stubBridge();
  const { rerender } = render(
    <Strip historyEnabled={false} isActiveDocument sharing={false} refreshKey={1} />,
  );
  expect((await screen.findByTestId("page-provenance-access")).textContent).toBe("Only you");
  expect(bridge.listFileChats).not.toHaveBeenCalled();

  // History/edit ticks do not re-read or blink out the Access pill.
  rerender(<Strip historyEnabled={false} isActiveDocument sharing={false} refreshKey={2} />);
  expect(screen.getByTestId("page-provenance-access").textContent).toBe("Only you");
  expect(bridge.getObjectAccess).toHaveBeenCalledTimes(1);

  rerender(<Strip historyEnabled={false} isActiveDocument sharing refreshKey={2} />);
  expect(bridge.getObjectAccess).toHaveBeenCalledTimes(1);
  bridge.getObjectAccess.mockResolvedValueOnce(withLink);
  rerender(<Strip historyEnabled={false} isActiveDocument sharing={false} refreshKey={2} />);
  await waitFor(() => expect(bridge.requestAccessRefresh).toHaveBeenCalledTimes(1));
  expect((await screen.findByTestId("page-provenance-access")).textContent).toBe(
    "Anyone with the link can view",
  );
});

it("queries Access for the active versionId and re-reads when the viewed version changes", async () => {
  const withVersionLink: AccessAnswer = {
    ...ONLY_OWNER,
    ref: { kind: "path", path: "docs/plan.md", versionId: "v-draft" },
    rows: [
      {
        kind: "share",
        shareId: "s-draft",
        grantId: "g-draft",
        via: "link",
        granterUserId: "owner",
        granterEmail: "owner@example.com",
        recipientUserId: null,
        recipientEmail: null,
        subjectName: null,
        sharerName: null,
        selector: { paths: ["docs/plan.md"], versionId: "v-draft" },
        access: "comment",
        status: "active",
        generation: 1,
      },
    ],
  };
  const bridge = stubBridge();
  const { rerender } = render(<Strip historyEnabled={false} isActiveDocument versionId={null} />);
  expect((await screen.findByTestId("page-provenance-access")).textContent).toBe("Only you");
  expect(bridge.getObjectAccess).toHaveBeenLastCalledWith({
    workspaceId: "workspace-1",
    ref: { kind: "path", path: "docs/plan.md", versionId: null },
  });

  bridge.getObjectAccess.mockResolvedValueOnce(withVersionLink);
  rerender(<Strip historyEnabled={false} isActiveDocument versionId="v-draft" />);
  expect((await screen.findByTestId("page-provenance-access")).textContent).toBe(
    "Anyone with the link can comment",
  );
  await waitFor(() =>
    expect(bridge.getObjectAccess).toHaveBeenLastCalledWith({
      workspaceId: "workspace-1",
      ref: { kind: "path", path: "docs/plan.md", versionId: "v-draft" },
    }),
  );
});

it("offers Undo run on agent-run moments and Undo restore on restore-batch moments, never on received shares", async () => {
  stubBridge({
    listEngineMoments: vi.fn().mockResolvedValue({
      moments: [
        {
          id: "moment-agent",
          versionId: "main",
          path: "docs/plan.md",
          recordedAtMs: Date.now() - 60_000,
          operation: "write",
          origin: "api",
          momentOrder: 8,
          agentAuthorName: "Rover",
          authors: [{ kind: "agent", agentId: "rover", onBehalfOf: "user-1", agentRunId: "run-9" }],
        },
      ],
      nextCursor: null,
    }),
  });
  const onUndoAgentRun = vi.fn();
  const { rerender } = render(
    <Strip
      engineObjectId="object-1"
      accessEnabled={false}
      isActiveDocument
      onUndoAgentRun={onUndoAgentRun}
    />,
  );
  const undoBtn = await screen.findByTestId("page-provenance-undo-run");
  fireEvent.click(undoBtn);
  expect(onUndoAgentRun).toHaveBeenCalledWith("run-9", "Rover");

  // Received shares must never expose undo even if a callback is supplied.
  rerender(
    <Strip
      engineObjectId="object-1"
      accessEnabled={false}
      isActiveDocument
      receivedShare
      onUndoAgentRun={onUndoAgentRun}
    />,
  );
  expect(screen.queryByTestId("page-provenance-undo-run")).toBeNull();
  cleanup();

  // Restore batch moment offers Undo restore…
  stubBridge({
    listEngineMoments: vi.fn().mockResolvedValue({
      moments: [
        {
          id: "moment-restore",
          versionId: "main",
          path: "docs/plan.md",
          recordedAtMs: Date.now() - 30_000,
          operation: "write",
          origin: "restore",
          correlationId: "restore-agent-run-abc",
          momentOrder: 9,
          personAuthorName: "You",
        },
      ],
      nextCursor: null,
    }),
  });
  const onUndoRestoreBatch = vi.fn();
  render(
    <Strip
      engineObjectId="object-1"
      accessEnabled={false}
      isActiveDocument
      onUndoRestoreBatch={onUndoRestoreBatch}
    />,
  );
  const reverseBtn = await screen.findByTestId("page-provenance-undo-restore-batch");
  fireEvent.click(reverseBtn);
  expect(onUndoRestoreBatch).toHaveBeenCalledWith("restore-agent-run-abc");
});
