// @vitest-environment jsdom
import { type RelayShareDiscussionMessage, type RelayShareGrantedRow } from "../ipc/bridgeContract";
import { fireEvent, act, cleanup, render, screen, waitFor, within } from "@testing-library/react";

import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { SYNC_UNCONFIRMED_ACCOUNT } from "./cloudSyncWords";
import { modalFocusableElements } from "./modalFocus";
import {
  RelayShareDialog as ProductionRelayShareDialog,
  type RelayShareTarget,
} from "./RelayShareDialog";
import {
  ShellErrorReporter,
  ShellNoticeClear,
  type ReportShellFailure,
} from "./shell/useShellError";
import type { AccessContext, AccessFacts } from "./workbench/accessReason";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

function accessContextFor(cloud: AccessFacts["cloud"]): AccessContext {
  return { facts: { cloud, shareView: false }, openSyncSettings: vi.fn(), connect: vi.fn() };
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

const SHARE_CODE = "dohc-share:share-1:http://relay.test";
const LINK_URL = "https://relay.test/share/link-secret";
const LINK_URL_A = "https://relay.test/share/link-secret-a";
const LINK_URL_B = "https://relay.test/share/link-secret-b";

type LinkResult = {
  shareId: string;
  grantId: string;
  url: string;
};

type LinkDependent = {
  grantId: string;
  recipientUserId: string | null;
  recipientEmail: string | null;
  access: "view" | "comment" | "edit";
  generation: number;
  createdAtMs: number;
};

type ReadableLink = {
  shareId: string;
  grantId: string;
  generation: number;
  status: "active" | "revoked";
  createdAtMs: number;
  revokedAtMs: number | null;
  lastUsedAtMs: number | null;
  url: string | null;
  urlIssuedAtMs: number | null;
  dependents: LinkDependent[];
  selector: { paths: string[]; versionId: string | null };
  access: "view" | "comment" | "edit";
};

type DamagedLink = Omit<ReadableLink, "access" | "selector"> & {
  selector: null;
  access: string;
  damaged: true;
};

type LinkRow = ReadableLink | DamagedLink;

type DiscussionPage = {
  activityRevision: number;
  linkCommentsPaused: boolean;
  messages: RelayShareDiscussionMessage[];
  nextCursor: string | null;
};

type DiscussionActivity = {
  latestRevision: number;
  cursorRevision: number;
  hasMore: boolean;
  messages: RelayShareDiscussionMessage[];
  principals: Array<{ principalId: string; blocked: boolean }>;
  linkCommentsPaused: boolean;
};

type ReadableGrantedRow = Extract<
  RelayShareGrantedRow,
  { selector: { paths: string[]; versionId: string | null } }
>;

const CREATED_MS = Date.UTC(2026, 0, 2, 3, 4);

function dependent(
  grantId: string,
  recipientEmail: string | null,
  recipientUserId: string | null,
  access: LinkDependent["access"] = "view",
): LinkDependent {
  return {
    grantId,
    recipientEmail,
    recipientUserId,
    access,
    generation: 1,
    createdAtMs: CREATED_MS,
  };
}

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

function linkResult(url: string): LinkResult {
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
  overrides: {
    blocked?: boolean;
    displayName?: string;
    linkGrantId?: string;
    linkPrincipalId?: string;
  } = {},
): RelayShareDiscussionMessage {
  return {
    messageId,
    createdAtMs: CREATED_MS,
    deleted: false,
    body,
    author: {
      kind: "link",
      displayName: overrides.displayName ?? "Link Visitor",
      unverified: true,
    },
    moderation: {
      linkGrantId: overrides.linkGrantId ?? "link-grant-1",
      linkPrincipalId: overrides.linkPrincipalId ?? "principal-1",
      blocked: overrides.blocked ?? false,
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

function controllable<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, reject, resolve };
}

function sharingAccess(rows: unknown[], nextCursor: string | null = null) {
  return {
    ref: null,
    rows,
    visibility: "visible",
    coverage: { kind: "granted", complete: true, observation: "interval" },
    unknownReason: null,
    checkedAtMs: CREATED_MS,
    freshness: "fresh",
    nextCursor,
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
  automationShareImpact: vi.fn(),
  createRelayShare: vi.fn(),
  createRelayShareLink: vi.fn(),
  addRelayShareLink: vi.fn(),
  listRelayShareLinks: vi.fn(),
  retuneRelayShareLink: vi.fn(),
  rotateRelayShareLink: vi.fn(),
  revokeRelayShareLink: vi.fn(),
  listRelayShareLinkAgents: vi.fn(),
  disconnectRelayShareLinkAgent: vi.fn(),
  listRelayShares: vi.fn(),
  requestAccessRefresh: vi.fn(),
  listSharingAccess: vi.fn(),
  getShareCopyDetails: vi.fn(),
  retuneRelayShareGrant: vi.fn(),
  resendRelayShareInvitation: vi.fn(),
  listRelayShareDiscussion: vi.fn(),
  pollRelayShareDiscussionActivity: vi.fn(),
  cancelRelayShareDiscussionActivity: vi.fn(),
  appendRelayShareDiscussion: vi.fn(),
  deleteRelayShareDiscussionMessage: vi.fn(),
  blockRelayShareDiscussionPrincipal: vi.fn(),
  unblockRelayShareDiscussionPrincipal: vi.fn(),
  pauseRelayShareDiscussion: vi.fn(),
  resumeRelayShareDiscussion: vi.fn(),
  promoteRelayShareGrant: vi.fn(),
  revokeRelayShareGrant: vi.fn(),
  revokeRelayShare: vi.fn(),
  listSites: vi.fn(),
  readWorkspaceText: vi.fn(),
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
  bridgeMock.addRelayShareLink.mockResolvedValue(linkResult(LINK_URL));
  bridgeMock.listRelayShareLinks.mockResolvedValue({
    links: [],
    supportedLinkAccess: ["view", "comment"],
    independentGrants: [],
  });
  bridgeMock.retuneRelayShareLink.mockResolvedValue({ outcome: "narrowed" });
  bridgeMock.rotateRelayShareLink.mockResolvedValue({
    outcome: "rotated",
    url: LINK_URL_B,
  });
  bridgeMock.revokeRelayShareLink.mockResolvedValue({ outcome: "ended", undo: UNDO });
  bridgeMock.listRelayShareLinkAgents.mockResolvedValue({ agents: [], nextCursor: null });
  bridgeMock.disconnectRelayShareLinkAgent.mockResolvedValue({ connectionId: "connection-1" });
  bridgeMock.listRelayShares.mockResolvedValue({ granted: [], received: [] });
  bridgeMock.requestAccessRefresh.mockResolvedValue({ status: "requested" });
  bridgeMock.listSharingAccess.mockResolvedValue(sharingAccess([]));
  bridgeMock.listRelayShareDiscussion.mockResolvedValue(discussionPage());
  bridgeMock.pollRelayShareDiscussionActivity.mockImplementation(() => new Promise(() => {}));
  bridgeMock.cancelRelayShareDiscussionActivity.mockResolvedValue(undefined);
  bridgeMock.appendRelayShareDiscussion.mockResolvedValue({
    message: namedComment("appended-1", "Posted comment"),
  });
  bridgeMock.deleteRelayShareDiscussionMessage.mockResolvedValue({
    message: { messageId: "message-1", createdAtMs: CREATED_MS, deleted: true },
  });
  bridgeMock.blockRelayShareDiscussionPrincipal.mockResolvedValue({ blocked: true });
  bridgeMock.unblockRelayShareDiscussionPrincipal.mockResolvedValue({ blocked: false });
  bridgeMock.pauseRelayShareDiscussion.mockResolvedValue({
    linkCommentsPaused: true,
  });
  bridgeMock.resumeRelayShareDiscussion.mockResolvedValue({
    linkCommentsPaused: false,
  });
  bridgeMock.promoteRelayShareGrant.mockResolvedValue({
    grantId: "dependent-1",
    access: "comment",
    generation: 2,
    status: "active",
    revokedAtMs: null,
    parentGrantId: null,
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
  bridgeMock.revokeRelayShare.mockResolvedValue({ undo: UNDO });
  // user-event's clipboard stub: every setup() in this file reuses it.
  userEvent.setup();
  writeText = vi.spyOn(navigator.clipboard, "writeText");
});

afterEach(() => {
  cleanup();
});

type User = ReturnType<typeof userEvent.setup>;

type AccessWords = "Can view" | "Can comment" | "Can edit";

// Every action on a link but Copy link sits behind its ••• menu.
async function chooseLinkOption(user: User, scope: HTMLElement, name: string | RegExp) {
  await user.click(within(scope).getAllByRole("button", { name: "Link options" })[0]!);
  await user.click(await screen.findByRole("menuitem", { name, hidden: true }));
}

// What a link's ••• menu offers. Closes the menu again.
async function linkOptions(user: User, scope: HTMLElement) {
  const options = within(scope).getAllByRole("button", { name: "Link options" })[0]!;
  await user.click(options);
  const names = screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent);
  await user.click(options);
  expect(screen.queryByRole("menu", { hidden: true })).toBeNull();
  return names;
}

async function openSeparateLink(user: User) {
  await chooseLinkOption(user, document.body, "New separate link");
}

async function chooseLinkAccess(user: User, row: HTMLElement, name: AccessWords) {
  await user.click(within(row).getByRole("button", { name: /: Can (view|comment|edit)$/ }));
  await user.click(await screen.findByRole("menuitemradio", { name, hidden: true }));
}

// The level a link not made yet will have: the new link's, or another link's by its test id.
async function chooseNewLinkAccess(
  user: User,
  name: AccessWords,
  testId = "share-link-create-access",
) {
  await user.click(await screen.findByTestId(testId));
  await user.click(await screen.findByRole("menuitemradio", { name, hidden: true }));
}

async function newLinkLevels(user: User, testId = "share-link-create-access") {
  const access = await screen.findByTestId(testId);
  await user.click(access);
  const levels = screen
    .getAllByRole("menuitemradio", { hidden: true })
    .map((level) => level.textContent);
  await user.click(access);
  return levels;
}

// An active, readable link: its access opens a menu, and its ••• menu ends
// with Reset link and End link.
async function expectActiveLinkControls(user: User, row: HTMLElement, access: AccessWords) {
  expect(
    within(row)
      .getByRole("button", { name: new RegExp(`: ${access}$`) })
      .getAttribute("aria-haspopup"),
  ).toBe("menu");
  expect((await linkOptions(user, row)).slice(-2)).toEqual(["Reset link", "End link"]);
}

async function toggleComments(user: User, group: HTMLElement) {
  await chooseLinkOption(user, group, /^(Comments|Hide comments)$/);
}

async function openOwnerComments(user: User, shareId: string) {
  const group = await linkGroup(user, shareId);
  await toggleComments(user, group);
  return group;
}

// A person's other actions sit in their row's one menu, under the levels.
async function choosePersonOption(user: User, row: HTMLElement, name: string) {
  await user.click(
    within(row).getByRole("button", { name: /(: Can (view|comment|edit)$|^Options for )/ }),
  );
  await user.click(await screen.findByRole("menuitem", { name, hidden: true }));
}

// The URL a link shows: beside a link just made, or under Link details.
async function findLinkUrl(user: User, scope: HTMLElement = document.body) {
  for (const details of within(scope).queryAllByRole("button", { name: "Link details" }))
    if (details.getAttribute("aria-expanded") !== "true") await user.click(details);
  return within(scope).findByTestId("share-link-url");
}

// The URL, the dates and the agents of each link in scope show once Link details opens.
async function openLinkDetails(user: User, scope: HTMLElement = document.body) {
  for (const details of await within(scope).findAllByRole("button", { name: "Link details" }))
    if (details.getAttribute("aria-expanded") !== "true") await user.click(details);
}

// One share's links show. Every other share, and every ended link, shows
// once "more links" opens.
async function openMoreLinks(user: ReturnType<typeof userEvent.setup>) {
  const more = await screen.findByTestId("share-links-more");
  if (more.getAttribute("aria-expanded") !== "true") await user.click(more);
}

async function linkGroup(user: ReturnType<typeof userEvent.setup>, shareId: string) {
  const id = `share-link-group-${shareId}`;
  await waitFor(() =>
    expect(screen.queryByTestId(id) ?? screen.queryByTestId("share-links-more")).not.toBeNull(),
  );
  if (!screen.queryByTestId(id)) await openMoreLinks(user);
  return screen.findByTestId(id);
}

describe("RelayShareDialog", () => {
  it("loads links when the dialog opens, retries a stripped error, and leaves an empty inventory quiet", async () => {
    const firstRead = controllable<{ links: LinkRow[] }>();
    bridgeMock.listRelayShareLinks
      .mockReturnValueOnce(firstRead.promise)
      .mockResolvedValueOnce({ links: [] });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText("Anyone with the link")).toBeTruthy();
    expect(screen.getByText("Loading links…")).toBeTruthy();
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledWith({ workspaceId: "ws-1" });

    await act(async () => {
      firstRead.reject(
        new Error(
          "Error invoking remote method 'desktop:list-relay-share-links': Error: The sync relay is unavailable.",
        ),
      );
    });

    expect((await screen.findByRole("alert")).textContent).toBe("The sync relay is unavailable.");
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Loading links…")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/No links|Nothing here|No active/)).toBeNull();
  });

  it("warns before an Edit link that would stop automations, naming anyone who opens it, and makes it on the second Create", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [],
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
    await chooseNewLinkAccess(user, "Can edit");
    const create = screen.getByTestId("share-link-create");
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
  });

  it("keeps the complete URL volatile, copies it once Create answers, and again on Copy link", async () => {
    const user = userEvent.setup();
    const first = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    expect(screen.queryByText(LINK_URL)).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId("share-link-create"));

    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(LINK_URL));
    await waitFor(() =>
      expect(screen.getByTestId("share-link-new").textContent).toContain("Copied"),
    );
    const url = await findLinkUrl(user);
    expect(url.tagName).toBe("CODE");
    expect(url.textContent).toBe(LINK_URL);

    await user.click(screen.getByRole("button", { name: "Copy link" }));
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith(LINK_URL);
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();

    first.unmount();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByText(LINK_URL)).toBeNull();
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
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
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

  it("drops a copy check that comes back after Share moved to another workspace", async () => {
    const kept = readableLink("kept-link", {
      url: LINK_URL_A,
      selector: { paths: ["docs/a.md"], versionId: null },
    });
    const other = readableLink("other-link", {
      url: LINK_URL_B,
      selector: { paths: ["docs/b.md"], versionId: null },
    });
    const check = controllable<{ links: LinkRow[] }>();
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [kept] })
      .mockReturnValueOnce(check.promise)
      .mockResolvedValue({ links: [other] });
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-a"
        target={{ kind: "paths", paths: ["docs/a.md"] }}
        onClose={() => {}}
      />,
    );
    await user.click(
      within(await screen.findByTestId("share-link-row-kept-link")).getByTestId("share-link-copy"),
    );
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-b"
        target={{ kind: "paths", paths: ["docs/b.md"] }}
        onClose={() => {}}
      />,
    );
    await screen.findByTestId("share-link-row-other-link");
    await act(async () => {
      check.resolve({ links: [kept] });
    });

    expect(screen.queryByText("This link has ended since Share opened.")).toBeNull();
    expect(screen.queryByTestId("share-link-row-kept-link")).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("copies the address an agent signs in with from the link's menu, and never shows it", async () => {
    const secret = "A".repeat(43);
    const shareLink = `https://share.dohc.test/s/#${secret}`;
    const agentAddress = `https://share.dohc.test/mcp/s/${secret}`;
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("grant-link-1", { url: shareLink })],
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const row = await screen.findByTestId("share-link-row-grant-link-1");
    expect(screen.queryByTestId("share-link-agent-copy")).toBeNull();
    expect(await linkOptions(user, row)).toEqual([
      "Comments",
      "Add another link",
      "New separate link",
      "Copy for an agent",
      "Copy message for Grok Bot",
      "Copy commands for Claude Code",
      "Copy commands for Codex",
      "Copy link ID",
      "Reset link",
      "End link",
    ]);
    expect(writeText).not.toHaveBeenCalled();

    await chooseLinkOption(user, row, "Copy for an agent");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(agentAddress);
    await waitFor(() => expect(row.textContent).toContain("Copied for an agent"));
    expect(screen.queryByRole("menu", { hidden: true })).toBeNull();
    expect(document.activeElement).toBe(within(row).getByRole("button", { name: "Link options" }));
    expect(document.body.textContent).not.toContain(agentAddress);

    await chooseLinkOption(user, row, "Copy commands for Codex");
    expect(writeText).toHaveBeenLastCalledWith(`codex mcp add dohc-share --url ${agentAddress}
codex mcp login dohc-share`);
    expect(document.body.textContent).not.toContain(agentAddress);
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
        <RelayShareDialog
          workspaceId="ws-1"
          target={{ kind: "paths", paths: ["docs/plan.md"] }}
          onClose={() => {}}
        />
      </ShellErrorReporter.Provider>,
    );
    await screen.findByTestId("share-link-row-grant-link-1");
    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-create"));
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL);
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

    const linkRow = screen.getByTestId("share-link-row-grant-link-1");
    await chooseLinkOption(user, linkRow, "Reset link");
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Reset link",
      }),
    );
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_B);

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

  it("resets with the sorted current dependent ids, replaces the URL, and refreshes", async () => {
    const row = readableLink("grant-link-1", {
      shareId: "share-link-1",
      dependents: [
        dependent("dependent-z", "z@example.test", "user-z"),
        dependent("dependent-a", "a@example.test", "user-a"),
      ],
    });
    bridgeMock.listRelayShareLinks.mockResolvedValue({ links: [row] });
    const reset = controllable<{ outcome: "rotated"; url: string }>();
    bridgeMock.rotateRelayShareLink.mockReturnValueOnce(reset.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await screen.findByTestId("share-link-row-grant-link-1");
    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-create"));
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL);
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });

    const linkRow = screen.getByTestId("share-link-row-grant-link-1");
    await chooseLinkOption(user, linkRow, "Reset link");
    const confirmation = screen.getByTestId("share-link-confirmation");
    await user.click(within(confirmation).getByRole("button", { name: "Reset link" }));

    expect(within(confirmation).getByRole("button", { name: "Resetting…" })).toBeTruthy();
    expect(bridgeMock.rotateRelayShareLink).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-link-1",
      grantId: "grant-link-1",
      expectedDependentGrantIds: ["dependent-a", "dependent-z"],
    });

    await act(async () => {
      reset.resolve({ outcome: "rotated", url: LINK_URL_B });
    });

    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_B);
    expect(screen.queryByText(LINK_URL)).toBeNull();
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(3);
    });
  });

  it("ends with no dependents and no agents without asking, offers Undo on its row, clears its minted URL, and refreshes", async () => {
    const row = readableLink("grant-link-1", { shareId: "share-link-1" });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [row] })
      .mockResolvedValueOnce({ links: [row] })
      .mockResolvedValue({ links: [{ ...row, status: "revoked", revokedAtMs: CREATED_MS + 1 }] });
    const end = controllable<{ outcome: "ended"; undo: typeof UNDO }>();
    bridgeMock.revokeRelayShareLink.mockReturnValueOnce(end.promise);
    const undo = vi.fn();
    const shareRemovals = {
      removed: vi.fn(() => ({ run: undo, until: Date.now() + 600_000 })),
      failed: vi.fn(),
      agentDisconnected: vi.fn(),
    };
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
        shareRemovals={shareRemovals}
      />,
    );
    await screen.findByTestId("share-link-row-grant-link-1");
    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-create"));
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL);
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });

    const linkRow = screen.getByTestId("share-link-row-grant-link-1");
    await chooseLinkOption(user, linkRow, "End link");
    expect(await within(linkRow).findByText("Ending…")).toBeTruthy();
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    expect(bridgeMock.listRelayShareLinkAgents).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-link-1",
      grantId: "grant-link-1",
    });
    expect(bridgeMock.revokeRelayShareLink).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-link-1",
      grantId: "grant-link-1",
      expectedDependentGrantIds: [],
    });
    await act(async () => {
      end.resolve({ outcome: "ended", undo: UNDO });
    });

    expect(screen.queryByText(LINK_URL)).toBeNull();
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    const undoButton = await screen.findByTestId("share-link-undo-grant-link-1");
    expect(document.activeElement).toBe(undoButton);
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(3);
    });
    await user.click(screen.getByTestId("share-link-undo-grant-link-1"));
    expect(undo).toHaveBeenCalledOnce();
  });

  it("keeps B busy when a lifecycle success from A arrives late", async () => {
    const resetA = controllable<{ outcome: "rotated"; url: string }>();
    const endB = controllable<{ outcome: "ended"; undo: typeof UNDO }>();
    bridgeMock.rotateRelayShareLink.mockReturnValueOnce(resetA.promise);
    bridgeMock.revokeRelayShareLink.mockReturnValueOnce(endB.promise);
    bridgeMock.listRelayShareLinks.mockImplementation(
      async ({ workspaceId }: { workspaceId: string }) => ({
        links:
          workspaceId === "ws-a"
            ? [readableLink("grant-a", { shareId: "share-a" })]
            : [readableLink("grant-b", { shareId: "share-b" })],
      }),
    );
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-a"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    let row = await screen.findByTestId("share-link-row-grant-a");
    await chooseLinkOption(user, row, "Reset link");
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Reset link",
      }),
    );

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-b"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    row = await screen.findByTestId("share-link-row-grant-b");
    await chooseLinkOption(user, row, "End link");
    await waitFor(() => expect(bridgeMock.revokeRelayShareLink).toHaveBeenCalledOnce());

    await act(async () => {
      resetA.resolve({ outcome: "rotated", url: LINK_URL_A });
    });

    expect(screen.queryByText(LINK_URL_A)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(await within(row).findByText("Ending…")).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Link options" })).toBeNull();

    await act(async () => {
      endB.resolve({ outcome: "ended", undo: UNDO });
    });
    expect(screen.queryByText("Ending…")).toBeNull();
  });

  it("recovers a committed Create link after its response is lost", async () => {
    const create = controllable<LinkResult>();
    const committed = readableLink("committed-create", {
      shareId: "share-created",
      access: "comment",
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [] })
      .mockResolvedValueOnce({ links: [committed] });
    bridgeMock.createRelayShareLink.mockReturnValueOnce(create.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    await chooseNewLinkAccess(user, "Can comment");
    await user.click(await screen.findByTestId("share-link-create"));
    await act(async () => {
      create.reject(new Error("The Create link response was lost."));
    });

    expect(await screen.findByText("The Create link response was lost.")).toBeTruthy();
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    const committedRow = await screen.findByTestId("share-link-row-committed-create");
    await expectActiveLinkControls(user, committedRow, "Can comment");
    await openLinkDetails(user, committedRow);
    expect(screen.queryByTestId("share-link-url")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
    expect(bridgeMock.createRelayShareLink).toHaveBeenCalledTimes(1);
  });

  it("admits Add link only when the matching share still has an active grant", async () => {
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
      supportedLinkAccess: ["view", "comment"],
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
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    await openMoreLinks(user);
    const ended = await screen.findByTestId("share-link-group-share-ended");
    const named = screen.getByTestId("share-link-group-share-named");
    const pending = screen.getByTestId("share-link-group-share-pending");
    const otherEvidence = screen.getByTestId("share-link-group-share-other-evidence");
    const damaged = screen.getByTestId("share-link-group-share-damaged");

    for (const group of [ended, otherEvidence])
      expect(within(group).queryByRole("button", { name: "Link options" })).toBeNull();
    // A share whose links all ended keeps its comments and takes another link.
    for (const group of [named, pending])
      expect(await linkOptions(user, group)).toEqual(["Comments", "Add another link"]);
    expect(await linkOptions(user, damaged)).toEqual(["Comments", "Add another link", "End link"]);

    // No link works, so a new one is offered at once.
    expect(screen.getByTestId("share-link-create-section").textContent).toBe(
      "No linkCan viewCreate link",
    );

    await toggleComments(user, named);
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
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [viewRow] })
      .mockResolvedValueOnce({ links: [viewRow] })
      .mockResolvedValueOnce({ links: [commentRow] })
      .mockResolvedValue({ links: [viewRow] });
    bridgeMock.createRelayShareLink.mockResolvedValueOnce(linkResult(LINK_URL_A));
    bridgeMock.retuneRelayShareLink
      .mockResolvedValueOnce({ outcome: "widened", url: LINK_URL_B })
      .mockResolvedValueOnce({ outcome: "narrowed" });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await screen.findByTestId("share-link-row-retune-link");
    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-create"));
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_A);
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });

    let row = screen.getByTestId("share-link-row-retune-link");
    await chooseLinkAccess(user, row, "Can comment");
    let confirmation = screen.getByTestId("share-link-confirmation");
    await user.click(within(confirmation).getByRole("button", { name: "Turn on comments" }));
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_B);
    expect(screen.queryByText(LINK_URL_A)).toBeNull();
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

    row = screen.getByTestId("share-link-row-retune-link");
    await chooseLinkAccess(user, row, "Can view");
    confirmation = screen.getByTestId("share-link-confirmation");
    await user.click(within(confirmation).getByRole("button", { name: "Turn off comments" }));
    await vi.waitFor(() => {
      expect(bridgeMock.retuneRelayShareLink).toHaveBeenCalledTimes(2);
    });
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_B);
    expect(bridgeMock.retuneRelayShareLink).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-retune",
      grantId: "retune-link",
      access: "view",
      expectedDependentGrantIds: [],
    });
  });

  it("never shows an ended link's URL when the list fails to read again", async () => {
    const kept = readableLink("kept-end", {
      shareId: "share-kept-end",
      access: "view",
      url: LINK_URL_A,
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [kept] })
      .mockRejectedValueOnce(new Error("The relay did not answer."));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const row = await screen.findByTestId("share-link-row-kept-end");
    await chooseLinkOption(user, row, "End link");
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByTestId("share-link-url")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
  });

  it("retries one append intent, changes its key after an edit, and never adds early", async () => {
    const first = controllable<{ message: RelayShareDiscussionMessage }>();
    const third = controllable<{ message: RelayShareDiscussionMessage }>();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.appendRelayShareDiscussion
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("Retry failed."))
      .mockReturnValueOnce(third.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");
    const field = within(group).getByRole("textbox", { name: "Add a comment" });
    await user.type(field, "Keep this draft");
    const post = within(group).getByRole("button", { name: "Post" });
    await user.dblClick(post);
    expect(bridgeMock.appendRelayShareDiscussion).toHaveBeenCalledTimes(1);
    const firstPayload = bridgeMock.appendRelayShareDiscussion.mock.calls[0]?.[0];
    expect(firstPayload).toEqual({
      workspaceId: "ws-1",
      shareId: "share-1",
      body: "Keep this draft",
      idempotencyKey: expect.stringMatching(/^[\x20-\x7e]{1,64}$/u),
    });
    expect(
      Array.from(group.querySelectorAll("[data-comment-message-id]")).some((row) =>
        row.textContent?.includes("Keep this draft"),
      ),
    ).toBe(false);

    await act(async () => {
      first.reject(new Error("Post failed."));
    });
    expect(await within(group).findByText("dohc could not post the comment.")).toBeTruthy();
    expect((field as HTMLTextAreaElement).value).toBe("Keep this draft");
    await user.click(within(group).getByRole("button", { name: "Try again" }));
    expect(bridgeMock.appendRelayShareDiscussion).toHaveBeenCalledTimes(2);
    expect(bridgeMock.appendRelayShareDiscussion.mock.calls[1]?.[0]).toEqual(firstPayload);
    expect(await within(group).findByText("dohc could not post the comment.")).toBeTruthy();

    await user.type(field, "!");
    expect(within(group).queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(within(group).getByRole("button", { name: "Post" }));
    const editedPayload = bridgeMock.appendRelayShareDiscussion.mock.calls[2]?.[0];
    expect(editedPayload).toMatchObject({
      workspaceId: "ws-1",
      shareId: "share-1",
      body: "Keep this draft!",
    });
    expect(editedPayload.idempotencyKey).not.toBe(firstPayload.idempotencyKey);
    expect(
      Array.from(group.querySelectorAll("[data-comment-message-id]")).some((row) =>
        row.textContent?.includes("Keep this draft!"),
      ),
    ).toBe(false);
    await act(async () => {
      third.resolve({
        message: namedComment("settled-message", "Keep this draft!"),
      });
    });
    expect((field as HTMLTextAreaElement).value).toBe("");
    expect(within(group).getAllByText("Keep this draft!")).toHaveLength(1);
  });

  it.each([["interior", "hello\u0000world", "helloworld"]] as const)(
    "removes a %s NUL before an owner draft can post",
    async (_case, draft, visible) => {
      bridgeMock.listRelayShareLinks.mockResolvedValue({
        links: [readableLink("link-1", { shareId: "share-1" })],
      });
      const user = userEvent.setup();
      render(
        <RelayShareDialog
          workspaceId="ws-1"
          target={{ kind: "paths", paths: ["docs/plan.md"] }}
          onClose={() => {}}
        />,
      );
      const group = await openOwnerComments(user, "share-1");
      const field = within(group).getByRole("textbox", { name: "Add a comment" });

      fireEvent.change(field, { target: { value: draft } });

      expect((field as HTMLTextAreaElement).value).toBe(visible);
      expect(
        within(group).queryByText("This comment is too long. Shorten it before posting."),
      ).toBeNull();
      const post = within(group).getByRole("button", { name: "Post" });
      expect(post.hasAttribute("disabled")).toBe(false);
      await user.click(post);

      expect(bridgeMock.appendRelayShareDiscussion).toHaveBeenCalledTimes(1);
      const payload = bridgeMock.appendRelayShareDiscussion.mock.calls[0]?.[0];
      expect(payload).toMatchObject({
        workspaceId: "ws-1",
        shareId: "share-1",
        body: visible,
      });
      expect(payload?.body).not.toContain("\u0000");
    },
  );

  it("reconciles a lost delete response from the authoritative tombstone and refreshed activity revision", async () => {
    const live = namedComment("message-1", "Delete after commit");
    const tombstone: RelayShareDiscussionMessage = {
      messageId: "message-1",
      createdAtMs: CREATED_MS,
      deleted: true,
      author: { kind: "named", displayName: "Owner Name" },
    };
    const reconciliation = controllable<DiscussionPage>();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(discussionPage([live], { activityRevision: 11 }))
      .mockReturnValueOnce(reconciliation.promise);
    bridgeMock.deleteRelayShareDiscussionMessage.mockRejectedValueOnce(
      new Error("response lost after commit"),
    );
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");
    const row = await within(group).findByTestId("share-comment-message-1");
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(1);
    });
    const oldPoll = bridgeMock.pollRelayShareDiscussionActivity.mock.calls[0]![0];

    await user.click(within(row).getByRole("button", { name: "Delete comment" }));
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Delete comment",
      }),
    );

    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(2);
    });
    expect(within(group).queryByText("dohc could not complete that change.")).not.toBeNull();
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
    });
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: oldPoll.pollId,
    });
    expect(within(group).getByText("Delete after commit")).toBeTruthy();

    await act(async () => {
      reconciliation.resolve(discussionPage([tombstone], { activityRevision: 27 }));
    });
    expect(await within(group).findByText("Comment deleted by the owner")).toBeTruthy();
    expect(within(group).queryByText("Delete after commit")).toBeNull();
    expect(within(group).queryByText("dohc could not complete that change.")).toBeNull();
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        workspaceId: "ws-1",
        shareId: "share-1",
        since: 27,
      }),
    );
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
        linkComment("hostile-link", "**literal Markdown**", {
          displayName: `Link ${hostileName}`,
        }),
      ]),
    );
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");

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

  it("keeps two live owner discussions isolated through deltas, history, cancellation, and a workspace switch", async () => {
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
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const groupA = await openOwnerComments(user, "share-a");
    const groupB = await openOwnerComments(user, "share-b");

    expect(await within(groupA).findByText("A older")).toBeTruthy();
    expect(within(groupA).getByText("A newest")).toBeTruthy();
    expect(await within(groupB).findByText("B only")).toBeTruthy();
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
    const b0 = await activityCall("share-b", 0);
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
    expect(within(groupB).queryByText("A external")).toBeNull();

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
    expect(
      await within(groupA).findByText(
        "Link comments are paused. People with links can still read everything.",
      ),
    ).toBeTruthy();
    expect(within(groupA).getByRole("button", { name: "Unblock" })).toBeTruthy();
    expect(within(groupB).queryByRole("button", { name: "Unblock" })).toBeNull();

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
      expect(
        within(groupA).queryByText(
          "Link comments are paused. People with links can still read everything.",
        ),
      ).toBeNull();
    });
    expect(within(groupA).getByRole("button", { name: "Block" })).toBeTruthy();
    expect(within(groupB).getByText("B only")).toBeTruthy();

    await user.click(within(groupA).getByRole("button", { name: "Show more comments" }));
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-a",
      direction: "newest-first",
      cursor: "older-a",
    });
    expect(await within(groupA).findByText("A ancient")).toBeTruthy();
    expect(within(groupA).queryByText("A external")).toBeNull();
    expect(
      within(groupA).queryByText(
        "Link comments are paused. People with links can still read everything.",
      ),
    ).toBeNull();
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

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-2"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByTestId("share-link-group-share-c")).toBeTruthy();
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: a5.payload.pollId,
    });
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: b0.payload.pollId,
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

  it("ignores promotion after a workspace change and revoke after unmount", async () => {
    const promotion = controllable<{
      grantId: string;
      access: "comment";
      generation: number;
      status: "active";
      revokedAtMs: null;
      parentGrantId: null;
    }>();
    const revoke = controllable<{
      grantId: string;
      access: "comment";
      generation: number;
      status: "revoked";
      revokedAtMs: number;
      parentGrantId: null;
    }>();
    bridgeMock.listRelayShareLinks.mockImplementation(
      async ({ workspaceId }: { workspaceId: string }) => ({
        links:
          workspaceId === "ws-a"
            ? [
                readableLink("parent-a", {
                  shareId: "share-a",
                  dependents: [dependent("dependent-a", "a@example.test", "user-a", "comment")],
                }),
              ]
            : [readableLink("parent-b", { shareId: "share-b" })],
        supportedLinkAccess: ["view", "comment"],
        independentGrants:
          workspaceId === "ws-a"
            ? []
            : [
                independentGrant("independent-b", {
                  workspaceId: "ws-b",
                  shareId: "share-b",
                  recipientEmail: "b@example.test",
                }),
              ],
      }),
    );
    bridgeMock.promoteRelayShareGrant.mockReturnValueOnce(promotion.promise);
    bridgeMock.revokeRelayShareGrant.mockReturnValueOnce(revoke.promise);
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-a"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await openOwnerComments(user, "share-a");
    await choosePersonOption(
      user,
      await screen.findByTestId("share-dependent-dependent-a"),
      "Make independent",
    );
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Make independent",
      }),
    );
    expect(bridgeMock.promoteRelayShareGrant).toHaveBeenCalledTimes(1);

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-b"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await openOwnerComments(user, "share-b");
    const callsBeforePromotionSettles = bridgeMock.listRelayShareLinks.mock.calls.length;
    await act(async () => {
      promotion.resolve({
        grantId: "dependent-a",
        access: "comment",
        generation: 2,
        status: "active",
        revokedAtMs: null,
        parentGrantId: null,
      });
    });
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(callsBeforePromotionSettles);

    const independent = await screen.findByTestId("share-independent-independent-b");
    await choosePersonOption(user, independent, "Remove access");
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledOnce();
    const callsBeforeUnmount = bridgeMock.listRelayShareLinks.mock.calls.length;
    view.unmount();
    await act(async () => {
      revoke.resolve({
        grantId: "independent-b",
        access: "comment",
        generation: 3,
        status: "revoked",
        revokedAtMs: CREATED_MS + 1,
        parentGrantId: null,
      });
    });
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(callsBeforeUnmount);
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();
  });
});

