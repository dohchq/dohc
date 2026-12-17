// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useMemo, useReducer, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessAnswer, AccessShareRow } from "@dohc/workspace-contracts/access";
import type { ShareCopyResult } from "@dohc/workspace-contracts/share-copy";
import type { ResendRelayShareInvitationResult, ShareProposalRow } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { automationShareWarning } from "../automationShareCheck";
import { ShellNoticeClear } from "../shell/useShellError";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import type { AccessFacts } from "./accessReason";
import {
  SharingView,
  type ShareMount,
  type SharingFocus,
  type SharingSidebarSnapshot,
} from "./SharingView";

type Lane = "granted" | "received";
type AutomationStop = Parameters<typeof automationShareWarning>[0][number];
const bridgeMock = {
  listSharingAccess:
    vi.fn<(input: { workspaceId: string; lane: Lane; cursor?: string }) => Promise<AccessAnswer>>(),
  requestAccessRefresh:
    vi.fn<
      (input: {
        workspaceId: string;
        reason: string;
        wait?: true;
      }) => Promise<{ status: string } | undefined>
    >(),
  revokeRelayShare:
    vi.fn<
      (input: { shareId: string }) => Promise<{ undo?: { undoId: string; expiresAtMs: number } }>
    >(),
  getRelayReceivedShare: vi.fn<(input: { shareId: string }) => Promise<unknown>>(),
  mountShare: vi.fn<(input: { workspaceId: string; shareCode: string }) => Promise<unknown>>(),
  leaveRelayShare:
    vi.fn<(input: { shareId: string; ended: boolean }) => Promise<{ left: boolean }>>(),
  getShareCopyDetails:
    vi.fn<(input: { shareId: string; grantId: string }) => Promise<ShareCopyResult>>(),
  dismissShareSkips:
    vi.fn<(input: { workspaceId: string; shareId: string; generation: number }) => Promise<void>>(),
  automationShareImpact:
    vi.fn<
      (input: {
        workspaceId: string;
        recipientEmail: string | null;
        paths: string[];
        access: "edit";
      }) => Promise<{ stops: AutomationStop[] }>
    >(),
  resendRelayShareInvitation:
    vi.fn<
      (input: {
        workspaceId: string;
        shareId: string;
        grantId: string;
      }) => Promise<ResendRelayShareInvitationResult>
    >(),
  retuneRelayShareGrant:
    vi.fn<
      (input: {
        workspaceId: string;
        shareId: string;
        grantId: string;
        access: string;
      }) => Promise<{ access: "view" | "comment" | "edit"; generation: number }>
    >(),
  revokeRelayShareGrant:
    vi.fn<
      (input: {
        workspaceId: string;
        shareId: string;
        grantId: string;
      }) => Promise<{ undo: { undoId: string; expiresAtMs: number } }>
    >(),
  listRelayShareLinks: vi.fn<
    (input: { workspaceId: string; cursor?: string }) => Promise<{
      links: Array<{
        shareId: string;
        grantId: string;
        access: string;
        dependents: Array<{
          grantId: string;
          recipientEmail?: string | null;
          recipientUserId?: string | null;
        }>;
      }>;
      nextCursor?: string;
    }>
  >(),
  revokeRelayShareLink:
    vi.fn<
      (input: {
        workspaceId: string;
        shareId: string;
        grantId: string;
        expectedDependentGrantIds: string[];
      }) => Promise<
        | { outcome: "ended"; undo: { undoId: string; expiresAtMs: number } }
        | { outcome: "dependents-changed"; dependents: Array<{ grantId: string }> }
      >
    >(),
};

const notices = { report: vi.fn(), clear: vi.fn() };
const clearNotice = vi.fn<(identity: string) => void>();
const shareRemovals = { removed: vi.fn(), failed: vi.fn(), agentDisconnected: vi.fn() };
const callbacks = {
  onReviewConflicts: vi.fn(),
  onReviewChanges: vi.fn(),
  onMountsChanged: vi.fn(),
  onOpenMembership: vi.fn(),
  onShowSharing: vi.fn(),
  onFocused: vi.fn(),
  onUnmount: vi.fn(async (_path: string) => undefined),
  reportError: vi.fn(),
  onShare: vi.fn(),
  onOpenShare: vi.fn(),
  openSyncSettings: vi.fn(),
  connect: vi.fn(),
};
const SYNCED: AccessFacts = {
  cloud: { connected: true, workspaceSynced: true, workspaceSyncConnected: true },
  shareView: false,
};
const RECONNECTING: AccessFacts = {
  cloud: { connected: true, workspaceSynced: true, workspaceSyncConnected: false },
  shareView: false,
};
const contexts = new Map<
  AccessFacts,
  { facts: AccessFacts; openSyncSettings: () => void; connect: () => void }
