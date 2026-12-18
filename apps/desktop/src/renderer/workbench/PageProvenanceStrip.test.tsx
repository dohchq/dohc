// @vitest-environment jsdom
import type { AccessAnswer } from "@dohc/workspace-contracts/access";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { PageProvenanceStrip } from "./PageProvenanceStrip";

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