describe("people and links on one surface", () => {
  const PLAN: RelayShareTarget = { kind: "paths", paths: ["docs/plan.md"] };

  it("hands the shell an answer that comes after Share closed, with a Try again that sends again", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("late", "late@dohc.test")]),
    );
    const sending = controllable<unknown>();
    bridgeMock.resendRelayShareInvitation.mockReturnValueOnce(sending.promise);
    const report = vi.fn<ReportShellFailure>();
    const clear = vi.fn<(identity: string) => void>();
    const user = userEvent.setup();
    const view = render(
      <ShellErrorReporter.Provider value={report}>
        <ShellNoticeClear.Provider value={clear}>
          <RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />
        </ShellNoticeClear.Provider>
      </ShellErrorReporter.Provider>,
    );
    await choosePersonOption(
      user,
      await screen.findByTestId("share-invited-late"),
      "Resend invitation",
    );
    view.unmount();

    await act(async () => sending.resolve({ invitationEmail: "recent" }));
    expect(report).toHaveBeenCalledExactlyOnceWith({
      message: "dohc could not email late@dohc.test their invitation.",
      cause: new Error("Sent recently. Wait a minute before trying again."),
      identity: "share-invitation-email:late",
      retry: expect.any(Function),
    });

    const down = new Error("relay down");
    bridgeMock.resendRelayShareInvitation.mockRejectedValueOnce(down);
    await act(async () => report.mock.calls[0]![0].retry!());
    expect(bridgeMock.resendRelayShareInvitation).toHaveBeenLastCalledWith({
      workspaceId: "ws-1",
      shareId: "share-late",
      grantId: "late",
    });
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[1]![0]).toMatchObject({
      cause: down,
      identity: "share-invitation-email:late",
    });

    bridgeMock.resendRelayShareInvitation.mockResolvedValueOnce({ invitationEmail: "sent" });
    await act(async () => report.mock.calls[1]![0].retry!());
    expect(bridgeMock.resendRelayShareInvitation).toHaveBeenCalledTimes(3);
    expect(clear).toHaveBeenCalledExactlyOnceWith("share-invitation-email:late");
    expect(report).toHaveBeenCalledTimes(2);
  });

  it("removes a person's access from their menu, and hands Undo to the shell", async () => {
    const both = sharingAccess([
      invitedRow("ana", "ana@dohc.test"),
      invitedRow("ben", "ben@dohc.test"),
    ]);
    bridgeMock.listSharingAccess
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

  it("says under the person that the removal was refused, with Try again, and tells the shell nothing", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test")]),
    );
    bridgeMock.revokeRelayShareGrant.mockRejectedValueOnce(new Error("relay down"));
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

    const ana = await screen.findByTestId("share-invited-ana");
    await choosePersonOption(user, ana, "Remove access");
    const error = await within(ana).findByTestId("share-remove-error-ana");
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toBe(
      "dohc could not end ana@dohc.test's access to docs/plan.md. relay down",
    );
    expect(shareRemovals.failed).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByTestId<HTMLButtonElement>("share-person-access-ana").disabled).toBe(false),
    );

    await user.click(within(ana).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(shareRemovals.removed).toHaveBeenCalledTimes(1));
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledTimes(2);
    expect(bridgeMock.revokeRelayShare).not.toHaveBeenCalled();
    expect(shareRemovals.failed).not.toHaveBeenCalled();
    expect(screen.queryByTestId("share-invited-ana")).toBeNull();
  });

  it("changes a person's access from their row, in place", async () => {
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(sharingAccess([invitedRow("ana", "ana@dohc.test")]))
      .mockResolvedValue(
        sharingAccess([invitedRow("ana", "ana@dohc.test", { access: "edit", generation: 2 })]),
      );
    const change = controllable<unknown>();
    bridgeMock.retuneRelayShareGrant.mockReturnValue(change.promise);
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const access = await screen.findByTestId("share-person-access-ana");
    expect(access.textContent).toBe("Can view");
    await user.click(access);
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));

    expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      shareId: "share-ana",
      grantId: "ana",
      access: "edit",
    });
    expect((screen.getByTestId("share-person-access-ana") as HTMLButtonElement).disabled).toBe(
      true,
    );
    await act(async () => {
      change.resolve({
        grantId: "ana",
        access: "edit",
        generation: 2,
        status: "active",
        revokedAtMs: null,
        parentGrantId: null,
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId("share-person-access-ana").textContent).toBe("Can edit"),
    );
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    expect(screen.getAllByTestId(/^share-invited-(?!options)/u)).toHaveLength(1);
  });

  it("never shows one selection's invited people under another", async () => {
    const slow = controllable<ReturnType<typeof sharingAccess>>();
    bridgeMock.listSharingAccess.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(
      sharingAccess([
        invitedRow("other", "other@dohc.test", {
          selector: { paths: ["docs/other.md"], versionId: null },
        }),
      ]),
    );
    const view = render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    await waitFor(() => expect(bridgeMock.listSharingAccess).toHaveBeenCalledTimes(1));

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/other.md"] }}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByTestId("share-invited-other")).toBeTruthy();
    await act(async () => slow.resolve(sharingAccess([invitedRow("ana", "ana@dohc.test")])));
    expect(screen.queryByTestId("share-invited-ana")).toBeNull();
    expect(screen.getByTestId("share-invited-other")).toBeTruthy();
  });
});