>();
function contextFor(facts: AccessFacts) {
  let context = contexts.get(facts);
  if (!context)
    contexts.set(
      facts,
      (context = {
        facts,
        openSyncSettings: callbacks.openSyncSettings,
        connect: callbacks.connect,
      }),
    );
  return context;
}

beforeEach(() => {
  for (const mock of [
    ...Object.values(bridgeMock),
    notices.report,
    notices.clear,
    clearNotice,
    shareRemovals.removed,
    shareRemovals.failed,
    ...Object.values(callbacks),
  ])
    mock.mockReset();
  bridgeMock.requestAccessRefresh.mockResolvedValue(undefined);
  bridgeMock.automationShareImpact.mockResolvedValue({ stops: [] });
  bridgeMock.getShareCopyDetails.mockResolvedValue({
    status: "active",
    shareCode: "dohc-share:share-1:https://relay.test",
  });
  callbacks.onUnmount.mockResolvedValue(undefined);
  vi.stubGlobal("dohcDesktop", bridgeMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CHECKED_AT = Date.UTC(2026, 9, 9, 9, 30);
function answer(lane: Lane, overrides: Partial<AccessAnswer> = {}): AccessAnswer {
  return {
    ref: null,
    rows: [],
    visibility: "visible",
    unknownReason: null,
    coverage: {
      kind: lane === "granted" ? "granted" : "received-account",
      complete: true,
      observation: "interval",
    },
    checkedAtMs: CHECKED_AT,
    freshness: "fresh",
    nextCursor: null,
    ...overrides,
  };
}
function granted(overrides: Partial<AccessShareRow> = {}): AccessShareRow {
  return {
    kind: "share",
    shareId: "share-1",
    grantId: "grant-1",
    via: "named",
    granterUserId: "owner",
    granterEmail: "owner@example.com",
    recipientUserId: "sam",
    recipientEmail: "sam@example.com",
    subjectName: null,
    sharerName: null,
    selector: { paths: ["notes/product-plan.md"], versionId: null },
    access: "edit",
    status: "active",
    generation: 1,
    ...overrides,
  };
}
function received(overrides: Partial<AccessShareRow> = {}): AccessShareRow {
  return granted({
    shareId: "in-1",
    grantId: "in-grant-1",
    via: "received",
    granterUserId: "sam-id",
    granterEmail: "sam@example.com",
    sharerName: "Sam",
    recipientUserId: "me",
    recipientEmail: null,
    subjectName: "funnel.csv",
    selector: { paths: ["data/funnel.csv"], versionId: null },
    access: "view",
    ...overrides,
  });
}

function answerWith(answers: Partial<Record<Lane, AccessAnswer | Error>>) {
  bridgeMock.listSharingAccess.mockImplementation(async ({ lane }) => {
    const value = answers[lane] ?? answer(lane);
    if (value instanceof Error) throw value;
    return value;
  });
}

function View(props: {
  workspaceId?: string;
  facts?: AccessFacts;
  shareView?: boolean;
  conflictCount?: number | null;
  proposals?: ShareProposalRow[];
  mounts?: ShareMount[];
  open?: boolean;
  focus?: SharingFocus;
  notSentWhileOpen?: string[];
  cloudSession?: { epoch: number; changing: boolean; readyCount: number };
  reconnects?: number;
  cachedSharing?: SharingSidebarSnapshot;
}) {
  const [sharesRevision, sharesChanged] = useReducer((revision: number) => revision + 1, 0);
  const base = contextFor(props.facts ?? SYNCED);
  const context = useMemo(
    () => (props.reconnects === undefined ? base : { ...base, reconnects: props.reconnects }),
    [base, props.reconnects],
  );
  // The shell: showing Sharing on a row sets its focus until the view has used it.
  const [shown, setShown] = useState<SharingFocus | null>(null);
  const showSharing = (target: SharingFocus) => {
    callbacks.onShowSharing(target);
    setShown(target);
  };
  const focused = () => {
    callbacks.onFocused();
    setShown(null);
  };
  const openTaken = () =>
    setShown((focus) => (focus?.open ? { lane: focus.lane, shareId: focus.shareId } : focus));
  const removals = useMemo(
    () => ({
      removed: (removal: Parameters<typeof shareRemovals.removed>[0]) => {
        shareRemovals.removed(removal);
        sharesChanged();
        return null;
      },
      failed: shareRemovals.failed,
      agentDisconnected: shareRemovals.agentDisconnected,
    }),
    [],
  );
  if (props.open === false) return null;
  return (
    <ShellNoticeClear.Provider value={clearNotice}>
      <WorkspaceSessionProvider workspaceId={props.workspaceId ?? "workspace-a"}>
        <SharingView
          sharesRevision={sharesRevision}
          workspaceId={props.workspaceId ?? "workspace-a"}
          shareView={props.shareView ?? false}
          context={context}
          notices={notices}
          conflictCount={props.conflictCount ?? null}
          onReviewConflicts={callbacks.onReviewConflicts}
          proposals={props.proposals ?? []}
          onReviewChanges={callbacks.onReviewChanges}
          mounts={props.mounts ?? []}
          onMountsChanged={callbacks.onMountsChanged}
          onUnmount={callbacks.onUnmount}
          shareRemovals={removals}
          reportError={callbacks.reportError}
          focus={shown ?? props.focus ?? null}
          onFocused={focused}
          notSentWhileOpen={props.notSentWhileOpen ?? []}
          onOpenMembership={callbacks.onOpenMembership}
          onShowSharing={showSharing}
          onOpenTaken={openTaken}
          onShare={callbacks.onShare}
          onOpenShare={callbacks.onOpenShare}
          cloudSession={props.cloudSession}
          cachedSharing={props.cachedSharing}
        />
      </WorkspaceSessionProvider>
    </ShellNoticeClear.Provider>
  );
}

async function openMenu(row: HTMLElement) {
  await userEvent.click(within(row).getByRole("button", { name: "Share actions" }));
  return screen.getByRole("menu");
}

const LANE_NAME = { granted: /^Shared by me/, received: /^Shared with me/ };
async function showLane(lane: Lane) {
  await userEvent.click(await screen.findByRole("radio", { name: LANE_NAME[lane] }));
}

async function openEnded(lane: Lane) {
  const toggle = await screen.findByTestId(`sharing-${lane}-ended-toggle`);
  if (toggle.getAttribute("aria-expanded") !== "true") await userEvent.click(toggle);
}

async function receivedRow(options: { ended?: boolean } = {}) {
  await showLane("received");
  if (options.ended) await openEnded("received");
  return screen.findByTestId("sharing-received-row");
}

async function grantedRow(shareId: string) {
  return (await screen.findAllByTestId("sharing-granted-row")).find((row) =>
    (row.dataset.shareIds ?? "").split(" ").includes(shareId),
  )!;
}

async function people(item: HTMLElement) {
  const toggle = within(item).getByTestId("sharing-item-toggle");
  if (toggle.getAttribute("aria-expanded") !== "true") await userEvent.click(toggle);
  return within(item).getAllByTestId("sharing-person");
}

async function personMenu(person: HTMLElement) {
  await userEvent.click(person.querySelector<HTMLElement>('button[aria-haspopup="menu"]')!);
  return screen.getByRole("menu", { hidden: true });
}

describe("the Sharing view's two lists", () => {
  it("lists this workspace's shares and the account's, each with its count and who can do what", async () => {
    answerWith({
      granted: answer("granted", {
        rows: [
          granted(),
          granted({ grantId: "grant-2", recipientEmail: "nova@example.com" }),
          granted({
            shareId: "share-2",
            grantId: "grant-3",
            selector: { paths: ["research/competitors.md"], versionId: null },
            access: "view",
          }),
        ],
      }),
      received: answer("received", { rows: [received()] }),
    });
    render(<View />);

    const grantedRows = await screen.findAllByTestId("sharing-granted-row");
    expect(grantedRows).toHaveLength(2);
    expect(grantedRows[0]!.textContent).toBe("competitors.mdsam@example.com can view");
    const [who] = within(grantedRows[0]!).getAllByTestId("sharing-row-who");
    expect([...who!.children].map((part) => [part.textContent, part.className])).toEqual([
      ["sam@example.com", "truncate"],
      [" can view", "shrink-0 whitespace-pre"],
    ]);
    expect(within(grantedRows[1]!).getByTestId("sharing-row-who").className.split(" ")).toEqual(
      expect.arrayContaining(["line-clamp-2", "text-balance"]),
    );
    expect(grantedRows[1]!.textContent).toBe("product-plan.md2 people");
    // The cut name is two boxes, which read as two words, so the toggle carries the whole name.
    expect(
      within(grantedRows[1]!).getByTestId("sharing-item-toggle").getAttribute("aria-label"),
    ).toBe("product-plan.md");
    expect(within(grantedRows[1]!).getByText("product").parentElement!.className).toContain(
      "text-ink",
    );
    expect(within(grantedRows[1]!).getByTestId("sharing-row-who").getAttribute("title")).toBe(
      "sam@example.com can edit\nnova@example.com can edit",
    );
    expect(screen.getByTestId("sharing-granted-count").textContent).toBe("2");
    expect(screen.getByTestId("sharing-received-count").textContent).toBe("1");
    expect(screen.getByTestId("sharing-granted-freshness").getAttribute("data-state")).toBe(
      "fresh",
    );
    expect(screen.getByTestId("sharing-granted-freshness-scope").textContent).toBe(
      "for this workspace",
    );
    const row = await receivedRow();
    expect(within(row).getByText("unnel.csv").parentElement!.className).toContain("text-ink");
    expect(within(row).getByTestId("sharing-row-level").textContent).toBe("Can view");
    expect(screen.getByTestId("sharing-received-freshness-scope").textContent).toBe(
      "for your account",
    );
    expect(bridgeMock.requestAccessRefresh).toHaveBeenCalledTimes(1);
    expect(bridgeMock.requestAccessRefresh).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      reason: "sharing-open",
    });
  });

  it("files a failed read in Notices and reads again from Try again", async () => {
    answerWith({ received: new Error("offline") });
    render(<View />);
    await showLane("received");
    const failed = await screen.findByTestId("sharing-received-failed");
    expect(failed.querySelector("p")!.textContent).toBe(
      "dohc could not check shares to your account.",
    );
    expect(notices.report).toHaveBeenCalledWith(
      expect.objectContaining({ identity: "sharing-received" }),
    );
    answerWith({ received: answer("received", { rows: [received()] }) });
    await userEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("sharing-received-row")).toBeTruthy();
    expect(notices.clear).toHaveBeenCalledWith("sharing-received");
  });

  it("never paints a slow answer for one workspace into another", async () => {
    const slow = deferred<AccessAnswer>();
    bridgeMock.listSharingAccess.mockImplementation(async ({ workspaceId, lane }) =>
      workspaceId === "workspace-a" && lane === "granted"
        ? slow.promise
        : answer(lane, {
            rows:
              workspaceId === "workspace-b" && lane === "granted"
                ? [granted({ shareId: "share-b", selector: { paths: ["b.md"], versionId: null } })]
                : [],
          }),
    );
    const { rerender } = render(<View workspaceId="workspace-a" />);
    await waitFor(() =>
      expect(bridgeMock.listSharingAccess).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        lane: "granted",
      }),
    );
    rerender(<View workspaceId="workspace-b" />);
    const row = await screen.findByTestId("sharing-granted-row");
    slow.resolve(
      answer("granted", {
        rows: [granted({ shareId: "share-a", selector: { paths: ["a.md"], versionId: null } })],
      }),
    );
    await slow.promise;
    await Promise.resolve();
    expect(screen.getAllByTestId("sharing-granted-row")).toEqual([row]);
    expect(row.getAttribute("data-share-id")).toBe("share-b");
  });
});

