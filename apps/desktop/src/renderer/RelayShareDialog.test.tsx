// @vitest-environment jsdom
import { deferred as controllable } from "../testing/deferred";
import type {
  RelayShareLinkRow,
  ListRelayShareDiscussionResult as DiscussionPage,
  PollRelayShareDiscussionActivityResult as DiscussionActivity,
  RelayShareDiscussionMessage,
  RelayShareGrantedRow,
} from "../ipc/bridgeContract";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";

import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  RelayShareDialog as ProductionRelayShareDialog,
  type RelayShareTarget,
} from "./RelayShareDialog";
import { Overlay } from "./Overlay";
import { ShellErrorReporter, type ReportShellFailure } from "./shell/useShellError";
import type { AccessContext, AccessFacts } from "./workbench/accessReason";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

function accessContextFor(cloud: AccessFacts["cloud"]): AccessContext {
  return {
    facts: { cloud, shareView: false },
    openSyncSettings: vi.fn(),
    connect: vi.fn(),
    signIn: vi.fn(),
  };
}
const SYNCED: AccessFacts["cloud"] = {
  connected: true,
  workspaceSynced: true,
  workspaceSyncConnected: true,
};
const CAN_SHARE = accessContextFor(SYNCED);

type DialogProps = ComponentProps<typeof ProductionRelayShareDialog>;
function RelayShareDialog(
  props: Omit<DialogProps, "accessContext" | "server"> &
    Partial<Pick<DialogProps, "accessContext" | "server">>,
) {
  // The shell shows the dialog inside its workspace session.
  return (
    <WorkspaceSessionProvider workspaceId={props.workspaceId}>
      <ProductionRelayShareDialog accessContext={CAN_SHARE} server={null} {...props} />
    </WorkspaceSessionProvider>
  );
}

const PLAN: RelayShareTarget = { kind: "paths", paths: ["docs/plan.md"] };
const PRINT_FAIR: Extract<RelayShareTarget, { kind: "paths" }> = {
  kind: "paths",
  paths: ["canvas-11111111-2222-4333-8444-555555555555"],
  label: "Print fair",
  canvas: { id: "11111111-2222-4333-8444-555555555555" },
};
const SHARE_CODE = "dohc-share:share-1:http://relay.test";
const LINK_URL = "https://relay.test/share/link-secret";
const LINK_URL_A = "https://relay.test/share/link-secret-a";
const LINK_URL_B = "https://relay.test/share/link-secret-b";

type ReadableLink = Extract<
  RelayShareLinkRow,
  { selector: { paths: string[]; versionId: string | null } }
>;
type DamagedLink = Extract<RelayShareLinkRow, { damaged: true }>;

type ReadableGrantedRow = Extract<
  RelayShareGrantedRow,
  { selector: { paths: string[]; versionId: string | null } }
>;

const CREATED_MS = Date.UTC(2026, 0, 2, 3, 4);

function readableLink(grantId: string, overrides: Partial<ReadableLink> = {}): ReadableLink {
  return {
    shareId: `share-${grantId}`,
    grantId,
    generation: 1,
    status: "active",
    createdAtMs: CREATED_MS,
    revokedAtMs: null,
    lastUsedAtMs: null,
    url: null,
    urlIssuedAtMs: CREATED_MS,
    dependents: [],
    selector: { paths: ["docs/plan.md"], versionId: null },
    access: "view",
    ...overrides,
  };
}

function damagedLink(grantId: string, overrides: Partial<DamagedLink> = {}): DamagedLink {
  return {
    shareId: `share-${grantId}`,
    grantId,
    generation: 1,
    status: "active",
    createdAtMs: CREATED_MS,
    revokedAtMs: null,
    lastUsedAtMs: null,
    url: null,
    urlIssuedAtMs: CREATED_MS,
    dependents: [],
    selector: null,
    access: "unknown",
    damaged: true,
    ...overrides,
  };
}

function linkResult(url: string) {
  return { shareId: "share-link-1", grantId: "grant-link-1", url };
}

function namedComment(
  messageId: string,
  body: string,
  displayName = "Owner Name",
): RelayShareDiscussionMessage {
  return {
    messageId,
    createdAtMs: CREATED_MS,
    deleted: false,
    body,
    author: { kind: "named", displayName },
  };
}

function linkComment(
  messageId: string,
  body: string,
  displayName: string,
): RelayShareDiscussionMessage {
  return {
    messageId,
    createdAtMs: CREATED_MS,
    deleted: false,
    body,
    author: {
      kind: "link",
      displayName,
      unverified: true,
    },
    moderation: {
      linkGrantId: "link-grant-1",
      linkPrincipalId: "principal-1",
      blocked: false,
    },
  };
}

function discussionPage(
  messages: RelayShareDiscussionMessage[] = [],
  overrides: Partial<DiscussionPage> = {},
): DiscussionPage {
  return {
    activityRevision: 1,
    linkCommentsPaused: false,
    messages,
    nextCursor: null,
    ...overrides,
  };
}

function discussionActivity(
  revision: number,
  overrides: Partial<DiscussionActivity> = {},
): DiscussionActivity {
  return {
    latestRevision: revision,
    cursorRevision: revision,
    hasMore: false,
    messages: [],
    principals: [],
    linkCommentsPaused: false,
    ...overrides,
  };
}

function independentGrant(
  grantId: string,
  overrides: Partial<ReadableGrantedRow> = {},
): ReadableGrantedRow {
  return {
    shareId: "share-1",
    workspaceId: "ws-1",
    recipientUserId: `user-${grantId}`,
    recipientEmail: `${grantId}@example.test`,
    grantId,
    generation: 2,
    createdAtMs: CREATED_MS,
    revokedAtMs: null,
    shareCode: `dohc-share:${grantId}`,
    selector: { paths: ["docs/plan.md"], versionId: null },
    access: "comment",
    ...overrides,
  };
}

const UNDO = { undoId: "undo-1", expiresAtMs: CREATED_MS + 600_000 };

function sharingAccess(rows: unknown[]) {
  return {
    ref: null,
    rows,
    visibility: "visible",
    coverage: { kind: "granted", complete: true, observation: "interval" },
    unknownReason: null,
    checkedAtMs: CREATED_MS,
    freshness: "fresh",
    nextCursor: null,
  };
}

function invitedRow(
  grantId: string,
  recipientEmail: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    kind: "share",
    shareId: `share-${grantId}`,
    grantId,
    via: "named",
    granterUserId: "owner-1",
    granterEmail: "owner@dohc.test",
    recipientUserId: `user-${grantId}`,
    recipientEmail,
    subjectName: null,
    sharerName: null,
    selector: { paths: ["docs/plan.md"], versionId: null },
    access: "view",
    status: "active",
    generation: 1,
    ...overrides,
  };
}

const bridgeMock = {
  openExternalUrl: vi.fn(),
  publishOwnerApp: vi.fn(),
  cloudStatus: vi.fn(),
  cloudLoginStart: vi.fn(),
  cloudEnableSync: vi.fn(),
  getUpdateState: vi.fn(),
  onUpdateState: vi.fn(),
  automationShareImpact: vi.fn(),
  createRelayShare: vi.fn(),
  resendRelayShareInvitation: vi.fn(),
  createRelayShareLink: vi.fn(),
  listRelayShareLinks: vi.fn(),
  retuneRelayShareLink: vi.fn(),
  rotateRelayShareLink: vi.fn(),
  listRelayShareLinkAgents: vi.fn(),
  listRelayShares: vi.fn(),
  requestAccessRefresh: vi.fn(),
  listSharingAccess: vi.fn(),
  listWorkspaceVersions: vi.fn(),
  getShareCopyDetails: vi.fn(),
  retuneRelayShareGrant: vi.fn(),
  listRelayShareDiscussion: vi.fn(),
  pollRelayShareDiscussionActivity: vi.fn(),
  cancelRelayShareDiscussionActivity: vi.fn(),
  appendRelayShareDiscussion: vi.fn(),
  revokeRelayShareLink: vi.fn(),
  revokeRelayShareGrant: vi.fn(),
  revokeRelayShare: vi.fn(),
  listSites: vi.fn(),
  readWorkspaceText: vi.fn(),
  onWorkspaceActivity: vi.fn(),
  listChatChannels: vi.fn(),
};

vi.mock("./bridge", () => ({
  bridge: () => ({
    ...bridgeMock,
    listRelayShareLinks: async (...args: unknown[]) => ({
      supportedLinkAccess: ["view", "comment"],
      independentGrants: [],
      ...(await bridgeMock.listRelayShareLinks(...args)),
    }),
  }),
}));

// What the files section is told changes when who has the canvas does.
const canvasFiles = vi.hoisted(() => ({ revision: "" }));
vi.mock("./canvas/CanvasShareFiles", async (original) => ({
  ...(await original<typeof import("./canvas/CanvasShareFiles")>()),
  CanvasShareFiles: ({ revision }: { revision: string }) => {
    canvasFiles.revision = revision;
    return null;
  },
}));

// A canvas's widgets, for a test that places some. Otherwise the real store reads the bridge.
const placed = vi.hoisted(() => ({ sources: null as Map<string, unknown> | null }));
vi.mock("./canvas/canvasStore", async (original) => {
  const store = await original<typeof import("./canvas/canvasStore")>();
  return {
    ...store,
    readLayout: async (...args: Parameters<typeof store.readLayout>) =>
      placed.sources === null
        ? store.readLayout(...args)
        : {
            hash: "h",
            layout: {
              cards: [...placed.sources.keys()].map((reference) => ({ id: reference, reference })),
            },
          },
    resolveCardsReporting: async (...args: Parameters<typeof store.resolveCardsReporting>) =>
      placed.sources === null
        ? store.resolveCardsReporting(...args)
        : { sources: placed.sources, unread: new Set(), missed: false },
    readRoomWire: async (...args: Parameters<typeof store.readRoomWire>) =>
      placed.sources === null ? store.readRoomWire(...args) : "room",
  };
});