describe("advertised public Edit release", () => {
  it("does not offer Edit for a pinned version even when advertised", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [],
      independentGrants: [],
      supportedLinkAccess: ["view", "comment", "edit"],
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-7", versionName: "review" }}
        onClose={() => {}}
      />,
    );
    expect(await newLinkLevels(user)).toEqual([
      "Can viewCan read, not change.",
      "Can commentCan read and comment.",
    ]);
  });
});

describe("sharing that cannot work yet", () => {
  const PLAN: RelayShareTarget = { kind: "paths", paths: ["docs/plan.md"] };
  const formControls = () => [
    screen.getByTestId("share-access"),
    screen.getByTestId("share-email"),
    screen.getByTestId("share-create"),
  ];

  it.each([
    {
      reason: "not-synced",
      cloud: { connected: true, workspaceSynced: false, workspaceSyncConnected: false },
      words: ["Sharing needs sync."],
      action: "Set up sync",
      runs: "openSyncSettings",
    },
    {
      reason: "signed-out",
      cloud: { connected: false, workspaceSynced: true, workspaceSyncConnected: false },
      words: ["Not connected to sync.example.org.", "Others may have access."],
      action: "Connect server",
      runs: "connect",
    },
    {
      reason: "other-account",
      cloud: { connected: true, workspaceSynced: true, workspaceSyncConnected: false },
      words: [`${SYNC_UNCONFIRMED_ACCOUNT} Resume sync to share.`],
      action: "Sync and sharing",
      runs: "openSyncSettings",
    },
  ] as const)("$reason: says why, hides the forms, and offers $action", async (held) => {
    const context = accessContextFor(held.cloud);
    const onClose = vi.fn();
    const onStartSetup = vi.fn();
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={PLAN}
        onClose={onClose}
        onStartSetup={onStartSetup}
        accessContext={context}
        server="https://sync.example.org"
      />,
    );

    const setup = screen.getByTestId("share-setup");
    expect(setup.dataset.reason).toBe(held.reason);
    expect([...setup.querySelectorAll("p")].map((line) => line.textContent)).toEqual(held.words);
    expect(setup.closest(".hidden")).toBeNull();
    for (const control of formControls()) expect(control.closest(".hidden")).not.toBeNull();
    expect(modalFocusableElements(document.body)).not.toContain(formControls()[2]);

    await user.click(within(setup).getByRole("button", { name: held.action }));
    expect(onStartSetup).toHaveBeenCalledOnce();
    expect(context[held.runs]).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onStartSetup.mock.invocationCallOrder[0]).toBeLessThan(
      onClose.mock.invocationCallOrder[0]!,
    );
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(context[held.runs]).mock.invocationCallOrder[0]!,
    );
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    expect(bridgeMock.listRelayShareLinks).not.toHaveBeenCalled();
    expect(bridgeMock.listSharingAccess).not.toHaveBeenCalled();
    expect(bridgeMock.requestAccessRefresh).not.toHaveBeenCalled();
  });
});