describe("the actions Settings offers on a share", () => {
  it("ends a share after it asks, then reports the removal with its Undo and reads again", async () => {
    answerWith({ granted: answer("granted", { rows: [granted()] }) });
    const undo = { undoId: "undo-1", expiresAtMs: Date.now() + 600_000 };
    bridgeMock.revokeRelayShare.mockResolvedValue({ undo });
    render(<View />);
    const row = await screen.findByTestId("sharing-granted-row");
    await userEvent.click(
      within(await openMenu(row)).getByRole("menuitem", { hidden: true, name: "End share…" }),
    );
    const confirm = screen.getByTestId("sharing-end-confirm");
    expect(confirm.textContent).toContain(
      "End this share with 1 person? Updates stop for sam@example.com, and their copy stays read-only.",
    );
    expect(document.activeElement).toBe(screen.getByTestId("sharing-end-cancel"));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByTestId("sharing-end-confirm")).toBeNull();
    expect(bridgeMock.revokeRelayShare).not.toHaveBeenCalled();
    const opener = within(row).getByRole("button", { name: "Share actions" });
    expect(document.activeElement).toBe(opener);

    await userEvent.click(
      within(await openMenu(row)).getByRole("menuitem", { hidden: true, name: "End share…" }),
    );
    await userEvent.click(screen.getByTestId("sharing-end-cancel"));
    expect(screen.queryByTestId("sharing-end-confirm")).toBeNull();
    expect(document.activeElement).toBe(opener);

    await userEvent.click(
      within(await openMenu(row)).getByRole("menuitem", { hidden: true, name: "End share…" }),
    );
    await userEvent.click(screen.getByTestId("sharing-end"));
    await waitFor(() => expect(shareRemovals.removed).toHaveBeenCalledOnce());
    expect(bridgeMock.revokeRelayShare).toHaveBeenCalledWith({ shareId: "share-1" });
    expect(shareRemovals.removed).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace-a",
        shareId: "share-1",
        undo,
        message: "Ended the share of notes/product-plan.md with sam@example.com.",
        restoredMessage: "Restored the share of notes/product-plan.md with sam@example.com.",
      }),
    );
    await waitFor(() => expect(screen.queryByTestId("sharing-end-confirm")).toBeNull());
    expect(bridgeMock.requestAccessRefresh).toHaveBeenCalledTimes(2);
  });
});