let writeText: MockInstance<(text: string) => Promise<void>>;

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.automationShareImpact.mockResolvedValue({ stops: [] });
  bridgeMock.listSites.mockResolvedValue({ sites: [] });
  bridgeMock.readWorkspaceText.mockRejectedValue(new Error("missing"));
  bridgeMock.createRelayShare.mockResolvedValue({
    shareId: "share-1",
    grantId: "grant-1",
    shareCode: SHARE_CODE,
    recipientEmail: "friend@dohc.test",
  });
  bridgeMock.createRelayShareLink.mockResolvedValue(linkResult(LINK_URL));
  bridgeMock.listRelayShareLinks.mockResolvedValue({ links: [] });
  bridgeMock.retuneRelayShareLink.mockResolvedValue({ outcome: "narrowed" });
  bridgeMock.rotateRelayShareLink.mockResolvedValue({
    outcome: "rotated",
    url: LINK_URL_B,
  });
  bridgeMock.listRelayShareLinkAgents.mockResolvedValue({ agents: [], nextCursor: null });
  bridgeMock.listRelayShares.mockResolvedValue({ granted: [], received: [] });
  bridgeMock.requestAccessRefresh.mockResolvedValue({ status: "requested" });
  bridgeMock.listSharingAccess.mockResolvedValue(sharingAccess([]));
  bridgeMock.listRelayShareDiscussion.mockResolvedValue(discussionPage());
  bridgeMock.pollRelayShareDiscussionActivity.mockImplementation(() => new Promise(() => {}));
  bridgeMock.cancelRelayShareDiscussionActivity.mockResolvedValue(undefined);
  bridgeMock.appendRelayShareDiscussion.mockResolvedValue({
    message: namedComment("appended-1", "Posted comment"),
  });
  bridgeMock.revokeRelayShareGrant.mockResolvedValue({
    grantId: "independent-1",
    access: "comment",
    generation: 3,
    status: "revoked",
    revokedAtMs: CREATED_MS + 1,
    parentGrantId: null,
    undo: UNDO,
  });
  // user-event's clipboard stub: every setup() in this file reuses it.
  userEvent.setup();
  writeText = vi.spyOn(navigator.clipboard, "writeText");
});

afterEach(() => {
  cleanup();
});

type User = ReturnType<typeof userEvent.setup>;

type AccessWords = "Can view" | "Can comment" | "Can edit";

// Everything about a link but Copy link sits on its page. Every link but the
// first is listed once "more links" opens.
async function openLinkPage(user: User, grantId: string) {
  const back = screen.queryByTestId("share-link-back");
  if (back) await user.click(back);
  const id = `share-link-settings-${grantId}`;
  await waitFor(() =>
    expect(screen.queryByTestId(id) ?? screen.queryByTestId("share-links-more")).not.toBeNull(),
  );
  if (!screen.queryByTestId(id)) await user.click(screen.getByTestId("share-links-more"));
  await user.click(await screen.findByTestId(id));
  return screen.findByTestId("share-link-page");
}

async function menuItems(user: User, trigger: HTMLElement) {
  await user.click(trigger);
  const names = screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent);
  await user.click(trigger);
  expect(screen.queryByRole("menu", { hidden: true })).toBeNull();
  return names;
}

async function chooseItem(user: User, trigger: HTMLElement, name: string) {
  await user.click(trigger);
  await user.click(await screen.findByRole("menuitem", { name, hidden: true }));
}

// From an open link page.
const openSeparateLink = (user: User) =>
  chooseItem(user, screen.getByTestId("share-link-new-menu"), "With its own comments");

async function chooseLinkAccess(user: User, scope: HTMLElement, name: AccessWords) {
  await user.click(within(scope).getByRole("button", { name: /: Can (view|comment|edit)$/ }));
  await user.click(await screen.findByRole("menuitemradio", { name, hidden: true }));
}

async function toggleComments(user: User, page: HTMLElement) {
  await user.click(within(page).getByRole("button", { name: /^(Show|Hide) comments$/ }));
}

async function openOwnerComments(user: User, grantId: string) {
  const page = await openLinkPage(user, grantId);
  await toggleComments(user, page);
  return page;
}

async function copiedLink(user: User) {
  writeText.mockClear();
  await user.click(screen.getAllByTestId("share-link-copy")[0]!);
  // Copy link checks with the server first.
  await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
  return writeText.mock.calls[0]![0];
}

// A person's other actions sit in their row's one menu, under the levels.
async function choosePersonOption(user: User, row: HTMLElement, name: string) {
  await user.click(
    within(row).getByRole("button", { name: /(: Can (view|comment|edit)$|^Options for )/ }),
  );
  await user.click(await screen.findByRole("menuitem", { name, hidden: true }));
}

