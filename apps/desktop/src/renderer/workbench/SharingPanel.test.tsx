// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import {
  SharingView,
  SharingPanel,
  type SharingActions,
  type SharingLaneView,
} from "./SharingView";

const automationShareImpact = vi.fn();
const api = {
  automationShareImpact,
  requestAccessRefresh: vi.fn(),
  listSharingAccess: vi.fn(),
  getShareCopyDetails: vi.fn(),
  revokeRelayShare: vi.fn(),
  revokeRelayShareGrant: vi.fn(),
  retuneRelayShareGrant: vi.fn(),
};
vi.mock("../bridge", () => ({ bridge: () => api }));
afterEach(cleanup);

const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const setup = { reason: "unexplained", openSyncSettings: vi.fn(), connect: vi.fn() } as const;
const lane = (kind: "granted" | "received", rows: unknown[]) =>
  ({
    status: "ready",
    answer: {
      ref: null,
      rows,
      visibility: "visible",
      coverage: { kind, complete: true, observation: "interval" },
      unknownReason: null,
      checkedAtMs: 1,
      freshness: "fresh",
      nextCursor: null,
    },
  }) as unknown as SharingLaneView;

const row = {
  kind: "share",
  shareId: "share-ana",
  grantId: "ana",
  via: "named",
  granterUserId: "owner",
  granterEmail: null,
  recipientUserId: "user-ana",
  recipientEmail: "ana@dohc.test",
  subjectName: "Print fair",
  sharerName: null,
  selector: { paths: [CANVAS], versionId: null, collections: ["Contacts", "Tasks"] },
  endedCollections: ["Contacts"],
  access: "view",
  status: "active",
  generation: 1,
};

async function startAccessWrite(action: "remove" | "change") {
  api.requestAccessRefresh.mockResolvedValue({ status: "requested" });
  api.getShareCopyDetails.mockResolvedValue({ status: "unavailable" });
  api.listSharingAccess.mockImplementation(async ({ lane: kind }) => {
    const result = lane(kind, kind === "granted" ? [{ ...row, access: "edit" }] : []);
    if (result.status === "ready") return result.answer;
  });
  const failed = vi.fn();
  const reportError = vi.fn();
  const removed = vi.fn();
  const user = userEvent.setup();
  const view = render(
    <WorkspaceSessionProvider workspaceId="ws-1">
      <SharingView
        workspaceId="ws-1"
        shareView={false}
        context={{
          facts: {
            cloud: { connected: true, workspaceSynced: true, workspaceSyncConnected: true },
            shareView: false,
          },
          openSyncSettings: vi.fn(),
          connect: vi.fn(),
          signIn: vi.fn(),
        }}
        notices={{ report: vi.fn(), clear: vi.fn() }}
        conflictCount={null}
        onReviewConflicts={vi.fn()}
        proposals={[]}
        onReviewChanges={vi.fn()}
        mounts={[]}
        onMountsChanged={vi.fn()}
        onUnmount={vi.fn()}
        shareRemovals={{ failed, removed, agentDisconnected: vi.fn() }}
        sharesRevision={0}
        reportError={reportError}
        focus={null}
        onFocused={vi.fn()}
      />
    </WorkspaceSessionProvider>,
  );
  await user.click(await screen.findByTestId("sharing-item-toggle"));
  async function choose(next: "remove" | "change") {
    await user.click(screen.getByRole("button", { name: /: Can edit$/ }));
    await user.click(
      await screen.findByTestId(
        next === "remove" ? "sharing-person-remove-ana" : "sharing-person-access-ana-view",
      ),
    );
  }
  await choose(action);
  const retry = (index: number) =>
    action === "remove" ? failed.mock.calls[index]![0].retry : reportError.mock.calls[index]![2];
  return { retry, removed, reportError, choose, user, unmount: view.unmount };
}