describe("Shared by me, by what is shared", () => {
  it("changes a person's level in place, and a stale listing does not undo it", async () => {
    let rows = [granted({ access: "view" })];
    bridgeMock.listSharingAccess.mockImplementation(async ({ lane }) =>
      answer(lane, { rows: lane === "granted" ? rows : [] }),
    );
    const changed = deferred<{ access: "edit"; generation: number }>();
    bridgeMock.retuneRelayShareGrant.mockReturnValue(changed.promise);
    const { rerender } = render(<View />);
    const [person] = await people(await grantedRow("share-1"));
    const trigger = within(person!).getByTestId("sharing-person-access-grant-1");
    expect(trigger.textContent).toBe("Can view");
    await userEvent.click(trigger);
    expect(
      screen
        .getAllByRole("menuitemradio", { hidden: true })
        .map((option) => option.getAttribute("data-testid")),
    ).toEqual(["sharing-person-access-grant-1-view", "sharing-person-access-grant-1-edit"]);
    await userEvent.click(screen.getByTestId("sharing-person-access-grant-1-edit"));
    expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "workspace-a",
      shareId: "share-1",
      grantId: "grant-1",
      access: "edit",
    });
    expect(trigger).toHaveProperty("disabled", true);

    const reads = bridgeMock.listSharingAccess.mock.calls.length;
    await act(async () => changed.resolve({ access: "edit", generation: 3 }));
    await waitFor(() => expect(trigger.textContent).toBe("Can edit"));
    expect(trigger).toHaveProperty("disabled", false);
    await waitFor(() =>
      expect(bridgeMock.listSharingAccess.mock.calls.length).toBeGreaterThan(reads),
    );
    expect(trigger.textContent).toBe("Can edit");

    rows = [granted({ access: "view", generation: 4 })];
    rerender(<View facts={RECONNECTING} />);
    await waitFor(() =>
      expect(screen.getByTestId("sharing-person-access-grant-1").textContent).toBe("Can view"),
    );
  });

  it("shows a new level at once on the person and the item, and puts both back when the relay refuses", async () => {
    answerWith({ granted: answer("granted", { rows: [granted({ access: "comment" })] }) });
    const refused = deferred<{ access: "view"; generation: number }>();
    bridgeMock.retuneRelayShareGrant.mockReturnValueOnce(refused.promise);
    render(<View />);
    const item = await grantedRow("share-1");
    const [person] = await people(item);
    const who = within(item).getByTestId("sharing-row-who");
    const trigger = within(person!).getByTestId("sharing-person-access-grant-1");
    await userEvent.click(trigger);
    expect(
      screen
        .getAllByRole("menuitemradio", { hidden: true })
        .map((option) => option.getAttribute("data-testid")),
    ).toEqual([
      "sharing-person-access-grant-1-view",
      "sharing-person-access-grant-1-comment",
      "sharing-person-access-grant-1-edit",
    ]);
    await userEvent.click(screen.getByTestId("sharing-person-access-grant-1-view"));
    expect(trigger.textContent).toBe("Can view");
    expect(who.textContent).toBe("sam@example.com can view");

    const cause = new Error("relay down");
    await act(async () => refused.reject(cause));
    await waitFor(() => expect(callbacks.reportError).toHaveBeenCalledOnce());
    expect(callbacks.reportError.mock.calls[0]![0]).toBe(
      "dohc could not change sam@example.com's access to notes/product-plan.md.",
    );
    expect(callbacks.reportError.mock.calls[0]![1]).toBe(cause);
    expect(trigger.textContent).toBe("Can comment");
    expect(who.textContent).toBe("sam@example.com can comment");
    expect(trigger).toHaveProperty("disabled", false);
    expect(within(person!).queryByRole("alert")).toBeNull();

    bridgeMock.retuneRelayShareGrant.mockResolvedValue({ access: "view", generation: 2 });
    await act(async () => callbacks.reportError.mock.calls[0]![2]());
    expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(who.textContent).toBe("sam@example.com can view"));
    expect(trigger.textContent).toBe("Can view");
  });

  it("never ends the whole share from a person's row, even when that person is the only one listed", async () => {
    answerWith({
      granted: answer("granted", { rows: [granted()], nextCursor: "page-2" }),
    });
    const undo = { undoId: "undo-1", expiresAtMs: Date.now() + 600_000 };
    bridgeMock.revokeRelayShareGrant.mockRejectedValueOnce(new Error("relay down"));
    bridgeMock.revokeRelayShareGrant.mockResolvedValue({ undo });
    render(<View />);
    const [sam] = await people(await grantedRow("share-1"));
    await userEvent.click(
      within(await personMenu(sam!)).getByRole("menuitem", { hidden: true, name: "Remove access" }),
    );
    await waitFor(() => expect(shareRemovals.failed).toHaveBeenCalledOnce());
    expect(shareRemovals.failed.mock.calls[0]![0]).toMatchObject({
      workspaceId: "workspace-a",
      message: "dohc could not end sam@example.com's access to notes/product-plan.md.",
    });
    await act(async () => shareRemovals.failed.mock.calls[0]![0].retry());
    await waitFor(() => expect(shareRemovals.removed).toHaveBeenCalledOnce());
    expect(shareRemovals.removed.mock.calls[0]![0]).toMatchObject({ shareId: "share-1", undo });
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenLastCalledWith({
      workspaceId: "workspace-a",
      shareId: "share-1",
      grantId: "grant-1",
    });
    expect(bridgeMock.revokeRelayShare).not.toHaveBeenCalled();
  });
});