describe("RelayShareDialog", () => {
  it("names an existing whole-version share from its own workspace", async () => {
    const late = controllable<{ versions: { id: string; name: string }[] }>();
    bridgeMock.listWorkspaceVersions
      .mockReturnValueOnce(late.promise)
      .mockResolvedValue({ versions: [{ id: "v1", name: "Print draft" }] });
    const dialog = (workspaceId: string) => (
      <RelayShareDialog
        workspaceId={workspaceId}
        target={{ kind: "version", versionId: "v1" }}
        onClose={() => {}}
      />
    );
    const view = render(dialog("ws-1"));
    view.rerender(dialog("ws-2"));
    const title = 'Share version "Print draft"';
    await screen.findByRole("heading", { name: title });
    await act(async () => late.resolve({ versions: [{ id: "v1", name: "First workspace" }] }));
    expect(screen.getByRole("heading", { name: title })).toBeTruthy();
    expect(bridgeMock.listWorkspaceVersions.mock.calls).toEqual([
      [{ workspaceId: "ws-1" }],
      [{ workspaceId: "ws-2" }],
    ]);
  });

  it("keeps a supplied version name and falls back to Main when a later lookup fails", async () => {
    bridgeMock.listWorkspaceVersions.mockRejectedValueOnce(new Error("Not available"));
    const dialog = (versionName?: string) => (
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "main", versionName }}
        onClose={() => {}}
      />
    );
    const view = render(dialog("Published"));
    expect(screen.getByRole("heading", { name: 'Share version "Published"' })).toBeTruthy();
    expect(bridgeMock.listWorkspaceVersions).not.toHaveBeenCalled();
    view.rerender(dialog());
    await waitFor(() => expect(bridgeMock.listWorkspaceVersions).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("heading", { name: 'Share version "Main"' })).toBeTruthy();
  });

  it("warns before an Edit link that would stop automations, naming anyone who opens it, and makes it on the second Create", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("kept", { selector: { paths: ["Trip"], versionId: null } })],
      supportedLinkAccess: ["view", "comment", "edit"],
    });
    bridgeMock.automationShareImpact.mockResolvedValue({
      stops: [
        {
          automationId: "collection:Trip#spend",
          automationName: "Spend",
          collectionPath: "Trip",
          target: "Budget",
          action: "change",
        },
      ],
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="physical-ws-1"
        target={{ kind: "paths", paths: ["Trip"] }}
        onClose={() => {}}
      />,
    );
    const page = await openLinkPage(user, "kept");
    await openSeparateLink(user);
    await chooseLinkAccess(user, screen.getByTestId("share-link-draft"), "Can edit");
    const create = screen.getByTestId("share-link-draft-create");
    await user.click(create);

    expect(bridgeMock.automationShareImpact).toHaveBeenCalledWith({
      workspaceId: "physical-ws-1",
      recipientEmail: null,
      paths: ["Trip"],
      access: "edit",
    });
    expect(bridgeMock.createRelayShareLink).not.toHaveBeenCalled();
    expect((await screen.findByTestId("share-automation-warning")).textContent).toBe(
      'This share stops the automation "Spend" in Trip because anyone who opens this link cannot edit Budget.',
    );
    expect(create.textContent).toBe("Create link anyway");
    await user.click(create);
    expect(bridgeMock.createRelayShareLink).toHaveBeenCalledWith({
      workspaceId: "physical-ws-1",
      paths: ["Trip"],
      access: "edit",
    });
    expect(bridgeMock.automationShareImpact).toHaveBeenCalledTimes(1);

    // Raising a link already out there says the same before it asks.
    expect(page.isConnected).toBe(false);
    await chooseLinkAccess(user, await openLinkPage(user, "kept"), "Can edit");
    const confirmation = await screen.findByTestId("share-link-confirmation");
    expect(within(confirmation).getByTestId("share-automation-warning").textContent).toContain(
      '"Spend" in Trip',
    );
    expect(bridgeMock.retuneRelayShareLink).not.toHaveBeenCalled();
  });

  it("offers device sign-in in the same canvas and leaves upload and grants to separate actions", async () => {
    bridgeMock.cloudStatus.mockResolvedValue({ connected: false });
    bridgeMock.getUpdateState.mockResolvedValue({ status: "idle" });
    bridgeMock.onUpdateState.mockReturnValue(() => undefined);
    bridgeMock.cloudLoginStart.mockResolvedValue({
      userCode: "ABCD",
      attempt: 3,
      verificationUri: "https://drive.dohc.computer/device",
    });
    const start = vi.fn();
    const close = vi.fn();
    const context = accessContextFor({
      ...SYNCED,
      workspaceSynced: false,
      workspaceSyncConnected: false,
    });
    const sheet = (connected: boolean) => (
      <RelayShareDialog
        workspaceId="physical-ws-1"
        target={PRINT_FAIR}
        onClose={close}
        onStartSetup={start}
        onConnected={vi.fn()}
        accessContext={
          connected
            ? context
            : accessContextFor({
                connected: false,
                workspaceSynced: false,
                workspaceSyncConnected: false,
              })
        }
      />
    );
    const user = userEvent.setup();
    const view = render(sheet(false));
    await user.click(await screen.findByTestId("cloud-drive-connect"));
    expect((await screen.findByTestId("cloud-user-code")).textContent).toBe("ABCD");
    expect(bridgeMock.openExternalUrl).toHaveBeenCalledWith({
      url: "https://drive.dohc.computer/device",
    });
    expect(screen.getByRole("heading", { name: "Share Print fair" })).toBeTruthy();
    view.rerender(sheet(true));
    const uploads = screen.getByTestId("share-setup").textContent;
    expect(uploads).toContain("whole home");
    expect(uploads).toContain("Every canvas, Room and file, with History");
    // This consequence shows without opening What uploads.
    expect(screen.getByText(/Lists stay there even if you turn sync off/).closest("details")).toBe(
      null,
    );
    expect(uploads).toContain("get only this canvas");
    await user.click(screen.getByRole("button", { name: "Set up sync" }));
    expect(start).toHaveBeenCalledOnce();
    expect(context.openSyncSettings).not.toHaveBeenCalled();
    expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
  });

  it("only promises access to an app’s Document Collection for an ordinary folder", async () => {
    bridgeMock.onWorkspaceActivity.mockReturnValue(() => undefined);
    const id = "11111111-2222-4333-8444-555555555555";
    const folder = "canvas-" + id;
    bridgeMock.listSites.mockResolvedValue({
      sites: [folder, "Trip"].map((root) => ({
        root: root + "/Shop",
        authority: { kind: "workspace" },
        declaredCollections: { collectionPaths: [root + "/Prices"], datasetPaths: [] },
      })),
    });
    const dialog = (target: RelayShareTarget) => (
      <RelayShareDialog workspaceId="physical-ws-1" target={target} onClose={() => {}} />
    );
    const view = render(dialog({ kind: "paths", paths: ["Trip"] }));
    expect((await screen.findByTestId("share-app-notice")).textContent).toContain(
      "Recipients can read the records",
    );
    view.rerender(dialog({ kind: "paths", paths: [folder], label: "Fair", canvas: { id } }));
    await screen.findByTestId("canvas-share-lists-failed");
    expect(screen.queryByTestId("share-app-notice")).toBeNull();
    expect(bridgeMock.listSites).toHaveBeenCalledOnce();
  });

  it("says what a canvas link shares, and only for a canvas", async () => {
    bridgeMock.onWorkspaceActivity.mockReturnValue(() => undefined);
    const user = userEvent.setup();
    const linkTo = (target: RelayShareTarget & { kind: "paths" }) => {
      bridgeMock.listRelayShareLinks.mockResolvedValue({
        links: [readableLink("link", { selector: { paths: target.paths, versionId: null } })],
      });
      return render(<RelayShareDialog workspaceId="ws-1" target={target} onClose={() => {}} />);
    };
    const view = linkTo(PRINT_FAIR as RelayShareTarget & { kind: "paths" });
    await openLinkPage(user, "link");
    const terms = screen.getByTestId("canvas-share-link-terms");
    expect(terms.textContent).toBe("Files only");
    expect(terms.title).toBe("Files and layout. The Room and lists stay out.");
    view.unmount();
    linkTo({ kind: "paths", paths: ["Trip"] });
    await openLinkPage(user, "link");
    expect(screen.queryByTestId("canvas-share-link-terms")).toBeNull();
  });

  it("copies nothing when a fresh read says the link was reset or ended since Share opened", async () => {
    const kept = readableLink("kept-link", { url: LINK_URL_A });
    const reset = { ...kept, url: LINK_URL_B, urlIssuedAtMs: CREATED_MS + 1 };
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [kept] })
      .mockResolvedValueOnce({ links: [reset] })
      .mockResolvedValueOnce({ links: [reset] })
      .mockResolvedValue({
        links: [{ ...reset, status: "revoked", revokedAtMs: CREATED_MS + 2, url: null }],
      });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    const copyLink = async () =>
      user.click(
        within(await screen.findByTestId("share-link-row-kept-link")).getByTestId(
          "share-link-copy",
        ),
      );

    await copyLink();
    expect(
      await screen.findByText("This link was reset since Share opened. Copy the new link."),
    ).toBeTruthy();
    expect(writeText).not.toHaveBeenCalled();

    await copyLink();
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(LINK_URL_B));
    expect(screen.queryByRole("alert")).toBeNull();

    await copyLink();
    expect(await screen.findByText("This link has ended since Share opened.")).toBeTruthy();
    expect(writeText).toHaveBeenCalledOnce();
  });

  it("copies the address an agent signs in with from the link's page, and never shows it", async () => {
    const secret = "A".repeat(43);
    const shareLink = `https://share.dohc.test/s/#${secret}`;
    const agentAddress = `https://share.dohc.test/mcp/s/${secret}`;
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("grant-link-1", { url: shareLink })],
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    const page = await openLinkPage(user, "grant-link-1");
    const connect = within(page).getByTestId("share-link-agents-menu");
    expect(await menuItems(user, connect)).toEqual([
      "Copy agent address",
      "Copy message for Grok Bot",
      "Copy commands for Claude Code",
      "Copy commands for Codex",
      "Copy link ID",
    ]);
    expect(writeText).not.toHaveBeenCalled();

    await chooseItem(user, connect, "Copy agent address");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(agentAddress);
    await waitFor(() => expect(page.textContent).toContain("Copied for an agent"));
    expect(document.activeElement).toBe(connect);
    expect(document.body.textContent).not.toContain(agentAddress);

    await chooseItem(user, connect, "Copy commands for Codex");
    expect(writeText).toHaveBeenLastCalledWith(`codex mcp add dohc-share --url ${agentAddress}
codex mcp login dohc-share`);
    expect(document.body.textContent).not.toContain(agentAddress);

    await chooseItem(user, connect, "Copy link ID");
    expect(writeText).toHaveBeenLastCalledWith("grant-link-1");
    await waitFor(() => expect(page.textContent).toContain("Copied link ID"));
  });

  it("never copies a link that Reset link retired when Try again comes later", async () => {
    let row = readableLink("grant-link-1", { shareId: "share-link-1", url: LINK_URL });
    bridgeMock.listRelayShareLinks.mockImplementation(async () => ({ links: [row] }));
    bridgeMock.rotateRelayShareLink.mockImplementationOnce(async () => {
      row = { ...row, url: LINK_URL_B };
      return { outcome: "rotated", url: LINK_URL_B };
    });
    const report = vi.fn<ReportShellFailure>();
    const user = userEvent.setup();
    writeText
      .mockRejectedValueOnce(new Error("Document is not focused."))
      .mockRejectedValueOnce(new Error("Document is not focused."));
    render(
      <ShellErrorReporter.Provider value={report}>
        <RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />
      </ShellErrorReporter.Provider>,
    );
    await openLinkPage(user, "grant-link-1");
    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-draft-create"));
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    await user.click(screen.getByRole("button", { name: "Copy link" }));
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
    for (const [failure] of report.mock.calls)
      expect(failure).toEqual({
        message: "dohc could not copy the share link. Document is not focused.",
        cause: expect.anything(),
        retry: expect.any(Function),
      });
    expect(writeText.mock.calls).toEqual([[LINK_URL], [LINK_URL]]);
    const retries = report.mock.calls.map(([failure]) => failure.retry!);

    const page = await openLinkPage(user, "grant-link-1");
    await user.click(within(page).getByRole("button", { name: "Reset" }));
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Reset link",
      }),
    );
    // The sheet is back, on the new link's Copy link.
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Copy link"));
    expect(screen.queryByTestId("share-link-page")).toBeNull();
    expect(await copiedLink(user)).toBe(LINK_URL_B);

    writeText.mockClear();
    await act(async () => retries[1]!());
    expect(writeText).not.toHaveBeenCalled();
    expect(report).toHaveBeenLastCalledWith({
      message:
        "dohc could not copy the share link. Document is not focused. Open Share to copy it again.",
      cause: expect.anything(),
      retry: null,
    });
    await act(async () => retries[0]!());
    expect(writeText).not.toHaveBeenCalledWith(LINK_URL);
  });

  it("offers another link with the same comments only when the matching share still has an active grant", async () => {
    const revokedAtMs = CREATED_MS + 1;
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("ended-link", {
          shareId: "share-ended",
          status: "revoked",
          revokedAtMs,
        }),
        readableLink("named-link", {
          shareId: "share-named",
          status: "revoked",
          revokedAtMs,
        }),
        readableLink("pending-link", {
          shareId: "share-pending",
          status: "revoked",
          revokedAtMs,
        }),
        readableLink("other-share-link", {
          shareId: "share-other-evidence",
          status: "revoked",
          revokedAtMs,
        }),
        readableLink("damaged-history", {
          shareId: "share-damaged",
          status: "revoked",
          revokedAtMs,
        }),
        damagedLink("damaged-active", { shareId: "share-damaged" }),
      ],
      independentGrants: [
        independentGrant("named-root", { shareId: "share-named" }),
        independentGrant("pending-root", {
          shareId: "share-pending",
          recipientUserId: null,
          recipientEmail: "pending@example.test",
        }),
        independentGrant("other-root", { shareId: "share-unrelated" }),
      ],
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const create = (await screen.findByTestId("share-link-create")) as HTMLButtonElement;
    // No link works, so a new one is offered at once.
    expect(create.disabled).toBe(false);
    await user.click(screen.getByTestId("share-links-more"));
    for (const grantId of ["ended-link", "other-share-link", "damaged-history"])
      expect(screen.queryByTestId(`share-link-row-${grantId}`)).toBeNull();

    const newLinks = () => menuItems(user, screen.getByTestId("share-link-new-menu"));
    const damaged = await openLinkPage(user, "damaged-active");
    expect(await newLinks()).toEqual(["With the same comments"]);
    expect(within(damaged).getByRole("button", { name: "End link" })).toBeTruthy();
    // A share whose links all ended keeps its comments and takes another link.
    for (const grantId of ["pending-link", "named-link"]) {
      const page = await openLinkPage(user, grantId);
      expect(await newLinks()).toEqual(["With the same comments"]);
      expect(within(page).queryByRole("button", { name: "End link" })).toBeNull();
    }
    const named = screen.getByTestId("share-link-page");

    await toggleComments(user, named);
    await user.click(screen.getByTestId("share-link-back"));
    const namedGrant = await screen.findByTestId("share-independent-named-root");
    expect(
      within(namedGrant).getByRole("button", { name: /: Can (view|comment|edit)$/ }),
    ).toBeTruthy();
    expect(screen.queryByTestId("share-independent-pending-root")).toBeNull();
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();
  });

  it("replaces the URL on widening and preserves it on narrowing", async () => {
    const viewRow = readableLink("retune-link", {
      shareId: "share-retune",
      access: "view",
    });
    const commentRow = readableLink("retune-link", {
      shareId: "share-retune",
      access: "comment",
      url: LINK_URL_B,
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [viewRow] })
      .mockResolvedValueOnce({ links: [viewRow] })
      .mockResolvedValue({ links: [commentRow] });
    bridgeMock.createRelayShareLink.mockResolvedValueOnce(linkResult(LINK_URL_A));
    bridgeMock.retuneRelayShareLink
      .mockResolvedValueOnce({ outcome: "widened", url: LINK_URL_B })
      .mockResolvedValueOnce({ outcome: "narrowed" });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    await openLinkPage(user, "retune-link");
    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-draft-create"));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(LINK_URL_A));
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });

    await chooseLinkAccess(user, await openLinkPage(user, "retune-link"), "Can comment");
    let confirmation = screen.getByTestId("share-link-confirmation");
    await user.click(within(confirmation).getByRole("button", { name: "Turn on comments" }));
    await waitFor(() => expect(screen.queryByTestId("share-link-page")).toBeNull());
    expect(bridgeMock.retuneRelayShareLink).toHaveBeenNthCalledWith(1, {
      workspaceId: "ws-1",
      shareId: "share-retune",
      grantId: "retune-link",
      access: "comment",
      expectedDependentGrantIds: [],
    });
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(3);
    });
    expect(await copiedLink(user)).toBe(LINK_URL_B);
    bridgeMock.listRelayShareLinks.mockResolvedValue({ links: [{ ...viewRow, url: LINK_URL_B }] });

    await chooseLinkAccess(user, await openLinkPage(user, "retune-link"), "Can view");
    confirmation = screen.getByTestId("share-link-confirmation");
    await user.click(within(confirmation).getByRole("button", { name: "Turn off comments" }));
    await vi.waitFor(() => {
      expect(bridgeMock.retuneRelayShareLink).toHaveBeenCalledTimes(2);
    });
    await user.click(await screen.findByTestId("share-link-back"));
    expect(await copiedLink(user)).toBe(LINK_URL_B);
    expect(bridgeMock.retuneRelayShareLink).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-retune",
      grantId: "retune-link",
      access: "view",
      expectedDependentGrantIds: [],
    });
  });

  it("keeps hostile author names and comment bodies inert", async () => {
    const hostileName = `<img src=x onerror=alert(1)> javascript: data: \u202e%3C`;
    const hostileBody = `<script>bad()</script> [open](javascript:alert(1)) data:text/html,%3Csvg%3E`;
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion.mockResolvedValue(
      discussionPage([
        namedComment("hostile-named", hostileBody, hostileName),
        linkComment("hostile-link", "**literal Markdown**", `Link ${hostileName}`),
      ]),
    );
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    const group = await openOwnerComments(user, "link-1");

    expect(await within(group).findByText(hostileBody)).toBeTruthy();
    expect(within(group).getByText(hostileName)).toBeTruthy();
    expect(within(group).getByText("**literal Markdown**")).toBeTruthy();
    // The card carries its own icons; the comments carry no markup at all.
    const comments = group.querySelectorAll("[data-comment-message-id]");
    expect(comments).toHaveLength(2);
    for (const comment of comments) {
      expect(comment.querySelector("a, img, script, svg, [href]")).toBeNull();
    }
  });

  it.each([
    ["2,001 characters", "2,000 characters", "😀".repeat(1_999) + "ab"],
    ["8,001 bytes", "8,000 bytes", "\u1100\u1161\u11a8".repeat(889)],
  ])("explains the comment limit for a draft of %s", async (used, limit, draft) => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    const group = await openOwnerComments(user, "link-1");
    const box = within(group).getByRole("textbox", { name: "Add a comment" });
    const post = within(group).getByRole<HTMLButtonElement>("button", { name: "Post" });
    await user.click(box);
    await user.paste(draft);
    const error = within(group).getByRole("alert");
    expect(box.getAttribute("aria-describedby")).toBe(error.id);
    expect(error.textContent).toContain(used);
    expect(error.textContent).toContain(limit);
    expect(post.disabled).toBe(true);
    await user.keyboard("{Backspace}");
    expect(within(group).queryByRole("alert")).toBeNull();
    expect(post.disabled).toBe(false);
  });

  it.each(["succeeds", "fails"])("keeps a hidden post's result when it %s", async (outcome) => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    const result = controllable<{ message: ReturnType<typeof namedComment> }>();
    bridgeMock.appendRelayShareDiscussion.mockReturnValueOnce(result.promise);
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    const group = await openOwnerComments(user, "link-1");
    const box = () =>
      within(group).getByRole<HTMLTextAreaElement>("textbox", { name: "Add a comment" });
    await user.type(box(), "Posted comment");
    await user.click(within(group).getByRole("button", { name: "Post" }));
    await toggleComments(user, group);
    const message = namedComment("appended-1", "Posted comment");
    await act(async () => {
      if (outcome === "succeeds") {
        bridgeMock.listRelayShareDiscussion.mockResolvedValue(discussionPage([message]));
        result.resolve({ message });
      } else result.reject(new Error("offline"));
    });
    await toggleComments(user, group);
    if (outcome === "succeeds") {
      expect(box().value).toBe("");
      await within(group).findByText("Posted comment");
    } else {
      expect(box().value).toBe("Posted comment");
      await user.click(await within(group).findByRole("button", { name: "Try again" }));
      expect(bridgeMock.appendRelayShareDiscussion.mock.calls[1]![0]).toEqual(
        bridgeMock.appendRelayShareDiscussion.mock.calls[0]![0],
      );
    }
  });

  it.each(["loading", "polling"])("resumes a %s discussion when sharing returns", async (phase) => {
    const firstPage = controllable<DiscussionPage>();
    if (phase === "loading")
      bridgeMock.listRelayShareDiscussion.mockReturnValueOnce(firstPage.promise);
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    const dialog = (accessContext: AccessContext) => (
      <RelayShareDialog
        workspaceId="ws-1"
        target={PLAN}
        onClose={() => {}}
        accessContext={accessContext}
      />
    );
    const user = userEvent.setup();
    const view = render(dialog(CAN_SHARE));
    const group = await openOwnerComments(user, "link-1");
    await user.type(within(group).getByRole("textbox", { name: "Add a comment" }), "Draft");
    const initialPolls = phase === "loading" ? 0 : 1;
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(initialPolls);
    view.rerender(
      dialog(
        accessContextFor({
          connected: false,
          workspaceSynced: false,
          workspaceSyncConnected: false,
        }),
      ),
    );
    expect(screen.queryByTestId("share-comments-share-1")).toBeNull();
    bridgeMock.listRelayShareDiscussion.mockResolvedValue(
      discussionPage([namedComment("added", "While away")], { activityRevision: 20 }),
    );
    view.rerender(dialog(CAN_SHARE));
    await screen.findByText("While away");
    if (phase === "loading") {
      await act(async () => firstPage.resolve(discussionPage([])));
      expect(screen.getByText("While away")).toBeTruthy();
    }
    expect(screen.queryByText("Loading comments…")).toBeNull();
    expect(screen.getByDisplayValue("Draft")).toBeTruthy();
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(initialPolls + 1);
  });

  it("keeps comments closed after undoing a link that ended during setup", async () => {
    const primary = readableLink("a");
    const other = readableLink("b");
    const active = { links: [primary, other] };
    bridgeMock.listRelayShareLinks.mockResolvedValue(active);
    const ending = controllable<{ outcome: "ended"; undo: typeof UNDO }>();
    bridgeMock.revokeRelayShareLink.mockReturnValueOnce(ending.promise);
    const removed = vi.fn();
    const dialog = (accessContext: AccessContext) => (
      <RelayShareDialog
        workspaceId="ws-1"
        target={PLAN}
        onClose={() => {}}
        accessContext={accessContext}
        shareRemovals={{ removed, failed: vi.fn(), agentDisconnected: vi.fn() }}
      />
    );
    const user = userEvent.setup();
    const view = render(dialog(CAN_SHARE));
    const group = await openOwnerComments(user, "b");
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledOnce();
    await user.click(within(group).getByRole("button", { name: "End link" }));
    await waitFor(() => expect(bridgeMock.revokeRelayShareLink).toHaveBeenCalledOnce());

    view.rerender(
      dialog(
        accessContextFor({ ...SYNCED, workspaceSyncConnected: false, workspaceSynced: false }),
      ),
    );
    expect(screen.getByTestId("share-setup")).toBeTruthy();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [primary, { ...other, status: "revoked", revokedAtMs: CREATED_MS + 1 }],
    });
    await act(async () => ending.resolve({ outcome: "ended", undo: UNDO }));
    view.rerender(dialog(CAN_SHARE));
    await waitFor(() => expect(screen.queryByTestId("share-link-page")).toBeNull());
    await waitFor(() => expect(screen.queryByTestId("share-links-more")).toBeNull());

    bridgeMock.listRelayShareLinks.mockResolvedValue(active);
    await act(async () => removed.mock.calls[0]![0].restored());
    await screen.findByTestId("share-links-more");
    const restored = await openLinkPage(user, "b");
    expect(within(restored).getByRole("button", { name: "Show comments" })).toBeTruthy();
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledOnce();
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledOnce();
  });

  it("keeps one share's discussion out of another's through deltas, history, cancellation, and a workspace switch", async () => {
    const activityCalls: Array<{
      payload: {
        workspaceId: string;
        shareId: string;
        since: number;
        hold: number;
        limit: number;
        pollId: string;
      };
      deferred: ReturnType<typeof controllable<DiscussionActivity>>;
    }> = [];
    bridgeMock.pollRelayShareDiscussionActivity.mockImplementation((payload) => {
      const deferred = controllable<DiscussionActivity>();
      activityCalls.push({ payload, deferred });
      return deferred.promise;
    });
    const activityCall = async (shareId: string, index: number) => {
      await vi.waitFor(() => {
        expect(
          activityCalls.filter((call) => call.payload.shareId === shareId).length,
        ).toBeGreaterThan(index);
      });
      return activityCalls.filter((call) => call.payload.shareId === shareId)[index]!;
    };

    const aOlder = {
      ...namedComment("a-older", "A older"),
      createdAtMs: CREATED_MS + 10,
    };
    const aNewest = {
      ...namedComment("a-newest", "A newest"),
      createdAtMs: CREATED_MS + 20,
    };
    const bOnly = {
      ...namedComment("b-only", "B only"),
      createdAtMs: CREATED_MS + 15,
    };
    const external = {
      messageId: "a-external",
      createdAtMs: CREATED_MS + 30,
      deleted: false as const,
      body: "A external",
      author: {
        kind: "link" as const,
        displayName: "Link Visitor",
        unverified: true as const,
      },
      moderation: {
        linkGrantId: "link-grant-1",
        linkPrincipalId: "principal-a",
        blocked: false,
      },
    } satisfies RelayShareDiscussionMessage;
    const externalTombstone: RelayShareDiscussionMessage = {
      messageId: external.messageId,
      createdAtMs: external.createdAtMs,
      deleted: true,
      author: external.author,
      moderation: external.moderation,
    };
    const ancient = {
      ...namedComment("a-ancient", "A ancient"),
      createdAtMs: CREATED_MS,
    };
    const reopened = {
      ...namedComment("a-reopened", "A reopened"),
      createdAtMs: CREATED_MS + 40,
    };
    let initialReadsForA = 0;

    bridgeMock.listRelayShareLinks.mockImplementation(
      async ({ workspaceId }: { workspaceId: string }) => ({
        links:
          workspaceId === "ws-1"
            ? [
                readableLink("link-a", { shareId: "share-a" }),
                readableLink("link-b", { shareId: "share-b" }),
              ]
            : [readableLink("link-c", { shareId: "share-c" })],
      }),
    );
    bridgeMock.listRelayShareDiscussion.mockImplementation(
      async ({
        workspaceId,
        shareId,
        cursor,
      }: {
        workspaceId: string;
        shareId: string;
        cursor?: string;
      }) => {
        if (workspaceId === "ws-1" && shareId === "share-a" && cursor) {
          expect(cursor).toBe("older-a");
          return discussionPage([external, aOlder, ancient], {
            activityRevision: 12,
            linkCommentsPaused: true,
          });
        }
        if (workspaceId === "ws-1" && shareId === "share-a") {
          initialReadsForA += 1;
          return initialReadsForA === 1
            ? discussionPage([aNewest, aOlder], {
                activityRevision: 10,
                nextCursor: "older-a",
              })
            : discussionPage([reopened], { activityRevision: 30 });
        }
        if (workspaceId === "ws-1" && shareId === "share-b") {
          return discussionPage([bOnly], { activityRevision: 20 });
        }
        return discussionPage([], { activityRevision: 40 });
      },
    );

    const user = userEvent.setup();
    const view = render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    const groupB = await openOwnerComments(user, "link-b");
    expect(await within(groupB).findByText("B only")).toBeTruthy();
    const b0 = await activityCall("share-b", 0);
    const groupA = await openOwnerComments(user, "link-a");
    expect(await within(groupA).findByText("A older")).toBeTruthy();
    expect(within(groupA).getByText("A newest")).toBeTruthy();
    expect(within(groupA).queryByText("B only")).toBeNull();
    // Leaving a link's page stops its comments.
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: b0.payload.pollId,
    });
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-a",
      direction: "newest-first",
    });
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-b",
      direction: "newest-first",
    });

    const a0 = await activityCall("share-a", 0);
    expect(a0.payload).toMatchObject({
      workspaceId: "ws-1",
      shareId: "share-a",
      since: 10,
      hold: 30_000,
      limit: 100,
    });
    expect(b0.payload).toMatchObject({
      workspaceId: "ws-1",
      shareId: "share-b",
      since: 20,
      hold: 30_000,
      limit: 100,
    });
    expect(a0.payload.pollId).not.toBe(b0.payload.pollId);

    await act(async () => {
      a0.deferred.resolve(
        discussionActivity(12, {
          cursorRevision: 11,
          hasMore: true,
          messages: [external],
        }),
      );
    });
    expect(within(groupA).queryByText("A external")).not.toBeNull();

    const a1 = await activityCall("share-a", 1);
    expect(a1.payload).toMatchObject({ since: 11, hold: 0, limit: 100 });
    await act(async () => {
      a1.deferred.resolve(discussionActivity(12, { messages: [externalTombstone] }));
    });
    expect(await within(groupA).findByText("Comment deleted by the owner")).toBeTruthy();
    expect(within(groupA).queryByText("A external")).toBeNull();

    const a2 = await activityCall("share-a", 2);
    expect(a2.payload).toMatchObject({ since: 12, hold: 30_000, limit: 100 });
    await act(async () => {
      a2.deferred.resolve(
        discussionActivity(13, {
          principals: [{ principalId: "principal-a", blocked: true }],
          linkCommentsPaused: true,
        }),
      );
    });
    expect(await within(groupA).findByText("Paused")).toBeTruthy();
    expect(within(groupA).getByRole("button", { name: "Unblock" })).toBeTruthy();

    const a3 = await activityCall("share-a", 3);
    await act(async () => {
      a3.deferred.resolve(
        discussionActivity(14, {
          principals: [{ principalId: "principal-a", blocked: false }],
          linkCommentsPaused: false,
        }),
      );
    });
    await vi.waitFor(() => {
      expect(within(groupA).queryByText("Paused")).toBeNull();
    });
    expect(within(groupA).getByRole("button", { name: "Block" })).toBeTruthy();

    await user.click(within(groupA).getByRole("button", { name: "Show more comments" }));
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-a",
      direction: "newest-first",
      cursor: "older-a",
    });
    expect(await within(groupA).findByText("A ancient")).toBeTruthy();
    expect(within(groupA).queryByText("A external")).toBeNull();
    expect(within(groupA).queryByText("Paused")).toBeNull();
    expect(
      Array.from(
        groupA.querySelectorAll<HTMLElement>("[data-comment-message-id]"),
        (node) => node.dataset.commentMessageId,
      ),
    ).toEqual(["a-ancient", "a-older", "a-newest", "a-external"]);

    const a4 = await activityCall("share-a", 4);
    await toggleComments(user, groupA);
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: a4.payload.pollId,
    });
    await toggleComments(user, groupA);
    expect(await within(groupA).findByText("A reopened")).toBeTruthy();
    const a5 = await activityCall("share-a", 5);

    await act(async () => {
      a4.deferred.resolve(
        discussionActivity(15, {
          messages: [namedComment("late-after-collapse", "Late after collapse")],
        }),
      );
    });
    expect(within(groupA).queryByText("Late after collapse")).toBeNull();
    expect(within(groupA).getByText("A reopened")).toBeTruthy();

    view.rerender(<RelayShareDialog workspaceId="ws-2" target={PLAN} onClose={() => {}} />);
    expect(await screen.findByTestId("share-link-row-link-c")).toBeTruthy();
    expect(screen.queryByTestId("share-link-page")).toBeNull();
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: a5.payload.pollId,
    });

    await act(async () => {
      a5.deferred.resolve(
        discussionActivity(31, {
          messages: [namedComment("late-a", "Late old workspace A")],
        }),
      );
      b0.deferred.resolve(
        discussionActivity(21, {
          messages: [namedComment("late-b", "Late old workspace B")],
        }),
      );
    });
    expect(screen.queryByText("Late old workspace A")).toBeNull();
    expect(screen.queryByText("Late old workspace B")).toBeNull();
  });
});