it.each(["remove", "change"] as const)(
  "can retry a failed %s after closing the sheet",
  async (action) => {
    const operation = action === "remove" ? api.revokeRelayShareGrant : api.retuneRelayShareGrant;
    const pending = deferred<never>();
    const second = deferred<never>();
    operation
      .mockReset()
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue({ access: "view", generation: 2, undo: null });
    const { retry, removed, unmount } = await startAccessWrite(action);
    expect(operation).toHaveBeenCalledOnce();
    unmount();
    await act(async () => pending.reject(new Error("offline")));
    const again = retry(0);
    again();
    expect(operation).toHaveBeenCalledTimes(2);
    expect(again()).toBe(false);
    expect(operation).toHaveBeenCalledTimes(2);
    await act(async () => second.reject(new Error("still offline")));
    await act(async () => {
      retry(1)();
    });
    expect(operation).toHaveBeenCalledTimes(3);
    expect(operation.mock.calls[1]).toEqual(operation.mock.calls[0]);
    expect(operation.mock.calls[2]).toEqual(operation.mock.calls[0]);
    if (action === "remove") expect(removed).toHaveBeenCalledOnce();
  },
);

async function failedRemoval() {
  api.revokeRelayShareGrant
    .mockReset()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ undo: null });
  const sheet = await startAccessWrite("remove");
  return { ...sheet, removeAgain: sheet.retry(0) };
}

it.each(["pending", "retried"])(
  "releases removal once a %s access change succeeds after close",
  async (phase) => {
    const sheet = await failedRemoval();
    const changing = deferred<{ access: string; generation: number }>();
    api.retuneRelayShareGrant.mockReset();
    if (phase === "retried") api.retuneRelayShareGrant.mockRejectedValueOnce(new Error("offline"));
    api.retuneRelayShareGrant.mockReturnValueOnce(changing.promise);
    await sheet.choose("change");
    sheet.unmount();
    if (phase === "retried") sheet.reportError.mock.calls[0]![2]();
    expect(sheet.removeAgain()).toBe(false);
    await act(async () => changing.resolve({ access: "view", generation: 2 }));
    await act(async () => {
      sheet.removeAgain();
    });
    expect(sheet.removed).toHaveBeenCalledOnce();
  },
);

it("releases removal if ending the share fails after close", async () => {
  const sheet = await failedRemoval();
  const ending = deferred<never>();
  api.revokeRelayShare.mockReturnValueOnce(ending.promise);
  await sheet.user.click(screen.getByRole("button", { name: "Share actions" }));
  await sheet.user.click(await screen.findByText("End share…"));
  await sheet.user.click(await screen.findByTestId("sharing-end"));
  sheet.unmount();
  expect(sheet.removeAgain()).toBe(false);
  await act(async () => ending.reject(new Error("offline")));
  await act(async () => {
    sheet.removeAgain();
  });
  expect(sheet.removed).toHaveBeenCalledOnce();
});

it("does not offer an old retry after a newer access change succeeds", async () => {
  const pending = deferred<never>();
  api.retuneRelayShareGrant
    .mockReset()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({ access: "view", generation: 2 });
  const first = await startAccessWrite("change");
  first.unmount();
  await startAccessWrite("change");
  expect(api.retuneRelayShareGrant).toHaveBeenCalledTimes(2);
  await act(async () => pending.reject(new Error("offline")));
  expect(first.reportError).not.toHaveBeenCalled();
});

it("checks the lists that came with a canvas before raising someone to Edit", async () => {
  automationShareImpact.mockResolvedValue({
    stops: [
      {
        automationId: "collection:Tasks#tidy",
        automationName: "Tidy",
        collectionPath: "Tasks",
        target: "Budget",
        action: "change",
      },
    ],
  });
  const actions = { retune: vi.fn(), startEnd: vi.fn() };
  const user = userEvent.setup();
  render(
    <SharingPanel
      workspaceId="ws-1"
      granted={lane("granted", [row])}
      received={lane("received", [])}
      grantedSetup={setup}
      receivedSetup={setup}
      conflictCount={null}
      waiting={new Map()}
      notSentWhileOpen={[]}
      mounts={[]}
      skipView={new Map()}
      removedEndedCopies={new Map()}
      invitations={false}
      accessChanges={{}}
      confirmKey={null}
      busyShareIds={new Set()}
      actions={actions as unknown as SharingActions}
    />,
  );
  await user.click(screen.getByTestId("sharing-item-toggle"));
  await user.click(screen.getByRole("button", { name: /: Can view$/ }));
  await user.click(await screen.findByTestId("sharing-person-access-ana-edit"));
  await waitFor(() => expect(actions.startEnd).toHaveBeenCalledOnce());
  expect(automationShareImpact).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "ws-1",
    recipientEmail: "ana@dohc.test",
    paths: [CANVAS],
    access: "edit",
    collections: ["Tasks"],
  });
  expect(actions.retune).not.toHaveBeenCalled();
});