describe("Shared with me, by who shared", () => {
  const FROM_TWO = [
    received(),
    received({
      shareId: "in-2",
      grantId: "in-grant-2",
      subjectName: "roadmap.md",
      selector: { paths: ["notes/roadmap.md"], versionId: null },
      access: "edit",
    }),
    received({
      shareId: "in-3",
      grantId: "in-grant-3",
      granterUserId: "ana-id",
      sharerName: null,
      granterEmail: "ana@example.com",
      subjectName: "budget.csv",
      selector: { paths: ["budget.csv"], versionId: null },
    }),
  ];
  const RECEIVED_SHARE = {
    shareId: "in-2",
    shareCode: "code-2",
    access: "edit",
    selector: { paths: ["notes/roadmap.md"], versionId: null },
  };

  describe("Open to edit", () => {
    const EDITS = [
      FROM_TWO[1]!,
      received({
        shareId: "in-4",
        grantId: "in-grant-4",
        subjectName: "agenda.md",
        selector: { paths: ["notes/agenda.md"], versionId: null },
        access: "edit",
      }),
    ];
    const found = (shareId: string, access = "edit") => ({
      found: true,
      share: { ...RECEIVED_SHARE, shareId, shareCode: `code-${shareId}`, access },
    });
    async function openRow(shareId: string) {
      const row = (await screen.findAllByTestId("sharing-received-row")).find(
        (each) => each.dataset.shareId === shareId,
      )!;
      await userEvent.click(within(row).getByRole("button", { name: "Open to edit" }));
    }

    it("does not open a share the owner has since made view only, says so, and reads the list again", async () => {
      answerWith({ received: answer("received", { rows: EDITS }) });
      bridgeMock.getRelayReceivedShare.mockResolvedValue(found("in-2", "view"));
      render(<View />);
      await showLane("received");
      const reads = bridgeMock.listSharingAccess.mock.calls.length;
      await openRow("in-2");
      await waitFor(() => expect(callbacks.reportError).toHaveBeenCalledOnce());
      expect(callbacks.reportError.mock.calls[0]![0]).toBe(
        "The owner changed your access to this share. It no longer opens to edit.",
      );
      expect(callbacks.onOpenShare).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(bridgeMock.listSharingAccess.mock.calls.length).toBeGreaterThan(reads),
      );
      expect(bridgeMock.listSharingAccess).toHaveBeenLastCalledWith({
        workspaceId: "workspace-a",
        lane: "received",
      });
    });
  });

  describe("link and dependent management in Sharing", () => {
    it("caps each dependent to its exact parent link, restores Comment, distinguishes links, and ends links directly with reviewed dependents", async () => {
      const commentLinkRow = granted({
        shareId: "share-link-1",
        grantId: "grant-link-comment",
        via: "link",
        recipientUserId: null,
        recipientEmail: null,
        access: "comment",
      });
      const editLinkRow = granted({
        shareId: "share-link-1",
        grantId: "grant-link-edit",
        via: "link",
        recipientUserId: null,
        recipientEmail: null,
        access: "edit",
      });
      const commentDepRow = granted({
        shareId: "share-link-1",
        grantId: "grant-dep-comment",
        via: "dependent",
        recipientUserId: "alex",
        recipientEmail: "alex@example.com",
        access: "view",
      });
      answerWith({
        granted: answer("granted", { rows: [commentLinkRow, editLinkRow, commentDepRow] }),
      });
      bridgeMock.retuneRelayShareGrant.mockResolvedValue({ access: "comment", generation: 2 });
      bridgeMock.revokeRelayShareGrant.mockResolvedValue({
        undo: { undoId: "undo-dep", expiresAtMs: Date.now() + 60_000 },
      });
      bridgeMock.listRelayShareLinks.mockResolvedValue({
        links: [
          {
            shareId: "share-link-1",
            grantId: "grant-link-comment",
            access: "comment",
            dependents: [
              {
                grantId: "grant-dep-comment",
                recipientEmail: "alex@example.com",
                recipientUserId: "alex",
              },
            ],
          },
          {
            shareId: "share-link-1",
            grantId: "grant-link-edit",
            access: "edit",
            dependents: [],
          },
        ],
      });
      bridgeMock.revokeRelayShareLink.mockResolvedValue({
        outcome: "ended",
        undo: { undoId: "undo-link", expiresAtMs: Date.now() + 60_000 },
      });

      const user = userEvent.setup();
      render(<View />);
      const toggle = await screen.findByTestId("sharing-item-toggle");
      await user.click(toggle);

      expect(screen.queryByText("End links in Share.")).toBeNull();

      // Wait for link inventory so exact parent capping and distinguishing link labels settle.
      await waitFor(() => {
        const rows = screen.getAllByTestId("sharing-link").map((el) => el.textContent ?? "");
        expect(
          rows.some((text) => text.includes("1 person joined") && text.includes("Link omment")),
        ).toBe(true);
        expect(rows.some((text) => text.includes("Link k-edit"))).toBe(true);
      });

      // Dependent on the Comment link (even alongside a sibling Edit link) can be raised to Comment, NOT Edit.
      await user.click(await screen.findByTestId("sharing-person-access-grant-dep-comment"));
      expect(screen.queryByTestId("sharing-person-access-grant-dep-comment-edit")).toBeNull();
      await user.click(
        await screen.findByTestId("sharing-person-access-grant-dep-comment-comment"),
      );
      await waitFor(() =>
        expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledWith({
          workspaceId: "workspace-a",
          shareId: "share-link-1",
          grantId: "grant-dep-comment",
          access: "comment",
        }),
      );

      // Removing a dependent uses accurate toast copy (no false rejoin warning).
      await user.click(screen.getByTestId("sharing-person-access-grant-dep-comment"));
      await user.click(await screen.findByTestId("sharing-person-remove-grant-dep-comment"));
      await waitFor(() => expect(shareRemovals.removed).toHaveBeenCalledTimes(1));
      expect(shareRemovals.removed.mock.calls[0]![0].message).not.toContain("join again");
      expect(shareRemovals.removed.mock.calls[0]![0].message).toContain(
        "still open the link in a browser while it works.",
      );

      // Ending a link shows reviewed dependents and agent-undo truth, then submits that reviewed set.
      await user.click(screen.getByTestId("sharing-link-menu-grant-link-comment"));
      await user.click(await screen.findByTestId("sharing-link-end-grant-link-comment"));
      const confirmCard = await screen.findByTestId("sharing-end-link-confirm");
      expect(confirmCard.textContent).toContain("alex@example.com");
      expect(confirmCard.textContent).toContain("Undo does not reconnect them.");
      await user.click(await screen.findByTestId("sharing-end-link"));
      await waitFor(() =>
        expect(bridgeMock.revokeRelayShareLink).toHaveBeenCalledWith({
          workspaceId: "workspace-a",
          shareId: "share-link-1",
          grantId: "grant-link-comment",
          expectedDependentGrantIds: ["grant-dep-comment"],
        }),
      );
      expect(shareRemovals.removed).toHaveBeenCalledTimes(2);
    });

    it("loads link inventory when a link first appears on Show more, recovers failed inventory with Try again, and lets Retry run after unmount", async () => {
      const namedRow = granted({
        shareId: "share-named-1",
        grantId: "grant-named-1",
        via: "named",
        selector: { paths: ["notes/a.md"], versionId: null },
      });
      const linkRow = granted({
        shareId: "share-link-2",
        grantId: "grant-link-2",
        via: "link",
        recipientUserId: null,
        recipientEmail: null,
        selector: { paths: ["notes/b.md"], versionId: null },
        access: "view",
      });
      bridgeMock.listSharingAccess.mockImplementation(async ({ lane, cursor }) => {
        if (lane !== "granted") return answer("received");
        if (!cursor) {
          return answer("granted", {
            rows: [namedRow],
            nextCursor: "page-2",
            checkedAtMs: CHECKED_AT,
          });
        }
        return answer("granted", {
          rows: [linkRow],
          nextCursor: null,
          checkedAtMs: CHECKED_AT,
        });
      });
      bridgeMock.listRelayShareLinks
        .mockRejectedValueOnce(new Error("relay busy"))
        .mockResolvedValue({
          links: [
            {
              shareId: "share-link-2",
              grantId: "grant-link-2",
              access: "view",
              dependents: [],
            },
          ],
        });
      const firstEnd = deferred<
        | { outcome: "ended"; undo: { undoId: string; expiresAtMs: number } }
        | { outcome: "dependents-changed"; dependents: Array<{ grantId: string }> }
      >();
      bridgeMock.revokeRelayShareLink.mockReturnValueOnce(firstEnd.promise).mockResolvedValueOnce({
        outcome: "ended",
        undo: { undoId: "undo-retry", expiresAtMs: Date.now() + 60_000 },
      });

      const user = userEvent.setup();
      const rendered = render(<View />);
      await user.click(await screen.findByRole("button", { name: "Show more" }));

      // Inventory query starts automatically when page 2 introduces a link with the same checkedAtMs.
      await waitFor(() => expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(1));

      const toggles = await screen.findAllByTestId("sharing-item-toggle");
      await user.click(toggles[1]!);
      await user.click(await screen.findByTestId("sharing-link-menu-grant-link-2"));
      await user.click(await screen.findByTestId("sharing-link-end-grant-link-2"));
      // Opening End link retries the failed inventory load and unlocks confirmation.
      await waitFor(() => expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2));
      const confirmBtn = (await screen.findByTestId("sharing-end-link")) as HTMLButtonElement;
      await waitFor(() => expect(confirmBtn.disabled).toBe(false));
      await user.click(confirmBtn);
      await waitFor(() => expect(bridgeMock.revokeRelayShareLink).toHaveBeenCalledTimes(1));

      // Unmount while the revoke request is in flight, then reject and invoke the notice Retry.
      rendered.unmount();
      await act(async () => {
        firstEnd.reject(new Error("network dropped"));
      });
      await waitFor(() => expect(shareRemovals.failed).toHaveBeenCalledTimes(1));
      const retry = shareRemovals.failed.mock.calls[0]![0].retry as () => void;
      retry();
      await waitFor(() => expect(bridgeMock.revokeRelayShareLink).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(shareRemovals.removed).toHaveBeenCalledTimes(1));
    });
  });
});