describe("people and links on one surface", () => {
  it("does not suggest a mail cooldown when the request itself is refused", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ben", "ben@dohc.test")]),
    );
    const refusal = new Error("This share is no longer available.");
    bridgeMock.resendRelayShareInvitation.mockRejectedValueOnce(refusal);
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    const ben = await screen.findByTestId("share-invited-ben");
    await choosePersonOption(user, ben, "Resend invitation");
    expect(within(ben).getByRole("status").textContent).toBe(refusal.message);
  });

  it("replaces only the retried invitation's email status in the open sheet", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ben", "ben@dohc.test")]),
    );
    bridgeMock.createRelayShare.mockResolvedValue({
      shareId: "share-1",
      grantId: "ana",
      shareCode: SHARE_CODE,
      recipientEmail: "ana@dohc.test",
      invitationEmail: "failed",
    });
    bridgeMock.resendRelayShareInvitation
      .mockResolvedValueOnce({ invitationEmail: "sent" })
      .mockResolvedValueOnce({ invitationEmail: "recent" })
      .mockResolvedValueOnce({ invitationEmail: "sent" });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    await user.type(screen.getByTestId("share-email"), "ana@dohc.test");
    await user.click(screen.getByTestId("share-create"));
    const ana = await screen.findByTestId("share-invited-ana");
    const receipt = within(screen.getByTestId("share-invited")).getAllByRole("status")[0]!;
    const failure = "dohc could not send the email.";
    expect(receipt.textContent).toContain(failure);
    expect(receipt.textContent).toContain("In a minute, choose Resend invitation");

    await choosePersonOption(
      user,
      await screen.findByTestId("share-invited-ben"),
      "Resend invitation",
    );
    expect(receipt.textContent).toContain(failure);
    await choosePersonOption(user, ana, "Resend invitation");
    const status = within(ana).getByRole("status");
    expect.soft(status.textContent).toBe("Try again one minute after the last email attempt.");
    expect.soft(receipt.textContent).not.toContain(failure);

    await choosePersonOption(user, ana, "Resend invitation");
    expect(status.textContent).toBe("Email invitation sent.");
    expect(receipt.textContent).toBe("Invited");
    await user.click(screen.getByTestId("share-invitation-copy"));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(SHARE_CODE));
  });

  it("copies a canvas invitation as the address that opens it and gives its browser link second; a file's leads with the link", async () => {
    bridgeMock.onWorkspaceActivity.mockReturnValue(() => undefined);
    const code = "dohc-share:share-ana:http://relay.test";
    const browser = "https://share.dohc.test/s/edit/ana";
    const address = "https://share.dohc.test/s/canvas/share-ana";
    bridgeMock.getShareCopyDetails.mockResolvedValue({
      status: "active",
      shareCode: code,
      browserInvitationUrl: browser,
      canvasInvitationUrl: address,
    });
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([
        invitedRow("ana", "ana@dohc.test", {
          access: "edit",
          selector: { paths: PRINT_FAIR.paths, versionId: null },
        }),
      ]),
    );
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog workspaceId="ws-1" target={PRINT_FAIR} onClose={() => {}} />,
    );
    const row = await screen.findByTestId("share-invited-ana");
    await choosePersonOption(user, row, "Copy invitation");
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(address));
    await choosePersonOption(user, row, "Copy browser link");
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(browser));
    expect(screen.queryByRole("menuitem", { name: "Copy share code", hidden: true })).toBeNull();
    view.unmount();

    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test", { access: "edit" })]),
    );
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    const fileRow = await screen.findByTestId("share-invited-ana");
    await choosePersonOption(user, fileRow, "Copy invitation");
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(browser));
    await choosePersonOption(user, fileRow, "Copy share code");
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(code));
  });

  it("checks the lists that came with a canvas before raising someone to Edit", async () => {
    const id = "11111111-2222-4333-8444-555555555555";
    const paths: [string] = [`canvas-${id}`];
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([
        invitedRow("ana", "ana@dohc.test", {
          selector: { paths, versionId: null, collections: ["Contacts", "Tasks"] },
          endedCollections: ["Contacts"],
        }),
      ]),
    );
    bridgeMock.automationShareImpact.mockResolvedValue({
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
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths, canvas: { id } }}
        onClose={() => {}}
      />,
    );
    const ana = await screen.findByTestId("share-invited-ana");
    await user.click(within(ana).getByRole("button", { name: /: Can view$/ }));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));
    expect((await within(ana).findByTestId("share-automation-warning")).textContent).toContain(
      '"Tidy" in Tasks',
    );
    expect(bridgeMock.automationShareImpact).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      recipientEmail: "ana@dohc.test",
      paths,
      access: "edit",
      collections: ["Tasks"],
    });
    expect(bridgeMock.retuneRelayShareGrant).not.toHaveBeenCalled();
  });

  it("closes a link's question, then its page, then Share on Escape", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("kept", {
          access: "edit",
          selector: { paths: ["docs/plan.md"], versionId: null },
        }),
      ],
      supportedLinkAccess: ["view", "comment", "edit"],
    });
    const user = userEvent.setup();
    const closed = vi.fn();
    render(
      <Overlay onClose={closed}>
        <RelayShareDialog
          workspaceId="ws-1"
          target={{ kind: "paths", paths: ["docs/plan.md"] }}
          onClose={closed}
        />
      </Overlay>,
    );
    // Whoever has the link can edit, so the sheet says so without opening it.
    expect((await screen.findByTestId("share-link-row-kept")).textContent).toContain("Can edit");
    await openLinkPage(user, "kept");
    await user.click(screen.getByRole("button", { name: "Access for this link: Can edit" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu", { hidden: true })).toBeNull();
    expect(screen.getByTestId("share-link-page")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Reset" }));
    // Words take no focus, so a press on them leaves it on the dialog.
    await user.click(screen.getByTestId("share-link-confirmation"));
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Reset" }));

    await openSeparateLink(user);
    await user.click(screen.getByTestId("share-link-page"));
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("share-link-draft")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("share-link-new-menu"));

    await user.click(screen.getByRole("heading", { name: "Link" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("share-link-page")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("share-link-settings-kept"));
    expect(closed).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(closed).toHaveBeenCalledOnce();
  });

  it("keeps a link's page open while it makes another, so a failure shows", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("kept", { selector: { paths: ["docs/plan.md"], versionId: null } })],
    });
    const made = Promise.withResolvers<never>();
    bridgeMock.createRelayShareLink.mockReturnValueOnce(made.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await openLinkPage(user, "kept");
    await openSeparateLink(user);
    await user.click(screen.getByTestId("share-link-draft-create"));
    await waitFor(() => expect(bridgeMock.createRelayShareLink).toHaveBeenCalledOnce());
    expect(screen.getByTestId("share-link-back")).toHaveProperty("disabled", true);
    await act(async () => made.reject(new Error("The server is offline.")));
    expect(screen.getByTestId("share-link-error").textContent).toContain("The server is offline.");
    expect(screen.getByTestId("share-link-back")).toHaveProperty("disabled", false);

    // The link ended meanwhile, so its page closes and the sheet says it.
    bridgeMock.listRelayShareLinks.mockResolvedValue({ links: [] });
    bridgeMock.createRelayShareLink.mockRejectedValueOnce(new Error("The server is busy."));
    await user.click(screen.getByTestId("share-link-draft-create"));
    await waitFor(() => expect(screen.queryByTestId("share-link-page")).toBeNull());
    expect(screen.getByTestId("share-link-error").textContent).toContain("The server is busy.");
  });

  it("steps out of a question about a person or a comment on Escape", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("kept", {
          dependents: [
            {
              grantId: "ana",
              generation: 1,
              createdAtMs: CREATED_MS,
              recipientUserId: "user-ana",
              recipientEmail: "ana@dohc.test",
              access: "view",
            },
          ],
        }),
      ],
    });
    bridgeMock.listRelayShareDiscussion.mockResolvedValue(
      discussionPage([linkComment("note", "Looks good", "Ben")]),
    );
    const user = userEvent.setup();
    const closed = vi.fn();
    render(
      <Overlay onClose={closed}>
        <RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={closed} />
      </Overlay>,
    );
    const question = () => screen.queryByTestId("owner-comments-confirmation");
    const ana = await screen.findByTestId("share-dependent-ana");
    await choosePersonOption(user, ana, "Make independent");
    await user.click(question()!);
    await user.keyboard("{Escape}");
    expect(question()).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("share-person-access-ana"));

    await openOwnerComments(user, "kept");
    const note = await screen.findByTestId("share-comment-note");
    for (const name of ["Delete comment", "Block"]) {
      const asks = within(note).getByRole("button", { name });
      await user.click(asks);
      await user.click(question()!);
      await user.keyboard("{Escape}");
      expect(question()).toBeNull();
      expect(document.activeElement).toBe(asks);
    }

    // Reset's question covers the comment's, so it goes first.
    await user.click(within(note).getByRole("button", { name: "Block" }));
    await user.click(screen.getByTestId("share-link-reset"));
    expect(question()).toBeNull();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("share-link-reset"));
    // The comments were drawn again with the page.
    const block = () =>
      within(screen.getByTestId("share-comment-note")).getByRole("button", { name: "Block" });
    const draft = () => screen.queryByTestId("share-link-draft");

    // A new link drops the question, and one asked after it goes first.
    await openSeparateLink(user);
    expect(question()).toBeNull();
    await user.click(block());
    await chooseLinkAccess(
      user,
      screen.getByTestId("share-link-access-kept").parentElement!,
      "Can comment",
    );
    expect(await screen.findByTestId("share-link-confirmation")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    await user.keyboard("{Escape}");
    expect([question(), draft() !== null]).toEqual([null, true]);
    await user.keyboard("{Escape}");
    expect(draft()).toBeNull();
    expect(screen.getByTestId("share-link-page")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(closed).not.toHaveBeenCalled();

    // An invitation being sent covers this question, and can't be taken back.
    await choosePersonOption(
      user,
      await screen.findByTestId("share-dependent-ana"),
      "Make independent",
    );
    bridgeMock.createRelayShare.mockImplementation(() => new Promise(() => {}));
    await user.type(screen.getByLabelText("Invite by email"), "friend@dohc.test");
    await user.click(screen.getByRole("button", { name: "Share" }));
    await waitFor(() => expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce());
    await user.keyboard("{Escape}");
    expect(closed).toHaveBeenCalledOnce();
  });

  it("closes on Escape when sharing stops, and keeps the address it hides", async () => {
    const closed = vi.fn();
    const sheet = (accessContext: AccessContext) => (
      <Overlay onClose={closed}>
        <RelayShareDialog
          workspaceId="ws-1"
          target={PLAN}
          onClose={closed}
          accessContext={accessContext}
        />
      </Overlay>
    );
    const user = userEvent.setup();
    const { rerender } = render(sheet(CAN_SHARE));
    const field = screen.getByLabelText<HTMLInputElement>("Invite by email");
    await user.type(field, "friend@dohc.test");
    rerender(
      sheet(
        accessContextFor({
          connected: false,
          workspaceSynced: false,
          workspaceSyncConnected: false,
        }),
      ),
    );
    expect(screen.getByTestId("share-setup")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(closed).toHaveBeenCalledOnce();
    expect(field.value).toBe("friend@dohc.test");
  });

  it("starts each link's page without the last one's new link", async () => {
    const links = [
      readableLink("first", { url: LINK_URL_A }),
      readableLink("second", { createdAtMs: CREATED_MS + 1 }),
    ];
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links,
      supportedLinkAccess: ["view", "comment", "edit"],
    });
    bridgeMock.retuneRelayShareLink.mockResolvedValue({ outcome: "widened", url: LINK_URL_B });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    const first = await openLinkPage(user, "first");
    await openSeparateLink(user);
    await chooseLinkAccess(user, screen.getByTestId("share-link-draft"), "Can edit");
    await user.click(within(first).getByTestId("share-link-access-first"));
    await user.click(
      await screen.findByRole("menuitemradio", { name: "Can comment", hidden: true }),
    );
    await user.click(
      within(await screen.findByTestId("share-link-confirmation"))
        .getAllByRole("button")
        .at(-1)!,
    );
    await waitFor(() => expect(screen.queryByTestId("share-link-page")).toBeNull());

    await openLinkPage(user, "second");
    expect(screen.queryByTestId("share-link-draft")).toBeNull();
    await openSeparateLink(user);
    const draft = screen.getByTestId("share-link-draft");
    expect(within(draft).getByRole("button", { name: "Link access: Can view" })).toBeTruthy();

    // Until the list has the new link, its row says what it lets people do.
    await chooseLinkAccess(user, draft, "Can edit");
    bridgeMock.createRelayShareLink.mockResolvedValue(linkResult(LINK_URL));
    bridgeMock.listRelayShareLinks.mockImplementation(() => new Promise(() => {}));
    await user.click(screen.getByTestId("share-link-draft-create"));
    expect((await screen.findByTestId("share-link-new")).textContent).toContain("Can edit");
  });

  it("makes no link when a notice opens someone's apps during its check", async () => {
    const id = PRINT_FAIR.canvas!.id;
    const paths: [string] = [`canvas-${id}`];
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("kept", { selector: { paths, versionId: null } })],
      supportedLinkAccess: ["view", "comment", "edit"],
    });
    const check = Promise.withResolvers<{ stops: never[] }>();
    const sheet = (appsFor: string | null) => (
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths, canvas: { id, appsFor } }}
        onClose={() => {}}
      />
    );
    const user = userEvent.setup();
    const { rerender } = render(sheet(null));
    await openLinkPage(user, "kept");
    await openSeparateLink(user);
    await chooseLinkAccess(user, screen.getByTestId("share-link-draft"), "Can edit");
    bridgeMock.automationShareImpact.mockReturnValue(check.promise);
    await user.click(screen.getByTestId("share-link-draft-create"));
    expect(screen.getByTestId("share-link-draft-create").textContent).toBe("Checking automations…");

    rerender(sheet("ana"));
    expect(screen.queryByTestId("share-link-page")).toBeNull();
    await act(async () => check.resolve({ stops: [] }));
    expect(bridgeMock.createRelayShareLink).not.toHaveBeenCalled();
  });

  it("offers the canvas's apps once to the person just invited", async ({ onTestFinished }) => {
    placed.sources = new Map([
      ["r".repeat(43), { kind: "app", path: "Library/Trip budget" }],
      ["s".repeat(43), { kind: "app", path: "Library/Old", versionId: "draft" }],
    ]);
    onTestFinished(() => {
      placed.sources = null;
    });
    const id = "11111111-2222-4333-8444-555555555555";
    const paths: [string] = [`canvas-${id}`];
    const selector = { paths, versionId: null };
    const ana = invitedRow("ana", "ana@dohc.test", { selector });
    bridgeMock.listSharingAccess.mockResolvedValue(sharingAccess([ana]));
    bridgeMock.publishOwnerApp.mockResolvedValue({ kind: "canvasApps", generation: 1, apps: [] });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths, canvas: { id } }}
        onClose={() => {}}
      />,
    );
    await screen.findByTestId("share-invited-ana");
    expect(screen.queryByTestId("share-include-apps")).toBeNull();
    await user.type(screen.getByLabelText("Invite by email"), "friend@dohc.test");
    const share = screen.getByRole("button", { name: "Share" });
    await waitFor(() => expect(share).toHaveProperty("disabled", false));
    await user.click(share);

    const friend = await screen.findByTestId("share-invited-grant-1");
    const offer = await within(friend).findByTestId("share-include-apps");
    expect(offer.textContent).toBe("Trip budgetInclude…");
    expect(screen.getAllByTestId("share-include-apps")).toHaveLength(1);
    await user.click(within(offer).getByRole("button", { name: "Include…" }));
    expect(await within(friend).findByRole("region", { name: /^Apps for / })).toBeTruthy();
    expect(screen.queryByTestId("share-include-apps")).toBeNull();
  });

  it("keeps only the current person's app review open", async ({ onTestFinished }) => {
    const id = "11111111-2222-4333-8444-555555555555";
    const paths: [string] = [`canvas-${id}`];
    const selector = { paths, versionId: null };
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([
        invitedRow("ana", "ana@dohc.test", { selector }),
        invitedRow("ben", "ben@dohc.test", { selector }),
      ]),
    );
    bridgeMock.publishOwnerApp.mockResolvedValue({ kind: "canvasApps", generation: 1, apps: [] });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths, canvas: { id } }}
        onClose={() => {}}
      />,
    );
    const ana = await screen.findByTestId("share-invited-ana");
    const ben = await screen.findByTestId("share-invited-ben");
    await choosePersonOption(user, ana, "Apps…");
    expect(within(ana).getByRole("region", { name: /^Apps for / })).toBeTruthy();
    await choosePersonOption(user, ben, "Apps…");
    expect(within(ben).getByRole("region", { name: /^Apps for / })).toBeTruthy();
    expect(within(ana).queryByRole("region", { name: /^Apps for / })).toBeNull();
    cleanup();
    // A Notice opens one person's apps at once, and in view. Chromium answers with a promise.
    const scroll = vi.fn(async () => undefined);
    const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    const crashed = vi.fn();
    onTestFinished(() => {
      window.removeEventListener("error", crashed);
      if (previous) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", previous);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    });
    Object.assign(HTMLElement.prototype, { scrollIntoView: scroll });
    window.addEventListener("error", crashed);
    const opened = (appsFor: string) => (
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths, canvas: { id, appsFor } }}
        onClose={() => {}}
      />
    );
    const { rerender } = render(opened("ben"));
    const asked = await screen.findByTestId("share-invited-ben");
    const apps = within(asked).getByRole("region", { name: /^Apps for / });
    await within(apps).findByText(/^No apps on this canvas/);
    expect(scroll.mock.contexts).toContain(apps);
    await waitFor(() => expect(document.activeElement).toBe(apps));
    // Another person's Notice, while the dialog is still open.
    rerender(opened("ana"));
    const next = await screen.findByRole("region", { name: /^Apps for / });
    expect(screen.getByTestId("share-invited-ana").contains(next)).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(next));
    cleanup();
    expect(crashed).not.toHaveBeenCalled();
  });

  it("shows the share a person already has when inviting them again is refused", async () => {
    const already = "This is already shared with this person. Change its level instead.";
    // The saved list and the check's.
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(sharingAccess([]))
      .mockResolvedValueOnce(sharingAccess([]))
      .mockResolvedValue(sharingAccess([invitedRow("ana", "ana@dohc.test")]));
    bridgeMock.createRelayShare.mockRejectedValue(new Error(already));
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    await waitFor(() => expect(bridgeMock.listSharingAccess).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("share-invited-ana")).toBeNull();
    await user.type(await screen.findByTestId("share-email"), "ana@dohc.test");
    await user.click(screen.getByTestId("share-create"));
    expect(await screen.findByText(already)).toBeTruthy();
    expect(await screen.findByTestId("share-invited-ana")).toBeTruthy();
  });

  describe("while the people are checked", () => {
    const ana = invitedRow("ana", "ana@dohc.test");
    const ben = invitedRow("ben", "ben@dohc.test");
    const menuOf = (name: string) =>
      screen.getByRole<HTMLButtonElement>("button", {
        name: new RegExp(`${name}@dohc.test: Can view$`),
      });
    const unlisted = {
      ...sharingAccess([]),
      coverage: { kind: "unavailable", complete: false, observation: "interval" },
    };
    // Each check waits until the test ends it.
    const holdChecks = () => {
      const checks: ReturnType<typeof controllable<{ status: string }>>[] = [];
      bridgeMock.requestAccessRefresh.mockImplementation(() => {
        const check = controllable<{ status: string }>();
        checks.push(check);
        return check.promise;
      });
      return checks;
    };
    const inviteCy = async (user: User) => {
      bridgeMock.createRelayShare.mockResolvedValue({
        shareId: "share-cy",
        grantId: "cy",
        shareCode: SHARE_CODE,
        recipientEmail: "cy@dohc.test",
      });
      await user.type(screen.getByTestId("share-email"), "cy@dohc.test");
      await user.click(screen.getByTestId("share-create"));
      await screen.findByTestId("share-invited-cy");
    };

    it("shows who had access with their menus off, then only who still does", async () => {
      const checks = holdChecks();
      bridgeMock.listSharingAccess.mockResolvedValue(sharingAccess([ana, ben]));
      const user = userEvent.setup();
      render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

      await screen.findByTestId("share-invited-ana");
      expect(menuOf("ana").disabled).toBe(true);
      expect(menuOf("ben").disabled).toBe(true);
      await user.click(menuOf("ana"));
      expect(screen.queryByRole("menu", { hidden: true })).toBeNull();

      // Someone invited meanwhile is the relay's own answer, so they can change at once.
      await inviteCy(user);
      expect(menuOf("cy").disabled).toBe(false);
      expect(menuOf("ben").disabled).toBe(true);

      bridgeMock.listSharingAccess.mockResolvedValue(
        sharingAccess([ben, invitedRow("cy", "cy@dohc.test")]),
      );
      await act(async () => checks.at(-1)!.resolve({ status: "requested" }));
      await waitFor(() => expect(menuOf("ben").disabled).toBe(false));
      expect(screen.queryByTestId("share-invited-ana")).toBeNull();
      expect(menuOf("cy").disabled).toBe(false);
    });

    it("never puts a saved list that answers late over the checked one", async () => {
      const saved = controllable<ReturnType<typeof sharingAccess>>();
      bridgeMock.listSharingAccess
        .mockReturnValueOnce(saved.promise)
        .mockResolvedValue(sharingAccess([ben]));
      render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
      await screen.findByTestId("share-invited-ben");
      await act(async () => saved.resolve(sharingAccess([ana])));
      expect(screen.queryByTestId("share-invited-ana")).toBeNull();
      expect(menuOf("ben").disabled).toBe(false);
    });

    it("keeps today's answers when the server gives none, and when main has no list", async () => {
      const checks = holdChecks();
      bridgeMock.listSharingAccess.mockResolvedValue(sharingAccess([ana]));
      const user = userEvent.setup();
      render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
      await screen.findByTestId("share-invited-ana");
      await act(async () => checks[0]!.resolve({ status: "unavailable" }));
      await waitFor(() => expect(menuOf("ana").disabled).toBe(false));
      cleanup();

      render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
      await screen.findByTestId("share-invited-ana");
      bridgeMock.listSharingAccess.mockResolvedValue(unlisted);
      await act(async () => checks[1]!.resolve({ status: "unavailable" }));
      const failed = await screen.findByTestId("share-people-failed");
      expect(screen.queryByTestId("share-invited-ana")).toBeNull();
      // The names seen before the failure stay gone while it tries again.
      await user.click(within(failed).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(checks).toHaveLength(3));
      expect(screen.queryByTestId("share-invited-ana")).toBeNull();
    });

    it("leaves on the menu of someone just invited when main lists them before the check ends", async () => {
      const checks = holdChecks();
      bridgeMock.listSharingAccess.mockResolvedValue(unlisted);
      const user = userEvent.setup();
      render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
      await waitFor(() => expect(checks).toHaveLength(1));
      await act(async () => checks[0]!.resolve({ status: "unavailable" }));
      await screen.findByTestId("share-people-failed");

      // The invitation starts another check, and main has a list by now.
      bridgeMock.listSharingAccess.mockResolvedValue(
        sharingAccess([ben, invitedRow("cy", "cy@dohc.test")]),
      );
      await inviteCy(user);
      await screen.findByTestId("share-invited-ben");
      expect(menuOf("ben").disabled).toBe(true);
      expect(menuOf("cy").disabled).toBe(false);
      expect(screen.getAllByTestId("share-invited-cy")).toHaveLength(1);

      // Main's list still has them when their invitation turns out to have ended.
      bridgeMock.getShareCopyDetails.mockResolvedValue({ status: "ended" });
      await choosePersonOption(user, screen.getByTestId("share-invited-cy"), "Copy invitation");
      await waitFor(() => expect(screen.queryByTestId("share-invited-cy")).toBeNull());
      expect(menuOf("ben").disabled).toBe(true);
      bridgeMock.listSharingAccess.mockResolvedValue(sharingAccess([ben]));
      await act(async () => checks.at(-1)!.resolve({ status: "requested" }));
      await waitFor(() => expect(menuOf("ben").disabled).toBe(false));
    });

    it("keeps an open app review closed until the check ends after sharing stops and returns", async () => {
      const id = "11111111-2222-4333-8444-555555555555";
      const paths: [string] = [`canvas-${id}`];
      const checks = holdChecks();
      bridgeMock.listSharingAccess.mockResolvedValue(
        sharingAccess([
          invitedRow("ana", "ana@dohc.test", { selector: { paths, versionId: null } }),
        ]),
      );
      bridgeMock.publishOwnerApp.mockResolvedValue({ kind: "canvasApps", generation: 1, apps: [] });
      const dialog = (accessContext: AccessContext) => (
        <RelayShareDialog
          workspaceId="ws-1"
          target={{ kind: "paths", paths, canvas: { id } }}
          onClose={() => {}}
          accessContext={accessContext}
        />
      );
      const review = () => screen.queryByRole("region", { name: /^Apps for / });
      const user = userEvent.setup();
      const view = render(dialog(CAN_SHARE));
      await screen.findByTestId("share-invited-ana");
      await act(async () => checks[0]!.resolve({ status: "requested" }));
      await waitFor(() => expect(menuOf("ana").disabled).toBe(false));
      await choosePersonOption(user, screen.getByTestId("share-invited-ana"), "Apps…");
      expect(review()).toBeTruthy();

      view.rerender(
        dialog(
          accessContextFor({
            connected: false,
            workspaceSynced: false,
            workspaceSyncConnected: false,
          }),
        ),
      );
      expect(screen.queryByTestId("share-invited-ana")).toBeNull();
      view.rerender(dialog(CAN_SHARE));
      await screen.findByTestId("share-invited-ana");
      expect(menuOf("ana").disabled).toBe(true);
      expect(review()).toBeNull();
      await act(async () => checks.at(-1)!.resolve({ status: "requested" }));
      await waitFor(() => expect(menuOf("ana").disabled).toBe(false));
      expect(review()).toBeTruthy();
    });

    it("closes, and leaves one workspace's people out of the next", async () => {
      const checks = holdChecks();
      bridgeMock.listSharingAccess.mockImplementation(async ({ workspaceId }) =>
        workspaceId === "ws-1" ? sharingAccess([ana]) : unlisted,
      );
      const onClose = vi.fn();
      const user = userEvent.setup();
      const { rerender } = render(
        <RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={onClose} />,
      );
      await screen.findByTestId("share-invited-ana");
      await user.click(screen.getByRole("button", { name: "Close" }));
      expect(onClose).toHaveBeenCalledOnce();

      rerender(<RelayShareDialog workspaceId="ws-2" target={PLAN} onClose={onClose} />);
      expect(screen.queryByTestId("share-invited-ana")).toBeNull();
      await act(async () => checks[0]!.resolve({ status: "requested" }));
      expect(screen.queryByTestId("share-invited-ana")).toBeNull();
    });
  });

  describe("asks again which files can move", () => {
    const selector = { paths: PRINT_FAIR.paths, versionId: null };
    const open = () => {
      bridgeMock.onWorkspaceActivity.mockReturnValue(() => undefined);
      render(<RelayShareDialog workspaceId="ws-1" target={PRINT_FAIR} onClose={() => {}} />);
    };

    it("once Copy invitation learns that someone's access ended", async () => {
      bridgeMock.getShareCopyDetails.mockResolvedValue({ status: "ended" });
      bridgeMock.listSharingAccess.mockResolvedValue(
        sharingAccess([invitedRow("ana", "ana@dohc.test", { selector })]),
      );
      const user = userEvent.setup();
      open();
      const row = await screen.findByTestId("share-invited-ana");
      const before = canvasFiles.revision;
      await choosePersonOption(user, row, "Copy invitation");
      await waitFor(() => expect(canvasFiles.revision).not.toBe(before));
    });

    it("once a person kept from an ended link is removed", async () => {
      bridgeMock.listRelayShareLinks.mockResolvedValue({
        links: [
          readableLink("kept-link", {
            shareId: "share-kept",
            selector,
            status: "revoked",
            revokedAtMs: CREATED_MS + 1,
          }),
        ],
        independentGrants: [independentGrant("kept", { shareId: "share-kept", selector })],
      });
      const user = userEvent.setup();
      open();
      const person = await screen.findByTestId("share-independent-kept");
      const before = canvasFiles.revision;
      await choosePersonOption(user, person, "Remove access");
      await waitFor(() => expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledOnce());
      await waitFor(() => expect(canvasFiles.revision).not.toBe(before));
    });
  });

  it("removes a person's access from their menu, and hands Undo to the shell", async () => {
    const both = sharingAccess([
      invitedRow("ana", "ana@dohc.test"),
      invitedRow("ben", "ben@dohc.test"),
    ]);
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(both)
      .mockResolvedValueOnce(both)
      .mockResolvedValue(sharingAccess([invitedRow("ben", "ben@dohc.test")]));
    const shareRemovals = { removed: vi.fn(), failed: vi.fn(), agentDisconnected: vi.fn() };
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={PLAN}
        onClose={() => {}}
        shareRemovals={shareRemovals}
      />,
    );

    await choosePersonOption(user, await screen.findByTestId("share-invited-ana"), "Remove access");
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      shareId: "share-ana",
      grantId: "ana",
    });
    expect(bridgeMock.revokeRelayShare).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId("share-invited-ana")).toBeNull());
    // Undo is the way back, so nothing asks first.
    expect(screen.queryByTestId("owner-comments-confirmation")).toBeNull();
    expect(screen.getByTestId("share-invited-ben")).toBeTruthy();
    expect(shareRemovals.removed).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      shareId: "share-ana",
      undo: UNDO,
      message: "Ended ana@dohc.test's access to docs/plan.md.",
      restoredMessage: "Restored ana@dohc.test's access to docs/plan.md.",
      restored: expect.any(Function),
    });
    expect(shareRemovals.failed).not.toHaveBeenCalled();

    bridgeMock.listSharingAccess.mockResolvedValue(both);
    await act(async () => shareRemovals.removed.mock.calls[0]![0].restored());
    expect(await screen.findByTestId("share-invited-ana")).toBeTruthy();
  });
});