describe("an app that uses a Collection", () => {
  const appFiles: Record<string, string> = {
    "budget/dataset.json": JSON.stringify({
      formatVersion: 2,
      datasetId: "11111111-1111-4111-8111-111111111111",
      name: "Budget",
      tables: [
        {
          name: "Items",
          sqlName: "items",
          primaryKey: "id",
          fields: [{ name: "ID", sqlColumn: "id", type: "text" }],
        },
      ],
      operations: [{ name: "listItems", table: "items", kind: "read", fields: ["id"] }],
    }),
  };
  const site = (
    root: string,
    declaredCollections?: { datasetPaths: string[]; collectionPaths: string[] },
  ) => ({
    root,
    authority: { kind: "workspace" },
    ...(declaredCollections ? { declaredCollections } : {}),
  });

  beforeEach(() => {
    bridgeMock.listSites.mockResolvedValue({
      sites: [
        site("trip/app", { datasetPaths: ["budget/dataset.json"], collectionPaths: [] }),
        site("signup/app", { datasetPaths: [], collectionPaths: ["signup/responses"] }),
        site("odd"),
      ],
    });
    bridgeMock.readWorkspaceText.mockImplementation(
      async ({ relativePath }: { relativePath: string }) => {
        const text = appFiles[relativePath];
        if (text === undefined) throw new Error("missing");
        return { text, truncated: false, contentHash: null };
      },
    );
  });

  it("names unshared rules files in visible text and keeps the selected share unchanged", async () => {
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["trip/app"] }}
        onClose={() => {}}
      />,
    );
    const notice = await screen.findByTestId("share-app-notice");
    expect(notice.textContent).toBe(
      "The app in trip/app uses the Budget Collection. Recipients get app files, not live records. Its rules files stay outside this share (budget/dataset.json, budget/schema.sql, budget/operations.js).",
    );
    await user.click(screen.getByTestId("share-link-create"));
    expect(bridgeMock.createRelayShareLink).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      paths: ["trip/app"],
      access: "view",
    });
  });

  it("shows Try again when checking app Collections fails and recovers on retry", async () => {
    bridgeMock.listSites.mockRejectedValueOnce(new Error("disk busy"));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["trip/app"] }}
        onClose={() => {}}
      />,
    );
    const failed = await screen.findByTestId("share-app-notice-failed");
    expect(failed.textContent).toContain(
      "dohc could not check whether this share includes an app's Collection.",
    );
    await user.click(within(failed).getByRole("button", { name: "Try again" }));
    expect((await screen.findByTestId("share-app-notice")).textContent).toContain(
      "The app in trip/app uses the Budget Collection.",
    );
  });

  it("widens a link in place keeping its URL and manages dependent grants including Comment restoration", async () => {
    const viewLink = readableLink("in-place-link", {
      shareId: "share-in-place",
      access: "view",
      url: LINK_URL_A,
      dependents: [dependent("dep-in-place", "dep@example.test", "user-dep", "view")],
    });
    const commentLink = readableLink("in-place-link", {
      shareId: "share-in-place",
      access: "comment",
      url: LINK_URL_A,
      dependents: [dependent("dep-in-place", "dep@example.test", "user-dep", "view")],
    });
    const commentLinkWithCommentDep = readableLink("in-place-link", {
      shareId: "share-in-place",
      access: "comment",
      url: LINK_URL_A,
      dependents: [dependent("dep-in-place", "dep@example.test", "user-dep", "comment")],
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [viewLink],
        supportedLinkAccess: ["view", "comment", "edit"],
        preservesUrlOnWiden: true,
        independentGrants: [],
      })
      .mockResolvedValueOnce({
        links: [commentLink],
        supportedLinkAccess: ["view", "comment", "edit"],
        preservesUrlOnWiden: true,
        independentGrants: [],
      })
      .mockResolvedValue({
        links: [commentLinkWithCommentDep],
        supportedLinkAccess: ["view", "comment", "edit"],
        preservesUrlOnWiden: true,
        independentGrants: [],
      });
    bridgeMock.retuneRelayShareLink.mockResolvedValueOnce({ outcome: "widened" });
    bridgeMock.retuneRelayShareGrant.mockResolvedValueOnce({
      grantId: "dep-in-place",
      access: "comment",
      generation: 2,
    });
    bridgeMock.revokeRelayShareGrant.mockResolvedValueOnce({
      undo: { undoId: "undo-dep", expiresAtMs: Date.now() + 60_000 },
    });

    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const linkRow = await screen.findByTestId("share-link-row-in-place-link");
    await chooseLinkAccess(user, linkRow, "Can comment");
    const confirmation = screen.getByTestId("share-link-confirmation");
    expect(confirmation.textContent).toContain("The same link and published apps keep working.");
    await user.click(within(confirmation).getByRole("button", { name: "Turn on comments" }));
    await vi.waitFor(() =>
      expect(bridgeMock.retuneRelayShareLink).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        shareId: "share-in-place",
        grantId: "in-place-link",
        access: "comment",
        expectedDependentGrantIds: ["dep-in-place"],
        preserveUrl: true,
      }),
    );

    // Dependent grant on a Comment link can be raised from View to Comment (and cannot pick Edit).
    const depRow = await screen.findByTestId("share-dependent-dep-in-place");
    await user.click(within(depRow).getByTestId("share-person-access-dep-in-place"));
    expect(screen.queryByTestId("share-person-access-dep-in-place-edit")).toBeNull();
    await user.click(await screen.findByTestId("share-person-access-dep-in-place-comment"));
    await vi.waitFor(() =>
      expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        shareId: "share-in-place",
        grantId: "dep-in-place",
        access: "comment",
      }),
    );

    await user.click(within(depRow).getByTestId("share-person-access-dep-in-place"));
    await user.click(await screen.findByTestId("share-remove-dep-in-place"));
    await vi.waitFor(() =>
      expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        shareId: "share-in-place",
        grantId: "dep-in-place",
      }),
    );
  });
});
