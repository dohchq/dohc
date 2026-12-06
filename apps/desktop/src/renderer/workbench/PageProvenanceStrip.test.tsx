// @vitest-environment jsdom
import type { AccessAnswer } from "@dohc/workspace-contracts/access";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  render(<Strip onOpenMomentDiff={onOpenMomentDiff} onOpenAboutSection={onOpenAboutSection} />);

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

it("hides the change while History is still taking changes in", async () => {
  const listEngineMoments = vi.fn().mockResolvedValue({ status: "updating" });
  stubBridge({ listEngineMoments });
  render(<Strip path="docs/third.md" engineObjectId="object-3" accessEnabled={false} />);
  await waitFor(() => expect(listEngineMoments).toHaveBeenCalledTimes(1));
  await listEngineMoments.mock.results[0]!.value;
  expect(screen.queryByTestId("page-provenance")).toBeNull();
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
