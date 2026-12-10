// @vitest-environment jsdom
import {
  ListRelayShareLinksResult,
  type RelayShareDiscussionMessage,
  type RelayShareGrantedRow,
} from "../ipc/bridgeContract";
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
const RELAY_READS = "The sync relay can read this content.";
const VERSION_WARNING = `The link shows this version as it is now. ${RELAY_READS}`;
const PATHS_WARNING = `The link includes files added later. ${RELAY_READS}`;

// The line under the invite field once a person is invited.
const INVITED = /^Invited .*send it to them\.$/;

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

function shortDate(value: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "short" }).format(value);
}

function shortTimestamp(value: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  }).format(value);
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

// A person on a share that has links, as the Sharing listing holds them.
function onLinkShareRow(
  grantId: string,
  recipientEmail: string,
  overrides: Record<string, unknown> = {},
) {
  return invitedRow(grantId, recipientEmail, {
    via: "dependent",
    shareId: "share-1",
    recipientUserId: `user-${grantId}`,
    access: "comment",
    generation: 2,
    ...overrides,
  });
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

async function addLinkWith(user: User, group: HTMLElement, name: AccessWords) {
  const shareId = group.getAttribute("data-testid")!.replace("share-link-group-", "");
  await chooseLinkOption(user, group, "Add another link");
  if (name !== "Can view")
    await chooseNewLinkAccess(user, name, `share-link-add-access-${shareId}`);
  await user.click(screen.getByTestId(`share-link-add-submit-${shareId}`));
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

// Copy invitation sits in the person's menu, under the levels.
async function copyInvitation(user: User, grantId: string) {
  await user.click(await screen.findByTestId(`share-person-access-${grantId}`));
  await user.click(await screen.findByTestId(`share-copy-invitation-${grantId}`));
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

async function chooseEmailAccess(user: ReturnType<typeof userEvent.setup>, level: "view" | "edit") {
  await user.click(screen.getByTestId("share-access"));
  await user.click(await screen.findByTestId(`share-access-${level}`));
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
  function emailResult(shareId: string) {
    return {
      shareId,
      shareCode: `dohc-share:${shareId}:http://relay.test`,
      recipientEmail: "friend@dohc.test",
    };
  }

  const emailScopeChanges: Array<{
    name: string;
    initial: RelayShareTarget;
    next: RelayShareTarget;
    nextWorkspaceId: string;
  }> = [
    {
      name: "paths",
      initial: { kind: "paths", paths: ["docs/a.md"] },
      next: { kind: "paths", paths: ["docs/b.md"] },
      nextWorkspaceId: "ws-1",
    },
    {
      name: "target kind",
      initial: { kind: "paths", paths: ["docs/a.md"] },
      next: { kind: "version", versionId: "version-a" },
      nextWorkspaceId: "ws-1",
    },
    {
      name: "version",
      initial: { kind: "version", versionId: "version-a" },
      next: { kind: "version", versionId: "version-b" },
      nextWorkspaceId: "ws-1",
    },
    {
      name: "workspace",
      initial: { kind: "paths", paths: ["docs/a.md"] },
      next: { kind: "paths", paths: ["docs/a.md"] },
      nextWorkspaceId: "ws-2",
    },
  ];

  describe.each(emailScopeChanges)("email scope changes by $name", (scope) => {
    it.each(["success", "failure"] as const)(
      "ignores an old create %s while the current share is pending",
      async (outcome) => {
        const oldCreate = controllable<ReturnType<typeof emailResult>>();
        const currentCreate = controllable<ReturnType<typeof emailResult>>();
        bridgeMock.createRelayShare
          .mockReturnValueOnce(oldCreate.promise)
          .mockReturnValueOnce(currentCreate.promise);
        const user = userEvent.setup();
        const onClose = vi.fn();
        const view = render(
          <RelayShareDialog workspaceId="ws-1" target={scope.initial} onClose={onClose} />,
        );
        try {
          await user.type(screen.getByTestId("share-email"), "friend@dohc.test");
          await user.click(screen.getByTestId("share-create"));
          expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce();

          view.rerender(
            <RelayShareDialog
              workspaceId={scope.nextWorkspaceId}
              target={scope.next}
              onClose={onClose}
            />,
          );
          expect((screen.getByTestId("share-email") as HTMLInputElement).value).toBe("");
          await user.type(screen.getByTestId("share-email"), "friend@dohc.test");
          await user.click(screen.getByTestId("share-create"));
          expect(bridgeMock.createRelayShare).toHaveBeenNthCalledWith(2, {
            workspaceId: scope.nextWorkspaceId,
            recipientEmail: "friend@dohc.test",
            access: "view",
            ...(scope.next.kind === "version"
              ? { versionId: scope.next.versionId }
              : { paths: scope.next.paths }),
          });

          await act(async () => {
            if (outcome === "success") oldCreate.resolve(emailResult("old"));
            else oldCreate.reject(new Error("Old share failed."));
          });
          expect(screen.queryByText(INVITED)).toBeNull();
          expect(screen.queryByTestId("share-error")).toBeNull();
          expect((screen.getByTestId("share-create") as HTMLButtonElement).disabled).toBe(true);
          expect(screen.getByTestId("share-create").textContent).toBe("Inviting…");

          await act(async () => currentCreate.resolve(emailResult("current")));
          expect(screen.getByText(INVITED)).toBeTruthy();
          await user.click(screen.getByTestId("share-invitation-copy"));
          expect(writeText).toHaveBeenCalledExactlyOnceWith(emailResult("current").shareCode);
          expect(screen.queryByTestId("share-error")).toBeNull();
        } finally {
          view.unmount();
          await act(async () => {
            oldCreate.resolve(emailResult("old"));
            currentCreate.resolve(emailResult("current"));
            await Promise.allSettled([oldCreate.promise, currentCreate.promise]);
          });
        }
      },
    );
  });

  it("does not mark a later invitation copied when an old copy finishes", async () => {
    const oldCopy = controllable<void>();
    bridgeMock.createRelayShare
      .mockResolvedValueOnce(emailResult("old"))
      .mockResolvedValueOnce(emailResult("current"));
    writeText.mockReturnValueOnce(oldCopy.promise);
    const user = userEvent.setup();
    const onClose = vi.fn();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/a.md"] }}
        onClose={onClose}
      />,
    );
    try {
      await user.type(screen.getByTestId("share-email"), "friend@dohc.test");
      await user.click(screen.getByTestId("share-create"));
      await user.click(await screen.findByTestId("share-invitation-copy"));
      expect(writeText).toHaveBeenCalledWith(emailResult("old").shareCode);

      view.rerender(
        <RelayShareDialog
          workspaceId="ws-1"
          target={{ kind: "paths", paths: ["docs/b.md"] }}
          onClose={onClose}
        />,
      );
      expect(screen.queryByTestId("share-invitation-copy")).toBeNull();
      await user.type(screen.getByTestId("share-email"), "friend@dohc.test");
      await user.click(screen.getByTestId("share-create"));
      const copy = await screen.findByTestId("share-invitation-copy");
      await act(async () => oldCopy.resolve());
      expect(copy.textContent).toBe("Copy invitation");
      await user.click(copy);
      expect(writeText).toHaveBeenLastCalledWith(emailResult("current").shareCode);
      await waitFor(() => expect(copy.textContent).toBe("Invitation copied"));
    } finally {
      view.unmount();
      await act(async () => {
        oldCopy.resolve();
        await oldCopy.promise;
      });
    }
  });

  it.each<{ name: string; initial: RelayShareTarget; equivalent: RelayShareTarget }>([
    {
      name: "equivalent paths and a new label",
      initial: { kind: "paths", paths: ["docs/a.md", "docs/b.md"], label: "Before" },
      equivalent: {
        kind: "paths",
        paths: ["docs\\b.md", "docs/./a.md", "docs/tmp/../a.md"],
        label: "After",
      },
    },
    {
      name: "the same version with a new name",
      initial: { kind: "version", versionId: "version-a", versionName: "Before" },
      equivalent: { kind: "version", versionId: "version-a", versionName: "After" },
    },
  ])("keeps email state and pending work across $name", async ({ initial, equivalent }) => {
    const create = controllable<ReturnType<typeof emailResult>>();
    const copy = controllable<void>();
    bridgeMock.createRelayShare.mockReturnValueOnce(create.promise);
    writeText.mockReturnValueOnce(copy.promise);
    const user = userEvent.setup();
    const onClose = vi.fn();
    const view = render(<RelayShareDialog workspaceId="ws-1" target={initial} onClose={onClose} />);
    try {
      await user.type(screen.getByTestId("share-email"), "friend@dohc.test");
      await chooseEmailAccess(user, "edit");
      view.rerender(<RelayShareDialog workspaceId="ws-1" target={equivalent} onClose={onClose} />);
      expect((screen.getByTestId("share-email") as HTMLInputElement).value).toBe(
        "friend@dohc.test",
      );
      expect(screen.getByTestId("share-access").textContent).toBe("Can edit");
      await user.click(screen.getByTestId("share-create"));
      expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce();

      view.rerender(<RelayShareDialog workspaceId="ws-1" target={initial} onClose={onClose} />);
      await act(async () => create.resolve(emailResult("current")));
      expect(screen.getByText(INVITED)).toBeTruthy();
      expect(screen.getByTestId("share-access").textContent).toBe("Can edit");
      await user.click(screen.getByTestId("share-invitation-copy"));
      expect(writeText).toHaveBeenLastCalledWith(emailResult("current").shareCode);
      view.rerender(<RelayShareDialog workspaceId="ws-1" target={equivalent} onClose={onClose} />);
      await act(async () => copy.resolve());
      expect(screen.getByText(INVITED)).toBeTruthy();
      await waitFor(() =>
        expect(screen.getByTestId("share-invitation-copy").textContent).toBe("Invitation copied"),
      );
      expect(bridgeMock.createRelayShare).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
      await act(async () => {
        create.resolve(emailResult("current"));
        copy.resolve();
        await Promise.allSettled([create.promise, copy.promise]);
      });
    }
  });

  it("shows the email form and the links on one surface, with nothing to switch between", async () => {
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    expect(screen.queryByRole("radiogroup", { name: "Share with" })).toBeNull();
    expect(screen.getByLabelText("Invite by email")).toBe(screen.getByTestId("share-email"));
    expect(screen.getByRole("heading", { name: "Anyone with the link" })).toBeTruthy();
    expect(await screen.findByTestId("share-link-create")).toBeTruthy();
    expect(screen.queryByTestId("share-people")).toBeNull();
  });

  it("names what it shares in its title, and cuts a long name in the middle", async () => {
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/2026/quarterly-product-plan.csv"] }}
        onClose={() => {}}
      />,
    );
    const title = screen.getByRole("heading", { level: 2 });
    expect(title.textContent).toBe("Share quarterly-product-plan.csv");
    expect(title.getAttribute("aria-label")).toBe("Share quarterly-product-plan.csv");
    expect(within(title).getByTitle("docs/2026/quarterly-product-plan.csv").textContent).toBe(
      "quarterly-product-plan.csv",
    );
    expect(within(title).getByText("-plan.csv")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["Trip to Kyoto.md"] }}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Share Trip to Kyoto");

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/a.md", "docs/b.md"] }}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Share 2 items");
    expect(screen.getByTitle("docs/a.md, docs/b.md")).toBeTruthy();

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["sites/trip"], label: "Trip" }}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Share Trip");
  });

  it("creates a version share addressed by version id, and stays open for the next person", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-7", versionName: "review" }}
        onClose={onClose}
      />,
    );
    expect(screen.getByRole("heading", { name: 'Share version "review"' })).toBeTruthy();

    const field = screen.getByTestId<HTMLInputElement>("share-email");
    await user.type(field, "friend@dohc.test");
    await user.click(screen.getByTestId("share-create"));
    expect(bridgeMock.createRelayShare).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      recipientEmail: "friend@dohc.test",
      access: "view",
      versionId: "version-7",
    });
    expect((await screen.findByText(INVITED)).textContent).toBe(
      "Invited friend@dohc.test. Copy the invitation and send it to them.",
    );
    expect(field.value).toBe("");
    expect(document.activeElement).toBe(field);
    expect(
      within(await screen.findByTestId("share-invited-grant-1")).getByText("friend@dohc.test"),
    ).toBeTruthy();
    expect(screen.queryByTestId("share-done")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("offers a link at View or Comment, and says what a link gives where its level is chosen", async () => {
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const row = await screen.findByTestId("share-link-create-section");
    expect(row.textContent).toBe("No linkCan viewCreate link");
    expect(screen.queryByText(PATHS_WARNING)).toBeNull();
    expect(await newLinkLevels(user)).toEqual([
      "Can viewCan read, not change.",
      "Can commentCan read and comment.",
    ]);
    await user.click(screen.getByTestId("share-link-create-access"));
    expect(screen.getByText(PATHS_WARNING).tagName).toBe("P");
    await user.keyboard("{Escape}");
    expect(screen.queryByText(PATHS_WARNING)).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("share-link-create-access"));
    expect(screen.queryByText(/Settings/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Link options" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Reset|End link/ })).toBeNull();
  });

  it("says a version link shows the version as it is now", async () => {
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-7", versionName: "review" }}
        onClose={() => {}}
      />,
    );

    await user.click(await screen.findByTestId("share-link-create-access"));
    expect(screen.getByText(VERSION_WARNING).tagName).toBe("P");
    expect(screen.queryByText(PATHS_WARNING)).toBeNull();
  });

  it("says nothing about a link until the links are read", async () => {
    const read = controllable<{ links: LinkRow[] }>();
    bridgeMock.listRelayShareLinks.mockReturnValueOnce(read.promise);
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole("heading", { name: "Anyone with the link" })).toBeTruthy();
    expect(screen.queryByText("No link")).toBeNull();
    expect(screen.queryByTestId("share-link-create")).toBeNull();

    await act(async () => read.resolve({ links: [readableLink("kept", { url: LINK_URL })] }));
    expect(await screen.findByTestId("share-link-row-kept")).toBeTruthy();
    expect(screen.queryByText("No link")).toBeNull();
    expect(screen.queryByTestId("share-link-create")).toBeNull();
  });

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

  it("stops a repeated inventory cursor and offers Retry", async () => {
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [], nextCursor: "repeated-page" })
      .mockResolvedValueOnce({ links: [], nextCursor: "repeated-page" });
    userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    expect((await screen.findByRole("alert")).textContent).toBe("dohc could not load all links.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
  });

  it("publishes inventory only after the last page arrives", async () => {
    const lastPage = controllable<{ links: LinkRow[] }>();
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [readableLink("first-page-visible")],
        nextCursor: "last-page",
      })
      .mockReturnValueOnce(lastPage.promise);
    userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByTestId("share-link-row-first-page-visible")).toBeNull();
    expect(screen.getByText("Loading links…")).toBeTruthy();

    await act(async () => {
      lastPage.resolve({ links: [] });
    });
    expect(await screen.findByTestId("share-link-row-first-page-visible")).toBeTruthy();
  });

  it("shows only exact selector matches in lifecycle order and appends active damaged rows", async () => {
    const resetAt = CREATED_MS + 86_400_000;
    const usedAt = CREATED_MS + 172_800_000;
    const endedAt = CREATED_MS + 259_200_000;
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("ended", {
          status: "revoked",
          revokedAtMs: endedAt,
          lastUsedAtMs: usedAt,
          selector: {
            paths: ["assets/map.png", "docs/plan.md"],
            versionId: null,
          },
        }),
        readableLink("active-reset", {
          url: null,
          urlIssuedAtMs: resetAt,
          selector: {
            paths: ["./docs/plan.md", "assets\\map.png"],
            versionId: null,
          },
        }),
        readableLink("active-used", {
          lastUsedAtMs: usedAt,
          selector: {
            paths: ["assets/map.png", "docs/plan.md"],
            versionId: null,
          },
        }),
        readableLink("subset", {
          selector: { paths: ["docs/plan.md"], versionId: null },
        }),
        readableLink("overlap", {
          selector: {
            paths: ["docs/plan.md", "notes/other.md"],
            versionId: null,
          },
        }),
        readableLink("unrelated", {
          selector: { paths: ["notes/other.md"], versionId: null },
        }),
        readableLink("version-row", {
          selector: { paths: [], versionId: "version-7" },
        }),
        damagedLink("damaged-active"),
        damagedLink("damaged-ended", {
          status: "revoked",
          revokedAtMs: endedAt,
        }),
      ],
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{
          kind: "paths",
          paths: ["docs/plan.md", "assets/map.png"],
        }}
        onClose={() => {}}
      />,
    );

    await openMoreLinks(user);
    const rows = await screen.findAllByTestId(/^share-link-row-/);
    expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
      "share-link-row-active-reset",
      "share-link-row-active-used",
      "share-link-row-ended",
      "share-link-row-damaged-active",
    ]);

    expect(screen.queryByText(/Created/)).toBeNull();
    await openLinkDetails(user, rows[0]!);
    await openLinkDetails(user, rows[1]!);
    expect(
      within(rows[0]!).getByText(
        `Not used yet. Created ${shortDate(CREATED_MS)}. Reset ${shortDate(resetAt)}.`,
      ),
    ).toBeTruthy();
    expect(
      within(rows[1]!).getByText(
        `Used ${shortTimestamp(usedAt)}. Created ${shortDate(CREATED_MS)}.`,
      ),
    ).toBeTruthy();
    expect(within(rows[2]!).getByText(`Ended ${shortDate(endedAt)}`)).toBeTruthy();
    expect(within(rows[2]!).queryByRole("button")).toBeNull();
    expect(
      within(rows[3]!).getByText("Unreadable link. dohc cannot read what this link shares."),
    ).toBeTruthy();
    expect(
      within(rows[3]!)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Link options"]);
    await user.click(within(rows[3]!).getByRole("button", { name: "Link options" }));
    expect(
      screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent),
    ).toEqual(["End link"]);
    expect(screen.queryByTestId("share-link-row-subset")).toBeNull();
    expect(screen.queryByTestId("share-link-row-overlap")).toBeNull();
    expect(screen.queryByTestId("share-link-row-unrelated")).toBeNull();
    expect(screen.queryByTestId("share-link-row-version-row")).toBeNull();
    expect(screen.queryByTestId("share-link-row-damaged-ended")).toBeNull();
  });

  it("matches version links only by the exact version id", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("right-version", {
          selector: { paths: [], versionId: "version-7" },
        }),
        readableLink("wrong-version", {
          selector: { paths: [], versionId: "version-8" },
        }),
        readableLink("same-paths-no-version", {
          selector: { paths: ["version-7"], versionId: null },
        }),
      ],
    });
    userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-7" }}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByTestId("share-link-row-right-version")).toBeTruthy();
    expect(screen.queryByTestId("share-link-row-wrong-version")).toBeNull();
    expect(screen.queryByTestId("share-link-row-same-paths-no-version")).toBeNull();
  });

  it("creates a paths link with the physical workspace and explicit View access", async () => {
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="physical-ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md", "assets/map.png"] }}
        onClose={() => {}}
      />,
    );
    await user.click(await screen.findByTestId("share-link-create"));

    expect(bridgeMock.createRelayShareLink).toHaveBeenCalledWith({
      workspaceId: "physical-ws-1",
      paths: ["docs/plan.md", "assets/map.png"],
      access: "view",
    });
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

  it("creates a version link with the physical workspace and explicit View access", async () => {
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="physical-ws-1"
        target={{ kind: "version", versionId: "version-7", versionName: "review" }}
        onClose={() => {}}
      />,
    );
    await user.click(await screen.findByTestId("share-link-create"));

    expect(bridgeMock.createRelayShareLink).toHaveBeenCalledWith({
      workspaceId: "physical-ws-1",
      versionId: "version-7",
      access: "view",
    });
  });

  it("disables Create link while pending and strips a current error", async () => {
    const request = controllable<LinkResult>();
    bridgeMock.createRelayShareLink.mockReturnValueOnce(request.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await user.click(await screen.findByTestId("share-link-create"));

    const pendingButton = screen.getByTestId("share-link-create");
    expect(pendingButton.textContent).toBe("Creating link…");
    expect(pendingButton.hasAttribute("disabled")).toBe(true);

    await act(async () => {
      request.reject(
        new Error(
          "Error invoking remote method 'desktop:create-relay-share-link': Error: The sync relay refused this selection.",
        ),
      );
    });

    expect((await screen.findByRole("alert")).textContent).toBe(
      "The sync relay refused this selection.",
    );
    expect(screen.getByTestId("share-link-create").hasAttribute("disabled")).toBe(false);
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

  it("shows the link the relay keeps in its row and copies exactly it once a fresh read still lists it", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("kept-link", { url: LINK_URL_A })],
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const row = await screen.findByTestId("share-link-row-kept-link");
    expect(screen.queryByTestId("share-link-url")).toBeNull();
    const details = within(row).getByRole("button", { name: "Link details" });
    expect(details.getAttribute("aria-expanded")).toBe("false");
    await user.click(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect((await findLinkUrl(user, row)).textContent).toBe(LINK_URL_A);
    await user.click(details);
    expect(screen.queryByTestId("share-link-url")).toBeNull();
    expect(within(row).queryByTestId("share-link-no-copy")).toBeNull();
    expect(screen.queryByTestId("share-link-new")).toBeNull();
    expect(bridgeMock.createRelayShareLink).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();

    await user.click(within(row).getByRole("button", { name: "Copy link" }));
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(LINK_URL_A);
    expect(await within(row).findByRole("button", { name: "Copied" })).toBeTruthy();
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

  it("copies nothing, and says the links could not be loaded, when the fresh read fails", async () => {
    const kept = readableLink("kept-link", { url: LINK_URL_A });
    const other = readableLink("other-link", { url: LINK_URL_B, createdAtMs: CREATED_MS + 1 });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [kept, other] })
      .mockRejectedValueOnce(new Error("The relay did not answer."))
      .mockResolvedValue({ links: [kept, other] });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const row = await screen.findByTestId("share-link-row-kept-link");
    await user.click(within(row).getByRole("button", { name: "Copy link" }));

    expect((await within(row).findByTestId("share-link-unsure")).textContent).toBe(
      "dohc could not load the current link.",
    );
    expect(within(row).queryByRole("button", { name: "Copy link" })).toBeNull();
    expect(screen.getByText("The relay did not answer.")).toBeTruthy();
    expect(writeText).not.toHaveBeenCalled();
    await openMoreLinks(user);
    const otherRow = screen.getByTestId("share-link-row-other-link");
    expect(within(otherRow).getByTestId("share-link-unsure")).toBeTruthy();
    expect(within(otherRow).queryByRole("button", { name: "Copy link" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    await user.click(await within(row).findByRole("button", { name: "Copy link" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(LINK_URL_A));
  });

  it("answers an older copy check from the newer read, so a stale answer never copies", async () => {
    const shareLink = (fill: string) => `https://share.dohc.test/s/#${fill.repeat(43)}`;
    const kept = readableLink("grant-link-1", { url: shareLink("A") });
    const reads = Array.from({ length: 4 }, () => controllable<{ links: LinkRow[] }>());
    bridgeMock.listRelayShareLinks.mockResolvedValueOnce({ links: [kept] });
    for (const read of reads) bridgeMock.listRelayShareLinks.mockReturnValueOnce(read.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const row = await screen.findByTestId("share-link-row-grant-link-1");
    const copyBoth = async () => {
      await user.click(within(row).getByTestId("share-link-copy"));
      await chooseLinkOption(user, row, "Copy for an agent");
    };

    await copyBoth();
    await act(async () => reads[0]!.resolve({ links: [kept] }));
    expect(writeText).not.toHaveBeenCalled();
    await act(async () => reads[1]!.resolve({ links: [kept] }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText).toHaveBeenCalledWith(shareLink("A"));
    expect(writeText).toHaveBeenCalledWith(`https://share.dohc.test/mcp/s/${"A".repeat(43)}`);

    await copyBoth();
    await act(async () => reads[2]!.resolve({ links: [kept] }));
    await act(async () => reads[3]!.resolve({ links: [{ ...kept, url: shareLink("B") }] }));
    expect(
      await screen.findByText("This link was reset since Share opened. Copy the new link."),
    ).toBeTruthy();
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  it("says a link made before dohc kept a copy has none to copy", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("old-link", { url: null })],
    });
    userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const row = await screen.findByTestId("share-link-row-old-link");
    expect(within(row).getByTestId("share-link-no-copy").textContent).toBe(
      "dohc has no copy of this link. Reset it to get a link you can copy.",
    );
    expect(screen.queryByTestId("share-link-url")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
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

  it("reports a copy for an agent that failed, naming the address and not keeping it", async () => {
    const secret = "A".repeat(43);
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("grant-link-1", { url: `https://share.dohc.test/s/#${secret}` })],
    });
    writeText.mockRejectedValueOnce(new Error("The clipboard is busy."));
    const report = vi.fn<ReportShellFailure>();
    const user = userEvent.setup();
    render(
      <ShellErrorReporter.Provider value={report}>
        <RelayShareDialog
          workspaceId="ws-1"
          target={{ kind: "paths", paths: ["docs/plan.md"] }}
          onClose={() => {}}
        />
      </ShellErrorReporter.Provider>,
    );
    const row = await screen.findByTestId("share-link-row-grant-link-1");
    await chooseLinkOption(user, row, "Copy for an agent");
    await waitFor(() => expect(row.textContent).toContain("Could not copy"));
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0]![0].message).toContain(
      "dohc could not copy the address for an agent.",
    );
    expect(JSON.stringify(report.mock.calls[0]![0])).not.toContain(secret);
  });

  it("offers no agent address for a link that is not a share link", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("grant-link-1", { url: LINK_URL })],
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
    expect(await linkOptions(user, row)).toEqual([
      "Comments",
      "Add another link",
      "New separate link",
      "Copy link ID",
      "Reset link",
      "End link",
    ]);
  });

  it("copies a link's ID from its menu, and the latest copy is the one the row reports", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("grant-link-1", { url: `https://share.dohc.test/s/#${"A".repeat(43)}` }),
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
    const row = await screen.findByTestId("share-link-row-grant-link-1");
    const said = () =>
      within(row)
        .getAllByRole("status", { hidden: true })
        .map((s) => s.textContent);

    await chooseLinkOption(user, row, "Copy link ID");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("grant-link-1");
    await waitFor(() => expect(said()).toContain("Copied link ID"));
    expect(document.activeElement).toBe(within(row).getByRole("button", { name: "Link options" }));

    await chooseLinkOption(user, row, "Copy for an agent");
    await waitFor(() => expect(said()).toContain("Copied for an agent"));
    expect(row.textContent).not.toContain("Copied link ID");

    const pending = Promise.withResolvers<void>();
    writeText.mockReturnValueOnce(pending.promise);
    await chooseLinkOption(user, row, "Copy link ID");
    expect(writeText).toHaveBeenCalledTimes(3);
    expect(row.textContent).toContain("Copied for an agent");
    expect(row.textContent).not.toContain("Copied link ID");
    await act(async () => pending.resolve());
    await waitFor(() => expect(said()).toContain("Copied link ID"));
    expect(row.textContent).not.toContain("Copied for an agent");
    expect(writeText).toHaveBeenLastCalledWith("grant-link-1");

    const agentPending = Promise.withResolvers<void>();
    const idPending = Promise.withResolvers<void>();
    writeText.mockReturnValueOnce(agentPending.promise).mockReturnValueOnce(idPending.promise);
    await chooseLinkOption(user, row, "Copy for an agent");
    await chooseLinkOption(user, row, "Copy link ID");
    expect(writeText).toHaveBeenCalledTimes(5);
    await act(async () => agentPending.resolve());
    await waitFor(() => expect(said()).toContain("Copied for an agent"));
    expect(row.textContent).not.toContain("Copied link ID");
    await act(async () => idPending.resolve());
    await waitFor(() => expect(said()).toContain("Copied link ID"));
    expect(row.textContent).not.toContain("Copied for an agent");

    const slowId = Promise.withResolvers<void>();
    const fastAgent = Promise.withResolvers<void>();
    writeText.mockReturnValueOnce(slowId.promise).mockReturnValueOnce(fastAgent.promise);
    await chooseLinkOption(user, row, "Copy link ID");
    await chooseLinkOption(user, row, "Copy for an agent");
    await act(async () => fastAgent.resolve());
    await waitFor(() => expect(said()).toContain("Copied for an agent"));
    await act(async () => slowId.resolve());
    await waitFor(() => expect(said()).toContain("Copied link ID"));
    expect(row.textContent).not.toContain("Copied for an agent");
  });

  it("lists a link's agents under Link details, and Disconnect takes one off", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({ links: [readableLink("grant-link-1")] });
    bridgeMock.listRelayShareLinkAgents.mockResolvedValue({
      agents: [
        {
          connectionId: "connection-1",
          reportedName: "Claude Code",
          connectedAtMs: CREATED_MS,
          lastActionAtMs: CREATED_MS + 60_000,
        },
        {
          connectionId: "connection-2",
          reportedName: null,
          connectedAtMs: CREATED_MS,
          lastActionAtMs: null,
        },
      ],
      nextCursor: null,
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
    expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();
    await openLinkDetails(user, row);
    const agents = await within(row).findByRole("region", { name: "Agents" });
    expect(bridgeMock.listRelayShareLinkAgents).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-grant-link-1",
      grantId: "grant-link-1",
    });
    const named = within(agents).getByTestId("share-link-agent-connection-1");
    expect(named.textContent).toContain("Claude Code");
    expect(named.textContent).toContain("Name reported by agent");
    expect(named.textContent).toContain(`Last action ${shortTimestamp(CREATED_MS + 60_000)}`);
    const unnamed = within(agents).getByTestId("share-link-agent-connection-2");
    expect(unnamed.textContent).toContain("Agent");
    expect(unnamed.textContent).toContain("No name reported");
    expect(unnamed.textContent).toContain(`Signed in ${shortTimestamp(CREATED_MS)}`);

    await user.click(within(named).getByRole("button", { name: "Disconnect Claude Code" }));
    expect(bridgeMock.disconnectRelayShareLinkAgent).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      shareId: "share-grant-link-1",
      grantId: "grant-link-1",
      connectionId: "connection-1",
    });
    await waitFor(() =>
      expect(within(agents).queryByTestId("share-link-agent-connection-1")).toBeNull(),
    );
    expect(within(agents).getByTestId("share-link-agent-connection-2")).toBeTruthy();
    expect(bridgeMock.revokeRelayShareLink).not.toHaveBeenCalled();
  });

  it("shows nothing extra for a link with no agents, or an ended link", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("grant-link-1"),
        readableLink("grant-link-2", { status: "revoked", revokedAtMs: CREATED_MS + 1 }),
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
    await openLinkDetails(user, await screen.findByTestId("share-link-row-grant-link-1"));
    await openMoreLinks(user);
    expect(
      within(screen.getByTestId("share-link-row-grant-link-2")).queryByRole("button"),
    ).toBeNull();
    await waitFor(() => expect(bridgeMock.listRelayShareLinkAgents).toHaveBeenCalled());
    await act(async () => {});
    expect(
      bridgeMock.listRelayShareLinkAgents.mock.calls.every(
        ([input]) => (input as { grantId: string }).grantId === "grant-link-1",
      ),
    ).toBe(true);
    expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();
    expect(screen.queryByText("dohc could not load this link's agents.")).toBeNull();
  });

  it("reads a link's agents once when Link details opens, and again when the links change", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({ links: [readableLink("grant-link-1")] });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const row = await screen.findByTestId("share-link-row-grant-link-1");
    await act(async () => {});
    expect(bridgeMock.listRelayShareLinkAgents).not.toHaveBeenCalled();
    await openLinkDetails(user, row);
    await waitFor(() => expect(bridgeMock.listRelayShareLinkAgents).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(bridgeMock.listRelayShareLinkAgents).toHaveBeenCalledTimes(1);

    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("grant-link-1", { lastUsedAtMs: CREATED_MS + 5 })],
    });
    await chooseLinkOption(user, row, "Reset link");
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Reset link",
      }),
    );
    await waitFor(() =>
      expect(bridgeMock.listRelayShareLinkAgents.mock.calls.length).toBeGreaterThan(1),
    );
  });

  it("shows every dependent identity and the agents End disconnects, and cancel never mutates a link", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("grant-link-1", {
          dependents: [
            dependent("dependent-z", "avery.long.address@example.test", "user-a"),
            dependent("dependent-a", null, "server-user-id-0000000002"),
          ],
        }),
      ],
    });
    bridgeMock.listRelayShareLinkAgents.mockResolvedValue({
      agents: [
        {
          connectionId: "connection-1",
          reportedName: null,
          connectedAtMs: CREATED_MS,
          lastActionAtMs: null,
        },
      ],
      nextCursor: null,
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
    await chooseLinkOption(user, row, "Reset link");
    let confirmation = screen.getByTestId("share-link-confirmation");
    expect(confirmation.querySelector("p")?.textContent).toBe(
      "Reset this link? The current link stops working right away, and you get a new link to send. Published apps stop working until you review and publish them again. People who joined through it keep access: avery.long.address@example.test, server-user-id-0000000002. To remove them, end the link instead.",
    );
    expect(within(confirmation).getByText("server-user-id-0000000002").tagName).toBe("CODE");
    await user.click(within(confirmation).getByRole("button", { name: "Cancel" }));

    expect(bridgeMock.rotateRelayShareLink).not.toHaveBeenCalled();
    await chooseLinkOption(user, row, "End link");
    confirmation = await screen.findByTestId("share-link-confirmation");
    expect(bridgeMock.listRelayShareLinkAgents).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-grant-link-1",
      grantId: "grant-link-1",
    });
    expect(confirmation.querySelector("p")?.textContent).toBe(
      "End this link? It stops working right away, and these people lose access through it: avery.long.address@example.test, server-user-id-0000000002. Copies they already made stay with them. Agents connected through it are disconnected, and Undo does not reconnect them.",
    );
    await user.click(within(confirmation).getByRole("button", { name: "Cancel" }));

    expect(bridgeMock.revokeRelayShareLink).not.toHaveBeenCalled();
  });

  it("loads and ends an active link after 1,000 mixed inventory rows", async () => {
    const firstRows = Array.from({ length: 1_000 }, (_, index) =>
      index % 2 === 0
        ? readableLink(`older-${String(index).padStart(4, "0")}`, {
            selector: { paths: [`archive/${index}.md`], versionId: null },
            status: index % 4 === 0 ? "active" : "revoked",
            revokedAtMs: index % 4 === 0 ? null : CREATED_MS + index,
          })
        : damagedLink(`damaged-${String(index).padStart(4, "0")}`, {
            status: "revoked",
            revokedAtMs: CREATED_MS + index,
          }),
    );
    const tail = readableLink("active-tail", { shareId: "share-active-tail" });
    bridgeMock.listRelayShareLinks
      .mockImplementationOnce(async () =>
        ListRelayShareLinksResult.parse({
          links: firstRows,
          supportedLinkAccess: ["view", "comment"],
          independentGrants: [],
          nextCursor: "tail-page",
        }),
      )
      .mockImplementationOnce(async () =>
        ListRelayShareLinksResult.parse({
          links: [tail],
          supportedLinkAccess: ["view", "comment"],
          independentGrants: [],
        }),
      )
      .mockResolvedValue({ links: [tail] });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const tailRow = await screen.findByTestId("share-link-row-active-tail");
    await chooseLinkOption(user, tailRow, "End link");

    await waitFor(() =>
      expect(bridgeMock.revokeRelayShareLink).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        shareId: "share-active-tail",
        grantId: "active-tail",
        expectedDependentGrantIds: [],
      }),
    );
    expect(bridgeMock.listRelayShareLinks).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      cursor: "tail-page",
    });
  });

  it("reports an ended link and an ended named grant with their undo receipts", async () => {
    const link = readableLink("link-1", {
      shareId: "share-1",
      selector: { paths: ["docs/plan.md"], versionId: null },
    });
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [link],
      supportedLinkAccess: ["view", "comment"],
      independentGrants: [independentGrant("named-1", { recipientEmail: "friend@example.test" })],
    });
    const shareRemovals = { removed: vi.fn(), failed: vi.fn(), agentDisconnected: vi.fn() };
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
        shareRemovals={shareRemovals}
      />,
    );

    await openOwnerComments(user, "share-1");
    const named = await screen.findByTestId("share-independent-named-1");
    expect(named.textContent).toContain("Can comment");
    await choosePersonOption(user, named, "Remove access");
    expect(screen.queryByTestId("owner-comments-confirmation")).toBeNull();
    await vi.waitFor(() => expect(shareRemovals.removed).toHaveBeenCalledTimes(1));
    expect(shareRemovals.removed.mock.calls[0]![0]).toMatchObject({
      workspaceId: "ws-1",
      shareId: "share-1",
      undo: UNDO,
      message: "Ended friend@example.test's access to docs/plan.md.",
      restoredMessage: "Restored friend@example.test's access to docs/plan.md.",
    });

    const row = await screen.findByTestId("share-link-row-link-1");
    await chooseLinkOption(user, row, "End link");
    await vi.waitFor(() => expect(shareRemovals.removed).toHaveBeenCalledTimes(2));
    expect(shareRemovals.removed.mock.calls[1]![0]).toMatchObject({
      workspaceId: "ws-1",
      shareId: "share-1",
      undo: UNDO,
      message: "Ended the view link to docs/plan.md.",
      restoredMessage: "Restored the view link to docs/plan.md.",
    });

    const reads = bridgeMock.listRelayShareLinks.mock.calls.length;
    await act(async () => shareRemovals.removed.mock.calls[1]![0].restored());
    await vi.waitFor(() =>
      expect(bridgeMock.listRelayShareLinks.mock.calls.length).toBeGreaterThan(reads),
    );
    expect(shareRemovals.failed).not.toHaveBeenCalled();
  });

  it("says under the person that Remove access was refused, and hands a refused End link to the shell", async () => {
    const link = readableLink("link-1", {
      shareId: "share-1",
      selector: { paths: ["docs/plan.md"], versionId: null },
    });
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [link],
      supportedLinkAccess: ["view", "comment"],
      independentGrants: [independentGrant("named-1", { recipientEmail: "friend@example.test" })],
    });
    bridgeMock.revokeRelayShareGrant
      .mockRejectedValueOnce(new Error("relay down"))
      .mockResolvedValueOnce({
        grantId: "named-1",
        access: "comment",
        generation: 3,
        status: "revoked",
        revokedAtMs: CREATED_MS + 1,
        parentGrantId: null,
        undo: UNDO,
      });
    bridgeMock.revokeRelayShareLink.mockRejectedValueOnce(new Error("relay down"));
    const shareRemovals = { removed: vi.fn(), failed: vi.fn(), agentDisconnected: vi.fn() };
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
        shareRemovals={shareRemovals}
      />,
    );

    const group = await openOwnerComments(user, "share-1");
    const named = await screen.findByTestId("share-independent-named-1");
    await choosePersonOption(user, named, "Remove access");
    expect((await screen.findByTestId("share-remove-error-named-1")).textContent).toBe(
      "dohc could not end friend@example.test's access to docs/plan.md. relay down",
    );
    expect(
      screen
        .getByTestId("share-independent-named-1")
        .contains(screen.getByTestId("share-remove-error-named-1")),
    ).toBe(true);
    expect(shareRemovals.failed).not.toHaveBeenCalled();
    expect(within(group).queryByText("dohc could not complete that change.")).toBeNull();
    expect(screen.queryByTestId("owner-comments-confirmation")).toBeNull();
    await user.click(screen.getByTestId("share-remove-retry-named-1"));
    await vi.waitFor(() => expect(shareRemovals.removed).toHaveBeenCalledTimes(1));
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledTimes(2);
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenLastCalledWith({
      workspaceId: "ws-1",
      shareId: "share-1",
      grantId: "named-1",
    });
    await vi.waitFor(() => expect(screen.queryByTestId("share-remove-error-named-1")).toBeNull());

    const row = await screen.findByTestId("share-link-row-link-1");
    await chooseLinkOption(user, row, "End link");
    await vi.waitFor(() => expect(shareRemovals.failed).toHaveBeenCalledTimes(1));
    expect(shareRemovals.failed.mock.calls[0]![0]).toMatchObject({
      workspaceId: "ws-1",
      message: "dohc could not end the view link to docs/plan.md.",
    });
    expect(screen.queryByText("relay down")).toBeNull();
    const retry = shareRemovals.failed.mock.calls[0]![0].retry;
    view.unmount();
    bridgeMock.revokeRelayShareLink.mockResolvedValueOnce({
      outcome: "dependents-changed",
      dependents: [],
    });
    await act(async () => retry());
    await vi.waitFor(() => expect(shareRemovals.failed).toHaveBeenCalledTimes(2));
    expect(shareRemovals.failed.mock.calls[1]![0]).toMatchObject({
      message:
        "Access through this link changed. Open Share and check who has access before ending the link.",
    });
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

  it("keeps a person's removal error when Copy link checks the link", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("kept-link", { shareId: "share-1", url: LINK_URL_A })],
      independentGrants: [independentGrant("named-root")],
    });
    bridgeMock.revokeRelayShareGrant.mockRejectedValueOnce(new Error("relay down"));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await linkGroup(user, "share-1");
    await choosePersonOption(
      user,
      await screen.findByTestId("share-independent-named-root"),
      "Remove access",
    );
    expect(await screen.findByTestId("share-remove-error-named-root")).toBeTruthy();

    await user.click(
      within(screen.getByTestId("share-link-row-kept-link")).getByTestId("share-link-copy"),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(LINK_URL_A));
    expect(screen.getByTestId("share-remove-error-named-root")).toBeTruthy();
  });

  it("clears a link-ended message once a new link is made", async () => {
    const kept = readableLink("kept-link", { url: LINK_URL_A });
    bridgeMock.listRelayShareLinks.mockResolvedValueOnce({ links: [kept] }).mockResolvedValue({
      links: [{ ...kept, status: "revoked", revokedAtMs: CREATED_MS + 1, url: null }],
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await user.click(
      within(await screen.findByTestId("share-link-row-kept-link")).getByTestId("share-link-copy"),
    );
    expect(await screen.findByText("This link has ended since Share opened.")).toBeTruthy();

    await user.click(await screen.findByTestId("share-link-create"));
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(LINK_URL));
    expect(screen.queryByText("This link has ended since Share opened.")).toBeNull();
  });

  it("copies only the link a failed copy's Try again was for", async () => {
    const report = vi.fn<ReportShellFailure>();
    bridgeMock.listRelayShareLinks.mockResolvedValueOnce({ links: [] }).mockResolvedValue({
      links: [readableLink("grant-link-1", { shareId: "share-link-1", url: LINK_URL })],
    });
    bridgeMock.createRelayShareLink
      .mockResolvedValueOnce(linkResult(LINK_URL))
      .mockResolvedValueOnce({ shareId: "share-link-1", grantId: "grant-link-2", url: LINK_URL_B });
    writeText.mockRejectedValueOnce(new Error("Document is not focused."));
    const user = userEvent.setup();
    render(
      <ShellErrorReporter.Provider value={report}>
        <RelayShareDialog
          workspaceId="ws-1"
          target={{ kind: "paths", paths: ["docs/plan.md"] }}
          onClose={() => {}}
        />
      </ShellErrorReporter.Provider>,
    );
    await user.click(await screen.findByTestId("share-link-create"));
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-create"));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(LINK_URL_B));

    writeText.mockClear();
    await act(async () => report.mock.calls[0]![0].retry!());
    expect(writeText).not.toHaveBeenCalled();
  });

  it("checks a link made here before Copy once a read after it failed", async () => {
    const row = readableLink("grant-link-1", { shareId: "share-link-1", url: LINK_URL });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [row] })
      .mockRejectedValueOnce(new Error("The relay did not answer."))
      .mockResolvedValue({ links: [{ ...row, status: "revoked", revokedAtMs: CREATED_MS + 1 }] });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const linkRow = await screen.findByTestId("share-link-row-grant-link-1");
    await chooseLinkOption(user, linkRow, "Reset link");
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Reset link",
      }),
    );
    expect(await screen.findByText("The relay did not answer.")).toBeTruthy();
    writeText.mockClear();

    await user.click(
      within(screen.getByTestId("share-link-row-grant-link-1")).getByTestId("share-link-copy"),
    );
    expect(await screen.findByText("This link has ended since Share opened.")).toBeTruthy();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("checks a new link is still current before Try again copies it", async () => {
    const made = readableLink("grant-link-1", { shareId: "share-link-1", url: LINK_URL });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [] })
      .mockResolvedValueOnce({ links: [made] })
      .mockResolvedValue({ links: [{ ...made, url: LINK_URL_B, urlIssuedAtMs: CREATED_MS + 1 }] });
    const report = vi.fn<ReportShellFailure>();
    writeText.mockRejectedValueOnce(new Error("Document is not focused."));
    const user = userEvent.setup();
    render(
      <ShellErrorReporter.Provider value={report}>
        <RelayShareDialog
          workspaceId="ws-1"
          target={{ kind: "paths", paths: ["docs/plan.md"] }}
          onClose={() => {}}
        />
      </ShellErrorReporter.Provider>,
    );
    await user.click(await screen.findByTestId("share-link-create"));
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    await screen.findByTestId("share-link-row-grant-link-1");

    writeText.mockClear();
    await act(async () => report.mock.calls[0]![0].retry!());
    expect(
      await screen.findByText("This link was reset since Share opened. Copy the new link."),
    ).toBeTruthy();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("drops a new link once a later read shows it ended elsewhere", async () => {
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [] })
      .mockRejectedValueOnce(new Error("The relay did not answer."))
      .mockResolvedValue({
        links: [
          readableLink("grant-link-1", {
            shareId: "share-link-1",
            status: "revoked",
            revokedAtMs: CREATED_MS + 1,
          }),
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
    await user.click(await screen.findByTestId("share-link-create"));
    expect(await screen.findByTestId("share-link-new")).toBeTruthy();

    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByTestId("share-link-new")).toBeNull());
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

  it("stands lines in for links not yet shown, and keeps the words while shown links refresh", async () => {
    const row = readableLink("grant-link-1", { shareId: "share-link-1" });
    const first = controllable<{ links: LinkRow[] }>();
    const again = controllable<{ links: LinkRow[] }>();
    bridgeMock.listRelayShareLinks
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(again.promise)
      .mockResolvedValue({ links: [row] });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const opening = screen.getByText("Loading links…").closest("[role=status]");
    expect(opening?.classList.contains("dohc-reveal-if-slow")).toBe(true);
    await act(async () => {
      first.resolve({ links: [row] });
    });
    await screen.findByTestId("share-link-row-grant-link-1");

    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-create"));
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    const words = screen.getByText("Loading links…");
    expect(
      words.tagName,
      "a refresh draws placeholder lines above the links already on screen",
    ).toBe("P");
    expect(words.getAttribute("role"), "a refresh says nothing to a screen reader").toBe("status");
    expect(screen.getByTestId("share-link-row-grant-link-1")).toBeTruthy();
    await act(async () => {
      again.resolve({ links: [row] });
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

  it("focuses Undo after End, and Copy after Undo, when focus fell back to the dialog", async () => {
    const first = readableLink("grant-link-1", { shareId: "share-link-1", url: LINK_URL });
    const second = readableLink("grant-link-2", {
      shareId: "share-link-2",
      url: LINK_URL_B,
      createdAtMs: CREATED_MS + 1000,
    });
    let listed = second;
    let restoring: Promise<void> = Promise.resolve();
    let finishRestore = () => {};
    bridgeMock.listRelayShareLinks.mockImplementation(async () => {
      await restoring;
      return { links: [first, listed] };
    });
    const end = controllable<{ outcome: "ended"; undo: typeof UNDO }>();
    bridgeMock.revokeRelayShareLink.mockReturnValueOnce(end.promise);
    const shareRemovals = {
      removed: vi.fn((removal: { restored?: () => void }) => ({
        run: () => {
          listed = second;
          restoring = new Promise((resolve) => {
            finishRestore = resolve;
          });
          removal.restored?.();
        },
        until: Date.now() + 600_000,
      })),
      failed: vi.fn(),
      agentDisconnected: vi.fn(),
    };
    const user = userEvent.setup();
    render(
      <div tabIndex={-1} data-testid="surface">
        <RelayShareDialog
          workspaceId="ws-1"
          target={{ kind: "paths", paths: ["docs/plan.md"] }}
          onClose={() => {}}
          shareRemovals={shareRemovals}
        />
      </div>,
    );
    await screen.findByTestId("share-link-row-grant-link-1");
    await openMoreLinks(user);
    const linkRow = await screen.findByTestId("share-link-row-grant-link-2");
    await chooseLinkOption(user, linkRow, "End link");
    await within(linkRow).findByText("Ending…");
    screen.getByTestId("surface").focus();
    listed = { ...second, status: "revoked", revokedAtMs: CREATED_MS + 2000, url: null };
    await act(async () => {
      end.resolve({ outcome: "ended", undo: UNDO });
    });
    const undoButton = await screen.findByTestId("share-link-undo-grant-link-2");
    expect(document.activeElement).toBe(undoButton);

    await user.click(undoButton);
    expect(screen.queryByTestId("share-link-undo-grant-link-2")).toBeNull();
    screen.getByTestId("surface").focus();
    await act(async () => finishRestore());
    await waitFor(() =>
      expect(
        within(screen.getByTestId("share-link-row-grant-link-2"))
          .queryByTestId("share-link-copy")
          ?.isSameNode(document.activeElement),
      ).toBe(true),
    );
  });

  it("asks when the agents cannot be read, shows changed dependents, does not retry, and asks again", async () => {
    const oldRow = readableLink("grant-link-1", {
      shareId: "share-link-1",
      dependents: [dependent("dependent-old", "old@example.test", "user-old")],
    });
    const freshDependents = [
      dependent("dependent-new-z", "new@example.test", "user-new"),
      dependent("dependent-new-a", null, "server-user-new"),
    ];
    const freshRow = readableLink("grant-link-1", {
      shareId: "share-link-1",
      dependents: freshDependents,
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [oldRow] })
      .mockResolvedValue({ links: [freshRow] });
    bridgeMock.revokeRelayShareLink
      .mockResolvedValueOnce({
        outcome: "dependents-changed",
        dependents: freshDependents,
      })
      .mockResolvedValueOnce({ outcome: "ended", undo: UNDO });
    bridgeMock.listRelayShareLinkAgents.mockRejectedValue(new Error("relay down"));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const row = await screen.findByTestId("share-link-row-grant-link-1");
    await chooseLinkOption(user, row, "End link");
    let confirmation = await screen.findByTestId("share-link-confirmation");
    expect(confirmation.textContent).toContain("old@example.test");
    expect(confirmation.textContent).toContain(
      "Agents connected through it are disconnected, and Undo does not reconnect them.",
    );
    await user.click(within(confirmation).getByRole("button", { name: "End link" }));

    expect(
      await screen.findByText(
        "Access through this link changed. Check who has it, then try again.",
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    expect(bridgeMock.revokeRelayShareLink).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.revokeRelayShareLink).toHaveBeenCalledTimes(1);

    await chooseLinkOption(user, screen.getByTestId("share-link-row-grant-link-1"), "End link");
    confirmation = await screen.findByTestId("share-link-confirmation");
    expect(confirmation.textContent).toContain("new@example.test, server-user-new");
    expect(confirmation.textContent).not.toContain("old@example.test");
    await user.click(within(confirmation).getByRole("button", { name: "End link" }));

    expect(bridgeMock.revokeRelayShareLink).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-link-1",
      grantId: "grant-link-1",
      expectedDependentGrantIds: ["dependent-new-a", "dependent-new-z"],
    });
  });

  it("clears an open confirmation when an accepted post-create refresh removes its link", async () => {
    const row = readableLink("grant-link-1", { shareId: "share-link-1" });
    const refresh = controllable<{ links: LinkRow[] }>();
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [row] })
      .mockReturnValueOnce(refresh.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const linkRow = await screen.findByTestId("share-link-row-grant-link-1");
    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-create"));
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    await chooseLinkOption(user, linkRow, "Reset link");
    expect(screen.getByTestId("share-link-confirmation")).toBeTruthy();

    await act(async () => {
      refresh.resolve({ links: [] });
    });

    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    expect(screen.getByTestId("share-link-create").hasAttribute("disabled")).toBe(false);
  });

  it("ignores a stale inventory page without clearing the current loading state", async () => {
    const readAFirst = controllable<{ links: LinkRow[]; nextCursor: string }>();
    const readASecond = controllable<{ links: LinkRow[] }>();
    const readB = controllable<{ links: LinkRow[] }>();
    bridgeMock.listRelayShareLinks
      .mockReturnValueOnce(readAFirst.promise)
      .mockReturnValueOnce(readASecond.promise)
      .mockReturnValueOnce(readB.promise);
    userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-a"
        target={{ kind: "paths", paths: ["docs/a.md"] }}
        onClose={() => {}}
      />,
    );

    await act(async () => {
      readAFirst.resolve({ links: [], nextCursor: "ws-a-page-2" });
    });
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.listRelayShareLinks).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-a",
      cursor: "ws-a-page-2",
    });

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-b"
        target={{ kind: "paths", paths: ["docs/b.md"] }}
        onClose={() => {}}
      />,
    );
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(3);
    });
    await act(async () => {
      readASecond.resolve({
        links: [
          readableLink("stale-a", {
            selector: { paths: ["docs/a.md"], versionId: null },
          }),
        ],
      });
    });

    expect(screen.queryByTestId("share-link-row-stale-a")).toBeNull();
    expect(screen.getByText("Loading links…")).toBeTruthy();

    await act(async () => {
      readB.resolve({
        links: [
          readableLink("current-b", {
            selector: { paths: ["docs/b.md"], versionId: null },
          }),
        ],
      });
    });
    expect(await screen.findByTestId("share-link-row-current-b")).toBeTruthy();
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

  it("ignores a lifecycle conflict after a target change and an error after unmount", async () => {
    const conflictA = controllable<{
      outcome: "dependents-changed";
      dependents: LinkDependent[];
    }>();
    const errorB = controllable<{ outcome: "ended"; undo: typeof UNDO }>();
    bridgeMock.rotateRelayShareLink.mockReturnValueOnce(conflictA.promise);
    bridgeMock.revokeRelayShareLink.mockReturnValueOnce(errorB.promise);
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("path-grant", {
          selector: { paths: ["docs/a.md"], versionId: null },
        }),
        readableLink("version-grant", {
          selector: { paths: [], versionId: "version-b" },
        }),
      ],
    });
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/a.md"] }}
        onClose={() => {}}
      />,
    );
    let row = await screen.findByTestId("share-link-row-path-grant");
    await chooseLinkOption(user, row, "Reset link");
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Reset link",
      }),
    );

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-b" }}
        onClose={() => {}}
      />,
    );
    await act(async () => {
      conflictA.resolve({
        outcome: "dependents-changed",
        dependents: [dependent("stale-dependent", "stale@example.test", "stale-user")],
      });
    });

    expect(screen.queryByText(/Access through this link changed/)).toBeNull();
    expect(screen.queryByText(/stale@example\.test/)).toBeNull();
    row = await screen.findByTestId("share-link-row-version-grant");
    await chooseLinkOption(user, row, "End link");
    await waitFor(() => expect(bridgeMock.revokeRelayShareLink).toHaveBeenCalledOnce());
    view.unmount();
    await act(async () => {
      errorB.reject(new Error("The late lifecycle request failed."));
    });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/The late lifecycle request failed/)).toBeNull();
  });

  it("ignores a stale success after the workspace changes without clearing B busy", async () => {
    const requestA = controllable<LinkResult>();
    const requestB = controllable<LinkResult>();
    bridgeMock.createRelayShareLink
      .mockReturnValueOnce(requestA.promise)
      .mockReturnValueOnce(requestB.promise);
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-a"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await user.click(await screen.findByTestId("share-link-create"));

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-b"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await user.click(await screen.findByTestId("share-link-create"));

    await act(async () => {
      requestA.resolve(linkResult(LINK_URL_A));
    });

    expect(screen.queryByText(LINK_URL_A)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    const pendingCreate = screen.getByTestId("share-link-create");
    expect(pendingCreate.textContent).toBe("Creating link…");
    expect(pendingCreate.hasAttribute("disabled")).toBe(true);
    expect(writeText).not.toHaveBeenCalled();

    await act(async () => {
      requestB.resolve(linkResult(LINK_URL_B));
    });
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_B);
  });

  it("ignores a stale error after the target changes without clearing B busy", async () => {
    const requestA = controllable<LinkResult>();
    const requestB = controllable<LinkResult>();
    bridgeMock.createRelayShareLink
      .mockReturnValueOnce(requestA.promise)
      .mockReturnValueOnce(requestB.promise);
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/a.md"] }}
        onClose={() => {}}
      />,
    );
    await user.click(await screen.findByTestId("share-link-create"));

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-b" }}
        onClose={() => {}}
      />,
    );
    await user.click(await screen.findByTestId("share-link-create"));

    await act(async () => {
      requestA.reject(new Error("A failed after the target changed."));
    });

    expect(screen.queryByRole("alert")).toBeNull();
    const pendingCreate = screen.getByTestId("share-link-create");
    expect(pendingCreate.textContent).toBe("Creating link…");
    expect(pendingCreate.hasAttribute("disabled")).toBe(true);
    expect(writeText).not.toHaveBeenCalled();

    await act(async () => {
      requestB.resolve(linkResult(LINK_URL_B));
    });
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_B);
  });

  it("does not accept success or error after unmount", async () => {
    const success = controllable<LinkResult>();
    const failure = controllable<LinkResult>();
    bridgeMock.createRelayShareLink
      .mockReturnValueOnce(success.promise)
      .mockReturnValueOnce(failure.promise);
    const user = userEvent.setup();

    const first = render(
      <RelayShareDialog
        workspaceId="ws-a"
        target={{ kind: "paths", paths: ["docs/a.md"] }}
        onClose={() => {}}
      />,
    );
    await user.click(await screen.findByTestId("share-link-create"));
    first.unmount();
    await act(async () => {
      success.resolve(linkResult(LINK_URL_A));
    });

    const second = render(
      <RelayShareDialog
        workspaceId="ws-b"
        target={{ kind: "version", versionId: "version-b" }}
        onClose={() => {}}
      />,
    );
    await user.click(await screen.findByTestId("share-link-create"));
    second.unmount();
    await act(async () => {
      failure.reject(new Error("A failed after unmount."));
    });

    expect(screen.queryByText(LINK_URL_A)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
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

  it("groups links by real share id and adds only to the chosen share", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("one-view", { shareId: "share-one", access: "view" }),
        readableLink("one-comment", {
          shareId: "share-one",
          access: "comment",
        }),
        readableLink("two-view", { shareId: "share-two", access: "view" }),
      ],
    });
    bridgeMock.addRelayShareLink
      .mockResolvedValueOnce({
        shareId: "share-one",
        grantId: "one-added",
        url: LINK_URL_A,
      })
      .mockResolvedValueOnce({
        shareId: "share-two",
        grantId: "two-added",
        url: LINK_URL_B,
      });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="physical-ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const firstGroup = await screen.findByTestId("share-link-group-share-one");
    await openMoreLinks(user);
    const secondGroup = screen.getByTestId("share-link-group-share-two");
    expect(within(firstGroup).getAllByTestId(/^share-link-row-/u)).toHaveLength(1);
    expect(
      within(screen.getByTestId("share-link-rest-share-one")).getAllByTestId(/^share-link-row-/u),
    ).toHaveLength(1);
    expect(within(secondGroup).getAllByTestId(/^share-link-row-/u)).toHaveLength(1);
    expect(screen.getAllByTestId(/^share-link-group-/u)).toHaveLength(2);
    expect(within(firstGroup).queryByText(/Another link to the same share/)).toBeNull();

    await addLinkWith(user, firstGroup, "Can comment");
    await vi.waitFor(() => {
      expect(bridgeMock.addRelayShareLink).toHaveBeenCalledTimes(1);
    });
    expect(bridgeMock.addRelayShareLink).toHaveBeenNthCalledWith(1, {
      workspaceId: "physical-ws-1",
      shareId: "share-one",
      access: "comment",
    });

    await addLinkWith(user, secondGroup, "Can view");
    await vi.waitFor(() => {
      expect(bridgeMock.addRelayShareLink).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.addRelayShareLink).toHaveBeenNthCalledWith(2, {
      workspaceId: "physical-ws-1",
      shareId: "share-two",
      access: "view",
    });
    for (const [payload] of bridgeMock.addRelayShareLink.mock.calls) {
      expect(payload).not.toHaveProperty("paths");
      expect(payload).not.toHaveProperty("versionId");
      expect(payload.access).not.toBe("edit");
    }
  });

  it("recovers a committed Add link after its response is lost", async () => {
    const add = controllable<LinkResult>();
    const existing = readableLink("existing-link", { shareId: "share-existing" });
    const committed = readableLink("committed-link", {
      shareId: "share-existing",
      access: "comment",
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [existing] })
      .mockResolvedValueOnce({ links: [existing, committed] });
    bridgeMock.addRelayShareLink.mockReturnValueOnce(add.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const group = await screen.findByTestId("share-link-group-share-existing");
    await addLinkWith(user, group, "Can comment");
    await act(async () => {
      add.reject(new Error("The Add link response was lost."));
    });

    expect(await screen.findByText("The Add link response was lost.")).toBeTruthy();
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    await openMoreLinks(user);
    const committedRow = await screen.findByTestId("share-link-row-committed-link");
    await expectActiveLinkControls(user, committedRow, "Can comment");
    await openLinkDetails(user, committedRow);
    expect(screen.queryByTestId("share-link-url")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
    expect(bridgeMock.addRelayShareLink).toHaveBeenCalledTimes(1);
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

  it("builds independent access from bounded link pages without account inventory", async () => {
    const repeatedGrant = independentGrant("named-root", {
      shareId: "share-paged",
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [readableLink("link-first", { shareId: "share-paged" })],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [repeatedGrant],
        nextCursor: "page-2",
      })
      .mockResolvedValueOnce({
        links: [readableLink("link-second", { shareId: "share-paged" })],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [repeatedGrant],
      });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    await openOwnerComments(user, "share-paged");

    expect(bridgeMock.listRelayShareLinks).toHaveBeenNthCalledWith(1, {
      workspaceId: "ws-1",
    });
    expect(bridgeMock.listRelayShareLinks).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      cursor: "page-2",
    });
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();
    expect(await screen.findByTestId("share-independent-named-root")).toBeTruthy();
    expect(screen.getAllByTestId("share-independent-named-root")).toHaveLength(1);
  });

  it("drains independent-grant pages before publishing a link page", async () => {
    const firstLink = readableLink("link-first", { shareId: "share-first" });
    const secondLink = readableLink("link-second", { shareId: "share-second" });
    const independentPage = controllable<{
      links: LinkRow[];
      supportedLinkAccess: ["view", "comment"];
      independentGrants: ReadableGrantedRow[];
      nextCursor: string;
    }>();
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [firstLink],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [independentGrant("independent-first", { shareId: "share-first" })],
        nextIndependentGrantCursor: "independent-page-2",
        nextCursor: "link-page-2",
      })
      .mockReturnValueOnce(independentPage.promise)
      .mockResolvedValueOnce({
        links: [secondLink],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [independentGrant("independent-second", { shareId: "share-second" })],
      });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.listRelayShareLinks).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      independentGrantCursor: "independent-page-2",
    });
    expect(screen.queryByTestId("share-link-group-share-first")).toBeNull();

    await act(async () => {
      independentPage.resolve({
        links: [firstLink],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [
          independentGrant("independent-first-tail", {
            shareId: "share-first",
          }),
        ],
        nextCursor: "link-page-2",
      });
    });

    expect(await screen.findByTestId("share-link-group-share-first")).toBeTruthy();
    await openMoreLinks(user);
    expect(await screen.findByTestId("share-link-group-share-second")).toBeTruthy();
    expect(bridgeMock.listRelayShareLinks).toHaveBeenNthCalledWith(3, {
      workspaceId: "ws-1",
      cursor: "link-page-2",
    });
    await openOwnerComments(user, "share-first");
    expect(screen.getByTestId("share-independent-independent-first")).toBeTruthy();
    expect(screen.getByTestId("share-independent-independent-first-tail")).toBeTruthy();
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();
  });

  it("keeps a person on a link's share, with Try again, when Remove access and the next read of the links both fail", async () => {
    const inventory = {
      links: [
        readableLink("ended-link", {
          shareId: "share-1",
          status: "revoked",
          revokedAtMs: CREATED_MS + 1,
        }),
      ],
      supportedLinkAccess: ["view", "comment"],
      independentGrants: [independentGrant("named-root")],
    };
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce(inventory)
      .mockRejectedValueOnce(new Error("dohc could not reach the sync relay."))
      .mockResolvedValue({ ...inventory, independentGrants: [] });
    bridgeMock.revokeRelayShareGrant.mockRejectedValueOnce(new Error("relay down"));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const group = await linkGroup(user, "share-1");
    await choosePersonOption(
      user,
      await screen.findByTestId("share-independent-named-root"),
      "Remove access",
    );

    expect(await screen.findByText("dohc could not reach the sync relay.")).toBeTruthy();
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    const kept = screen.getByTestId("share-independent-named-root");
    expect(within(kept).getByTestId("share-remove-error-named-root").textContent).toBe(
      "dohc could not end named-root@example.test's access to docs/plan.md. relay down",
    );
    expect(within(group).getByRole("button", { name: "Link options" })).toBeTruthy();

    await user.click(within(kept).getByTestId("share-remove-retry-named-root"));
    await waitFor(() => expect(screen.queryByTestId("share-independent-named-root")).toBeNull());
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledTimes(2);
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();
  });

  it("takes only the person whose access ended off the list when the links cannot be read again", async () => {
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [readableLink("link-1", { shareId: "share-1" })],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [independentGrant("named-1"), independentGrant("named-2")],
      })
      .mockRejectedValue(new Error("dohc could not reach the sync relay."));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    await choosePersonOption(
      user,
      await screen.findByTestId("share-independent-named-1"),
      "Remove access",
    );

    expect(await screen.findByText("dohc could not reach the sync relay.")).toBeTruthy();
    expect(screen.queryByTestId("share-independent-named-1")).toBeNull();
    expect(screen.getByTestId("share-independent-named-2")).toBeTruthy();
    expect(screen.getByTestId("share-link-row-link-1")).toBeTruthy();
  });

  it("keeps equal selectors as separate shares and creates a separate Comment link", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("first", { shareId: "share-first" }),
        readableLink("second", { shareId: "share-second" }),
      ],
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="physical-ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByTestId("share-link-group-share-first")).toBeTruthy();
    await openMoreLinks(user);
    expect(screen.getByTestId("share-link-group-share-second")).toBeTruthy();
    expect(screen.queryByTestId("share-link-create")).toBeNull();
    await openSeparateLink(user);
    expect(document.activeElement).toBe(screen.getByTestId("share-link-create-access"));
    const create = screen.getByTestId("share-link-create");
    expect(screen.getByRole("region", { name: "Separate link" }).textContent).toBe(
      "Separate linkIts own commentsCan viewCreate link",
    );
    expect(await newLinkLevels(user)).toEqual([
      "Can viewCan read, not change.",
      "Can commentCan read and comment.",
    ]);
    await chooseNewLinkAccess(user, "Can comment");
    await user.click(create);

    expect(bridgeMock.createRelayShareLink).toHaveBeenCalledWith({
      workspaceId: "physical-ws-1",
      paths: ["docs/plan.md"],
      access: "comment",
    });
    await vi.waitFor(() => {
      expect(document.activeElement?.getAttribute("data-testid")).toBe("share-link-copy");
    });
    expect(screen.queryByTestId("share-link-create")).toBeNull();
  });

  it("keeps focus on a new link's Copy link as it moves into its row", async () => {
    const existing = readableLink("focus-existing", { shareId: "share-focus", access: "view" });
    const added = readableLink("focus-added", { shareId: "share-focus", access: "comment" });
    const refresh = controllable<{ links: ReadableLink[] }>();
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [existing] })
      .mockReturnValueOnce(refresh.promise);
    bridgeMock.addRelayShareLink.mockResolvedValueOnce({
      shareId: "share-focus",
      grantId: "focus-added",
      url: LINK_URL_B,
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    await addLinkWith(
      user,
      await screen.findByTestId("share-link-group-share-focus"),
      "Can comment",
    );
    const fresh = await screen.findByTestId("share-link-new");
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(within(fresh).getByTestId("share-link-copy"));
    });
    await act(async () => {
      refresh.resolve({ links: [existing, { ...added, url: LINK_URL_B }] });
    });
    expect(screen.queryByTestId("share-link-new")).toBeNull();
    expect(document.activeElement).toBe(
      within(screen.getByTestId("share-link-row-focus-added")).getByTestId("share-link-copy"),
    );
  });

  it("keeps Create link when no share matches and honors a changed access choice", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({ links: [] });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="physical-ws-1"
        target={{ kind: "version", versionId: "version-7" }}
        onClose={() => {}}
      />,
    );
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(1);
    });

    const create = await screen.findByTestId("share-link-create");
    expect(create.textContent).toBe("Create link");
    expect(screen.getByTestId("share-link-create-section").textContent).toBe(
      "No linkCan viewCreate link",
    );
    await chooseNewLinkAccess(user, "Can comment");
    expect(screen.getByTestId("share-link-create-access").textContent).toBe("Can comment");
    await user.click(create);

    expect(bridgeMock.createRelayShareLink).toHaveBeenCalledWith({
      workspaceId: "physical-ws-1",
      versionId: "version-7",
      access: "comment",
    });
  });

  it("shows the settled retune warnings and cancel never retunes", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("view-link", {
          shareId: "share-view",
          access: "view",
          dependents: [
            dependent("view-person", "view@example.test", "view-user"),
            dependent("comment-person", "comment@example.test", "comment-user", "comment"),
          ],
        }),
        readableLink("comment-link", {
          shareId: "share-comment",
          access: "comment",
          dependents: [
            dependent("stays-view", "stays@example.test", "stays-user"),
            dependent("drops-comment", "drops@example.test", "drops-user", "comment"),
            dependent("drops-edit", "editor@example.test", "editor-user", "edit"),
          ],
        }),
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
    const viewRow = await screen.findByTestId("share-link-row-view-link");
    expect(within(viewRow).getByRole("button", { name: /: Can view$/ })).toBeTruthy();
    await chooseLinkAccess(user, viewRow, "Can comment");
    let confirmation = screen.getByTestId("share-link-confirmation");
    expect(confirmation.querySelector("p")?.textContent).toBe(
      "Turn on comments for this link? The current link stops working right away, and you get a new link to send. Published apps stop working until you review and publish them again. People who joined through it keep access and stay at their current level: view@example.test, comment@example.test.",
    );
    expect(within(confirmation).getByRole("button", { name: "Turn on comments" })).toBeTruthy();
    await user.click(within(confirmation).getByRole("button", { name: "Cancel" }));

    const commentRow = screen.getByTestId("share-link-row-comment-link");
    expect(within(commentRow).getByRole("button", { name: /: Can comment$/ })).toBeTruthy();
    await chooseLinkAccess(user, commentRow, "Can view");
    confirmation = screen.getByTestId("share-link-confirmation");
    expect(confirmation.querySelector("p")?.textContent).toBe(
      "Turn off comments for this link? The same link keeps working, for viewing only. These people drop to View too: drops@example.test, editor@example.test.",
    );
    expect(within(confirmation).getByRole("button", { name: "Turn off comments" })).toBeTruthy();
    await user.click(within(confirmation).getByRole("button", { name: "Cancel" }));

    expect(bridgeMock.retuneRelayShareLink).not.toHaveBeenCalled();
  });

  it("arrowing a link access choice changes the draft and makes no bridge call", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("view-link", { shareId: "share-view", access: "view" })],
      supportedLinkAccess: ["view", "comment", "edit"],
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await screen.findByTestId("share-link-row-view-link");
    const bridgeCalls = () =>
      Object.values(bridgeMock).reduce((count, mocked) => count + mocked.mock.calls.length, 0);

    await openSeparateLink(user);
    const draft = screen.getByTestId("share-link-create-access");
    expect(document.activeElement).toBe(draft);
    const callsBefore = bridgeCalls();
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{Enter}");
    expect(draft.textContent).toBe("Can comment");
    expect(document.activeElement).toBe(draft);
    expect(bridgeCalls()).toBe(callsBefore);

    const trigger = within(screen.getByTestId("share-link-row-view-link")).getByRole("button", {
      name: "Access for this link: Can view",
    });
    trigger.focus();
    await user.keyboard("{ArrowDown}");
    const menu = screen.getByRole("menu", { hidden: true });
    expect(menu.getAttribute("aria-label")).toBe("Access for this link");
    expect(
      within(menu)
        .getByRole("menuitemradio", { name: "Can view", hidden: true })
        .getAttribute("aria-checked"),
    ).toBe("true");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(
      within(menu).getByRole("menuitemradio", { name: "Can comment", hidden: true }),
    );
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(
      within(menu).getByRole("menuitemradio", { name: "Can edit", hidden: true }),
    );
    expect(bridgeCalls()).toBe(callsBefore);
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("menu", { hidden: true })).toBeNull();
    expect(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Turn on editing",
      }),
    ).toBeTruthy();
    expect(bridgeCalls()).toBe(callsBefore);
    expect(bridgeMock.retuneRelayShareLink).not.toHaveBeenCalled();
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

  it("shows a later reset's URL even when the list still cannot read", async () => {
    const kept = readableLink("kept-again", {
      shareId: "share-kept-again",
      access: "view",
      url: LINK_URL_A,
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [kept] })
      .mockRejectedValue(new Error("The relay did not answer."));
    bridgeMock.rotateRelayShareLink
      .mockRejectedValueOnce(new Error("The relay did not answer."))
      .mockResolvedValueOnce({ outcome: "rotated", url: LINK_URL_B });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const reset = async () => {
      await chooseLinkOption(user, screen.getByTestId("share-link-row-kept-again"), "Reset link");
      await user.click(
        within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
          name: "Reset link",
        }),
      );
    };
    await screen.findByTestId("share-link-row-kept-again");
    await reset();
    expect(await screen.findByTestId("share-link-unsure")).toBeTruthy();
    await reset();
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_B);
    expect(screen.queryByTestId("share-link-unsure")).toBeNull();
  });

  it("says an older link's URL is unconfirmed after a lost reset", async () => {
    const older = readableLink("older-lost", {
      shareId: "share-older-lost",
      access: "view",
      url: null,
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [older] })
      .mockRejectedValueOnce(new Error("The relay did not answer."));
    bridgeMock.rotateRelayShareLink.mockRejectedValueOnce(new Error("The relay did not answer."));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const row = await screen.findByTestId("share-link-row-older-lost");
    expect(within(row).getByTestId("share-link-no-copy")).toBeTruthy();
    await chooseLinkOption(user, row, "Reset link");
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Reset link",
      }),
    );
    // The reset may have stored a copy, so the row no longer says there is none.
    expect(await within(row).findByTestId("share-link-unsure")).toBeTruthy();
    expect(within(row).queryByTestId("share-link-no-copy")).toBeNull();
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

  it("keeps a reset's URL when the list and a later Add link both fail", async () => {
    const kept = readableLink("kept-swap", {
      shareId: "share-kept-swap",
      access: "view",
      url: LINK_URL_A,
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [kept] })
      .mockRejectedValue(new Error("The relay did not answer."));
    bridgeMock.rotateRelayShareLink.mockResolvedValueOnce({ outcome: "rotated", url: LINK_URL_B });
    bridgeMock.addRelayShareLink.mockRejectedValueOnce(new Error("dohc could not add the link."));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const row = await screen.findByTestId("share-link-row-kept-swap");
    await chooseLinkOption(user, row, "Reset link");
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Reset link",
      }),
    );
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_B);
    await addLinkWith(user, screen.getByTestId("share-link-group-share-kept-swap"), "Can view");
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(3);
    });
    expect(screen.getAllByTestId("share-link-url").map((url) => url.textContent)).toEqual([
      LINK_URL_B,
    ]);
  });

  it("stops copying a kept URL when a reset's answer and the next list are both lost", async () => {
    const kept = readableLink("kept-reset", {
      shareId: "share-kept-reset",
      access: "view",
      url: LINK_URL_A,
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [kept] })
      .mockRejectedValueOnce(new Error("The relay did not answer."))
      .mockResolvedValueOnce({ links: [{ ...kept, url: LINK_URL_B }] });
    bridgeMock.rotateRelayShareLink.mockRejectedValueOnce(new Error("The relay did not answer."));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const row = await screen.findByTestId("share-link-row-kept-reset");
    expect((await findLinkUrl(user, row)).textContent).toBe(LINK_URL_A);
    await chooseLinkOption(user, row, "Reset link");
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Reset link",
      }),
    );
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByTestId("share-link-url")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
    // The reset may have landed, so the row stops copying and does not claim there is no copy.
    const unsureRow = screen.getByTestId("share-link-row-kept-reset");
    expect(within(unsureRow).queryByTestId("share-link-no-copy")).toBeNull();
    expect(within(unsureRow).getByTestId("share-link-unsure").textContent).toBe(
      "dohc could not load the current link.",
    );
    // The list's error already offers Try again, so the row does not repeat it.
    expect(within(unsureRow).queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_B);
  });

  it("retires the displayed URL before refreshing after a lost widening response", async () => {
    const retune = controllable<{ outcome: "widened"; url: string }>();
    const viewRow = readableLink("stale-retune", {
      shareId: "share-stale-retune",
      access: "view",
    });
    const commentRow = readableLink("stale-retune", {
      shareId: "share-stale-retune",
      access: "comment",
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [viewRow] })
      .mockResolvedValueOnce({ links: [viewRow] })
      .mockResolvedValueOnce({ links: [commentRow] });
    bridgeMock.createRelayShareLink.mockResolvedValueOnce({
      shareId: viewRow.shareId,
      grantId: viewRow.grantId,
      url: LINK_URL_A,
    });
    bridgeMock.retuneRelayShareLink.mockReturnValueOnce(retune.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    let row = await screen.findByTestId("share-link-row-stale-retune");
    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-create"));
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_A);
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    await chooseLinkAccess(user, row, "Can comment");
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Turn on comments",
      }),
    );
    expect(bridgeMock.retuneRelayShareLink).toHaveBeenCalledTimes(1);

    await act(async () => {
      retune.reject(new Error("The link changed on another device."));
    });

    expect(await screen.findByText("The link changed on another device.")).toBeTruthy();
    expect(screen.queryByTestId("share-link-url")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(3);
    });
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    row = screen.getByTestId("share-link-row-stale-retune");
    await expectActiveLinkControls(user, row, "Can comment");
    expect(bridgeMock.retuneRelayShareLink).toHaveBeenCalledTimes(1);
  });

  it("updates retune conflicts without retrying and requires fresh confirmation", async () => {
    const oldRow = readableLink("retune-conflict", {
      shareId: "share-retune",
      access: "comment",
      dependents: [dependent("old-comment", "old@example.test", "old-user", "comment")],
    });
    const freshDependents = [dependent("new-comment", "new@example.test", "new-user", "comment")];
    const freshRow = readableLink("retune-conflict", {
      shareId: "share-retune",
      access: "comment",
      dependents: freshDependents,
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [oldRow] })
      .mockResolvedValue({ links: [freshRow] });
    bridgeMock.retuneRelayShareLink.mockResolvedValueOnce({
      outcome: "dependents-changed",
      dependents: freshDependents,
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    let row = await screen.findByTestId("share-link-row-retune-conflict");
    await chooseLinkAccess(user, row, "Can view");
    let confirmation = screen.getByTestId("share-link-confirmation");
    expect(confirmation.textContent).toContain("old@example.test");
    await user.click(within(confirmation).getByRole("button", { name: "Turn off comments" }));

    expect(
      await screen.findByText(
        "Access through this link changed. Check who has it, then try again.",
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    expect(bridgeMock.retuneRelayShareLink).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.retuneRelayShareLink).toHaveBeenCalledTimes(1);

    row = screen.getByTestId("share-link-row-retune-conflict");
    await chooseLinkAccess(user, row, "Can view");
    confirmation = screen.getByTestId("share-link-confirmation");
    expect(confirmation.textContent).toContain("new@example.test");
    expect(confirmation.textContent).not.toContain("old@example.test");
  });

  it("keeps grouped lifecycle actions keyboard operable and disables pending peers", async () => {
    const add = controllable<LinkResult>();
    bridgeMock.addRelayShareLink.mockReturnValueOnce(add.promise);
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("keyboard-link", { shareId: "share-keyboard" })],
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    const group = await screen.findByTestId("share-link-group-share-keyboard");
    const row = within(group).getByTestId("share-link-row-keyboard-link");
    const retune = within(row).getByRole("button", { name: /: Can view$/ });
    retune.focus();
    expect(document.activeElement).toBe(retune);
    await user.keyboard("{Enter}");
    expect(screen.getByRole("menu", { hidden: true }).getAttribute("aria-label")).toBe(
      "Access for this link",
    );
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(
      screen.getByRole("menuitemradio", { name: "Can comment", hidden: true }),
    );
    await user.keyboard("{Enter}");
    const confirmation = screen.getByTestId("share-link-confirmation");
    expect(within(confirmation).getByRole("button", { name: "Turn on comments" })).toBeTruthy();
    const cancel = within(confirmation).getByRole("button", { name: "Cancel" });
    cancel.focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    expect(bridgeMock.retuneRelayShareLink).not.toHaveBeenCalled();

    const options = within(row).getByRole("button", { name: "Link options" });
    options.focus();
    await user.keyboard("{Enter}");
    const optionsMenu = screen.getByRole("menu", { hidden: true });
    expect(optionsMenu.getAttribute("aria-label")).toBe("Link options");
    await user.keyboard("a");
    expect(document.activeElement).toBe(
      within(optionsMenu).getByRole("menuitem", { name: "Add another link", hidden: true }),
    );
    await user.keyboard("{Enter}");
    // The link being added takes focus at its level, the next thing to choose.
    const another = screen.getByRole("region", { name: "Another link" });
    expect(another.textContent).toBe("Another linkSame commentsCan viewAdd link");
    expect(document.activeElement).toBe(screen.getByTestId("share-link-add-access-share-keyboard"));
    await user.keyboard("{Tab}");
    const submit = screen.getByTestId<HTMLButtonElement>("share-link-add-submit-share-keyboard");
    expect(document.activeElement).toBe(submit);
    await user.keyboard("{Enter}");
    expect(submit.textContent).toBe("Adding link…");
    expect(submit.disabled).toBe(true);
    expect(
      within(row)
        .getByRole("button", { name: /: Can view$/ })
        .hasAttribute("disabled"),
    ).toBe(true);
    await user.click(options);
    for (const name of ["Add another link", "New separate link", "Reset link", "End link"]) {
      const item = screen.getByRole("menuitem", { name, hidden: true });
      expect(item.getAttribute("aria-disabled")).toBe("true");
      expect(item.textContent).toBe(`${name}Wait for the current change to finish.`);
    }
    await user.click(screen.getByRole("menuitem", { name: "End link", hidden: true }));
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();

    await act(async () => {
      add.resolve({ shareId: "share-keyboard", grantId: "added", url: LINK_URL });
    });
  });

  it("keeps a newer add busy when a stale add failure arrives", async () => {
    const addA = controllable<LinkResult>();
    const addB = controllable<LinkResult>();
    bridgeMock.addRelayShareLink
      .mockReturnValueOnce(addA.promise)
      .mockReturnValueOnce(addB.promise);
    bridgeMock.listRelayShareLinks.mockImplementation(
      async ({ workspaceId }: { workspaceId: string }) => ({
        links: [
          readableLink(`grant-${workspaceId}`, {
            shareId: `share-${workspaceId}`,
          }),
        ],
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
    let group = await screen.findByTestId("share-link-group-share-ws-a");
    await addLinkWith(user, group, "Can view");

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-b"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    group = await screen.findByTestId("share-link-group-share-ws-b");
    await addLinkWith(user, group, "Can view");
    await act(async () => {
      addA.reject(new Error("The stale add failed."));
    });

    expect(screen.queryByText("The stale add failed.")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Adding link…" }).hasAttribute("disabled")).toBe(
      true,
    );

    await act(async () => {
      addB.resolve({ shareId: "share-ws-b", grantId: "added-b", url: LINK_URL_B });
    });
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL_B);
  });

  it("keeps a newer retune busy when a stale widening arrives", async () => {
    const widenA = controllable<{ outcome: "widened"; url: string }>();
    const narrowB = controllable<{ outcome: "narrowed" }>();
    bridgeMock.retuneRelayShareLink
      .mockReturnValueOnce(widenA.promise)
      .mockReturnValueOnce(narrowB.promise);
    bridgeMock.listRelayShareLinks.mockImplementation(
      async ({ workspaceId }: { workspaceId: string }) => ({
        links: [
          readableLink(`grant-${workspaceId}`, {
            shareId: `share-${workspaceId}`,
            access: workspaceId === "ws-a" ? "view" : "comment",
          }),
        ],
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
    let row = await screen.findByTestId("share-link-row-grant-ws-a");
    await chooseLinkAccess(user, row, "Can comment");
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Turn on comments",
      }),
    );

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-b"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    row = await screen.findByTestId("share-link-row-grant-ws-b");
    await chooseLinkAccess(user, row, "Can view");
    await user.click(
      within(screen.getByTestId("share-link-confirmation")).getByRole("button", {
        name: "Turn off comments",
      }),
    );

    await act(async () => {
      widenA.resolve({ outcome: "widened", url: LINK_URL_A });
    });
    expect(screen.queryByText(LINK_URL_A)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Turning off comments…" }).hasAttribute("disabled"),
    ).toBe(true);

    await act(async () => {
      narrowB.resolve({ outcome: "narrowed" });
    });
    expect(screen.queryByText(LINK_URL_A)).toBeNull();
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
  });

  it("keeps the invited line beside a minted link, lists the person invited, and copies only the link", async () => {
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );

    await user.type(screen.getByTestId("share-email"), "friend@dohc.test");
    await user.click(screen.getByTestId("share-create"));
    expect(await screen.findByText(INVITED)).toBeTruthy();

    await user.click(await screen.findByTestId("share-link-create"));
    expect((await findLinkUrl(user)).textContent).toBe(LINK_URL);

    expect(screen.getByText(INVITED)).toBeTruthy();
    expect(
      within(screen.getByTestId("share-invited-grant-1")).getByText("friend@dohc.test"),
    ).toBeTruthy();
    expect(screen.getByTestId("share-invited-grant-1").textContent).toContain(
      "Invited by emailCan view",
    );
    expect(bridgeMock.createRelayShare).toHaveBeenCalledTimes(1);
    expect(bridgeMock.createRelayShare).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      recipientEmail: "friend@dohc.test",
      access: "view",
      paths: ["docs/plan.md"],
    });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(LINK_URL);
  });

  it("stands lines in for comments not yet read, and says a reread aloud with words", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-a", { shareId: "share-a" })],
    });
    const first = controllable<DiscussionPage>();
    const again = controllable<DiscussionPage>();
    bridgeMock.listRelayShareDiscussion
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(again.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await screen.findByTestId("share-link-group-share-a");

    await toggleComments(user, group);
    const opening = within(group).getByText("Loading comments…").closest("[role=status]");
    expect(opening?.classList.contains("dohc-reveal-if-slow")).toBe(true);
    await act(async () => {
      first.resolve(discussionPage());
    });
    await within(group).findByText("No comments yet.");

    await toggleComments(user, group);
    await toggleComments(user, group);
    const words = within(group).getByText("Loading comments…");
    expect(words.tagName, "a reread draws placeholder lines where comments were shown").toBe("P");
    expect(words.getAttribute("role"), "a reread says nothing to a screen reader").toBe("status");
    await act(async () => {
      again.resolve(discussionPage());
    });
  });

  it("keeps one collapsed Comments section per eligible real share", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("link-a", { shareId: "share-a" }),
        readableLink("link-b", { shareId: "share-b" }),
        damagedLink("damaged-only", { shareId: "share-damaged" }),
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

    const groupA = await screen.findByTestId("share-link-group-share-a");
    await openMoreLinks(user);
    const groupB = screen.getByTestId("share-link-group-share-b");
    const damaged = screen.getByTestId("share-link-group-share-damaged");
    expect(await linkOptions(user, groupA)).toContain("Comments");
    expect(await linkOptions(user, groupB)).toContain("Comments");
    expect(await linkOptions(user, damaged)).toEqual(["End link"]);
    expect(screen.queryByTestId(/^share-comments-/u)).toBeNull();
    expect(bridgeMock.listRelayShareDiscussion).not.toHaveBeenCalled();

    await toggleComments(user, groupA);
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-a",
      direction: "newest-first",
    });
    expect(await within(groupA).findByText("No comments yet.")).toBeTruthy();
    expect(within(groupB).queryByText("No comments yet.")).toBeNull();
  });

  it("promotes a named dependent under a damaged sibling in an eligible group", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("readable-parent", { shareId: "share-mixed" }),
        damagedLink("damaged-parent", {
          shareId: "share-mixed",
          generation: 9,
          dependents: [
            dependent("damaged-dependent", "damaged@example.test", "damaged-user", "comment"),
          ],
        }),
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
    await openOwnerComments(user, "share-mixed");

    const dependentRow = await screen.findByTestId("share-dependent-damaged-dependent");
    await choosePersonOption(user, dependentRow, "Make independent");
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Make independent",
      }),
    );

    expect(bridgeMock.promoteRelayShareGrant).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-mixed",
      grantId: "damaged-dependent",
      expectedParentGrantId: "damaged-parent",
      expectedParentGeneration: 9,
    });
  });

  it("appends ordered pages without duplicates and renders owner tombstones", async () => {
    const first = namedComment("message-1", "First");
    const second = linkComment("message-2", "Second");
    const deleted: RelayShareDiscussionMessage = {
      messageId: "message-3",
      createdAtMs: CREATED_MS + 2,
      deleted: true,
      author: { kind: "named", displayName: "Deleted Author" },
    };
    const fourth = namedComment("message-4", "Fourth");
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(discussionPage([first, second, deleted], { nextCursor: "cursor-1" }))
      .mockResolvedValueOnce(discussionPage([second, fourth]));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");

    expect(await within(group).findByText("First")).toBeTruthy();
    expect(within(group).getByText("Second")).toBeTruthy();
    expect(within(group).getByText("Unverified")).toBeTruthy();
    expect(within(group).getByText("Comment deleted by the owner")).toBeTruthy();
    expect(within(group).queryByText("Deleted body must not render")).toBeNull();
    await user.click(within(group).getByRole("button", { name: "Show more comments" }));
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
      cursor: "cursor-1",
    });
    expect(await within(group).findByText("Fourth")).toBeTruthy();
    const messageIds = Array.from(
      group.querySelectorAll<HTMLElement>("[data-comment-message-id]"),
      (node) => node.dataset.commentMessageId,
    );
    expect(messageIds).toEqual(["message-1", "message-2", "message-4", "message-3"]);
  });

  it("orders equal-timestamp comments by the relay message id across pages", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(
        discussionPage([namedComment("a", "Lowercase a")], {
          nextCursor: "cursor-1",
        }),
      )
      .mockResolvedValueOnce(discussionPage([namedComment("Z", "Uppercase Z")]));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");

    expect(await within(group).findByText("Lowercase a")).toBeTruthy();
    await user.click(within(group).getByRole("button", { name: "Show more comments" }));
    expect(await within(group).findByText("Uppercase Z")).toBeTruthy();
    expect(
      Array.from(
        group.querySelectorAll<HTMLElement>("[data-comment-message-id]"),
        (node) => node.dataset.commentMessageId,
      ),
    ).toEqual(["Z", "a"]);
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

  it("keeps an activity tombstone when a stale owner post settles later", async () => {
    const append = controllable<{ message: RelayShareDiscussionMessage }>();
    const activity = controllable<DiscussionActivity>();
    const staleBody = "Stale posted body";
    const staleLive = namedComment("message-1", staleBody);
    const tombstone: RelayShareDiscussionMessage = {
      messageId: "message-1",
      createdAtMs: CREATED_MS,
      deleted: true,
      author: { kind: "named", displayName: "Owner Name" },
    };
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.appendRelayShareDiscussion.mockReturnValueOnce(append.promise);
    bridgeMock.pollRelayShareDiscussionActivity.mockReturnValueOnce(activity.promise);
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
    await user.type(field, staleBody);
    await user.click(within(group).getByRole("button", { name: "Post" }));
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(1);
      expect(bridgeMock.appendRelayShareDiscussion).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      activity.resolve(
        discussionActivity(2, {
          messages: [tombstone],
        }),
      );
    });
    const row = await within(group).findByTestId("share-comment-message-1");
    expect(within(row).getByText("Comment deleted by the owner")).toBeTruthy();
    expect(within(row).queryByText(staleBody)).toBeNull();

    await act(async () => {
      append.resolve({ message: staleLive });
    });
    expect(within(row).getByText("Comment deleted by the owner")).toBeTruthy();
    expect(within(row).queryByText(staleBody)).toBeNull();
  });

  it("keeps the last good owner comment and revision when activity reuses its id", async () => {
    const conflict = controllable<DiscussionActivity>();
    const original = namedComment("message-1", "Original");
    const forged = namedComment("message-1", "Forged");
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion.mockResolvedValue(
      discussionPage([original], { activityRevision: 1 }),
    );
    bridgeMock.pollRelayShareDiscussionActivity
      .mockReturnValueOnce(conflict.promise)
      .mockImplementation(() => new Promise(() => {}));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");

    expect(await within(group).findByText("Original")).toBeTruthy();
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      conflict.resolve(
        discussionActivity(2, {
          messages: [forged],
        }),
      );
    });

    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(2);
    });
    expect(within(group).getByText("Original")).toBeTruthy();
    expect(within(group).queryByText("Forged")).toBeNull();
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ since: 1 }),
    );
  });

  it("does not apply principal state from a rejected activity page", async () => {
    const conflict = controllable<DiscussionActivity>();
    const retry = controllable<DiscussionActivity>();
    const original = linkComment("message-1", "Original", {
      linkPrincipalId: "principal-1",
    });
    const forged = linkComment("message-1", "Forged", {
      linkPrincipalId: "principal-1",
    });
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion.mockResolvedValue(
      discussionPage([original], { activityRevision: 1 }),
    );
    bridgeMock.pollRelayShareDiscussionActivity
      .mockReturnValueOnce(conflict.promise)
      .mockReturnValueOnce(retry.promise)
      .mockImplementation(() => new Promise(() => {}));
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
    expect(within(row).queryByRole("button", { name: "Block" }) !== null).toBe(true);

    await act(async () => {
      conflict.resolve(
        discussionActivity(2, {
          messages: [forged],
          principals: [{ principalId: "principal-1", blocked: true }],
        }),
      );
    });
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ since: 1 }),
    );
    await act(async () => {
      retry.resolve(discussionActivity(2));
    });
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(3);
    });

    expect(within(row).queryByRole("button", { name: "Block" }) !== null).toBe(true);
    expect(within(row).queryByRole("button", { name: "Unblock" })).toBeNull();
  });

  it("keeps the last good window when a full read conflicts on an existing id", async () => {
    const original = namedComment("message-1", "Original");
    const forged = namedComment("message-1", "Forged");
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(discussionPage([original], { activityRevision: 1 }))
      .mockResolvedValueOnce(discussionPage([forged], { activityRevision: 2 }));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");
    expect(await within(group).findByText("Original")).toBeTruthy();

    await toggleComments(user, group);
    await toggleComments(user, group);

    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(2);
    });
    expect(within(group).queryByText("dohc could not load comments.") !== null).toBe(true);
    expect(within(group).queryByText("Original") !== null).toBe(true);
    expect(within(group).queryByText("Forged")).toBeNull();
  });

  it.each([
    {
      label: "more than 2,000 normalized code points",
      body: "a".repeat(2_001),
    },
    {
      label: "more than 8,000 raw bytes despite a short NFC form",
      body: "\u1100\u1161\u11a8".repeat(889),
    },
  ])("keeps an owner draft with $label local and editable", async ({ body }) => {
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

    fireEvent.change(field, { target: { value: body } });

    const alert = within(group).queryByRole("alert");
    expect(alert).not.toBeNull();
    if (alert === null) return;
    expect(alert.textContent).toBe("This comment is too long. Shorten it before posting.");
    expect(alert.id).not.toBe("");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.getAttribute("aria-describedby")).toBe(alert.id);
    expect((field as HTMLTextAreaElement).disabled).toBe(false);
    expect(within(group).getByRole("button", { name: "Post" }).hasAttribute("disabled")).toBe(true);
    expect(within(group).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(bridgeMock.appendRelayShareDiscussion).not.toHaveBeenCalled();
  });

  it.each([
    ["leading", "\u0000hello", "hello"],
    ["interior", "hello\u0000world", "helloworld"],
  ] as const)("removes a %s NUL before an owner draft can post", async (_case, draft, visible) => {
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
  });

  it("posts an owner draft at the exact body boundary", async () => {
    const body = "😀".repeat(2_000);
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

    fireEvent.change(field, { target: { value: body } });

    expect(field.hasAttribute("aria-invalid")).toBe(false);
    expect(field.hasAttribute("aria-describedby")).toBe(false);
    expect(within(group).queryByText("This comment is too long.")).toBeNull();
    const post = within(group).getByRole("button", { name: "Post" });
    expect(post.hasAttribute("disabled")).toBe(false);
    await user.click(post);
    expect(bridgeMock.appendRelayShareDiscussion).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-1",
      body,
      idempotencyKey: expect.stringMatching(/^[\x20-\x7e]{1,64}$/u),
    });
  });

  it("retries a failed discussion load without changing the draft", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockRejectedValueOnce(new Error("private relay detail"))
      .mockResolvedValueOnce(discussionPage([namedComment("message-1", "Loaded")]));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");
    expect(await within(group).findByText("dohc could not load comments.")).toBeTruthy();
    const field = within(group).getByRole("textbox", { name: "Add a comment" });
    await user.type(field, "Draft survives");
    await user.click(within(group).getByRole("button", { name: "Try again" }));
    expect(await within(group).findByText("Loaded")).toBeTruthy();
    expect(within(group).queryByText("dohc could not load comments.")).toBeNull();
    expect((field as HTMLTextAreaElement).value).toBe("Draft survives");
  });

  it("retries a failed authoritative refresh without the stale page cursor", async () => {
    const live = namedComment("message-1", "Delete this body");
    const tombstone: RelayShareDiscussionMessage = {
      messageId: "message-1",
      createdAtMs: CREATED_MS,
      deleted: true,
      author: { kind: "named", displayName: "Owner Name" },
    };
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(discussionPage([live], { nextCursor: "stale-page-cursor" }))
      .mockRejectedValueOnce(new Error("authoritative refresh failed"))
      .mockResolvedValueOnce(discussionPage([tombstone]));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");
    const message = await within(group).findByTestId("share-comment-message-1");
    await user.click(within(message).getByRole("button", { name: "Delete comment" }));
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Delete comment",
      }),
    );

    expect(await within(group).findByText("dohc could not load comments.")).toBeTruthy();
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
    });
    await user.click(within(group).getByRole("button", { name: "Try again" }));
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(3, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
    });
    expect(await within(group).findByText("Comment deleted by the owner")).toBeTruthy();
    expect(within(group).queryByText("Delete this body")).toBeNull();
  });

  it("retries a failed page with the same opaque cursor and keeps earlier rows", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(
        discussionPage([namedComment("message-1", "First page")], {
          nextCursor: "opaque-page-cursor",
        }),
      )
      .mockRejectedValueOnce(new Error("page failed"))
      .mockResolvedValueOnce(discussionPage([namedComment("message-2", "Second page")]));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");
    expect(await within(group).findByText("First page")).toBeTruthy();
    await user.click(within(group).getByRole("button", { name: "Show more comments" }));

    expect(await within(group).findByText("dohc could not load comments.")).toBeTruthy();
    expect(within(group).getByText("First page")).toBeTruthy();
    await user.click(within(group).getByRole("button", { name: "Try again" }));
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(3, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
      cursor: "opaque-page-cursor",
    });
    expect(await within(group).findByText("Second page")).toBeTruthy();
    expect(within(group).getByText("First page")).toBeTruthy();
  });

  it("reloads delete, principal block, and share pause changes from authority", async () => {
    const named = namedComment("message-1", "Remove me");
    const link = linkComment("message-2", "Moderate me");
    const tombstone: RelayShareDiscussionMessage = {
      messageId: "message-1",
      createdAtMs: CREATED_MS,
      deleted: true,
      author: { kind: "named", displayName: "Owner Name" },
    };
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(discussionPage([named, link]))
      .mockResolvedValueOnce(discussionPage([tombstone, link]))
      .mockResolvedValueOnce(
        discussionPage([tombstone, linkComment("message-2", "Moderate me", { blocked: true })]),
      )
      .mockResolvedValueOnce(discussionPage([tombstone, link]))
      .mockResolvedValueOnce(discussionPage([tombstone, link], { linkCommentsPaused: true }))
      .mockResolvedValueOnce(discussionPage([tombstone, link]));
    bridgeMock.pauseRelayShareDiscussion.mockRejectedValueOnce(new Error("private failure"));
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");
    const namedRow = await within(group).findByTestId("share-comment-message-1");
    await user.click(within(namedRow).getByRole("button", { name: "Delete comment" }));
    let confirmation = screen.getByTestId("owner-comments-confirmation");
    expect(confirmation.querySelector("p")?.textContent).toBe(
      "Delete this comment? This cannot be undone. Readers see that a comment was deleted.",
    );
    await user.click(within(confirmation).getByRole("button", { name: "Delete comment" }));
    expect(bridgeMock.deleteRelayShareDiscussionMessage).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-1",
      messageId: "message-1",
    });
    expect(await within(group).findByText("Comment deleted by the owner")).toBeTruthy();

    let linkRow = within(group).getByTestId("share-comment-message-2");
    await user.click(within(linkRow).getByRole("button", { name: "Block" }));
    confirmation = screen.getByTestId("owner-comments-confirmation");
    expect(confirmation.querySelector("p")?.textContent).toBe(
      "Block Link Visitor? They cannot comment through this link from this browser until you unblock them. They can still comment from another browser or another link. To stop everyone with this link, reset it.",
    );
    await user.click(within(confirmation).getByRole("button", { name: "Block" }));
    expect(bridgeMock.blockRelayShareDiscussionPrincipal).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-1",
      principalId: "principal-1",
    });
    linkRow = await within(group).findByTestId("share-comment-message-2");
    await user.click(within(linkRow).getByRole("button", { name: "Unblock" }));
    expect(bridgeMock.unblockRelayShareDiscussionPrincipal).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-1",
      principalId: "principal-1",
    });
    expect(await within(group).findByRole("button", { name: "Block" })).toBeTruthy();

    await user.click(within(group).getByRole("button", { name: "Pause link comments" }));
    expect(bridgeMock.pauseRelayShareDiscussion).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-1",
    });
    expect(
      await within(group).findByText(
        "Link comments are paused. People with links can still read everything.",
      ),
    ).toBeTruthy();
    expect(within(group).queryByText("dohc could not complete that change.")).toBeNull();
    await user.click(within(group).getByRole("button", { name: "Resume link comments" }));
    expect(bridgeMock.resumeRelayShareDiscussion).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-1",
    });
    expect(await within(group).findByRole("button", { name: "Pause link comments" })).toBeTruthy();
  });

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

  it("keeps an authoritative reconciliation ahead of a blocked history-page request", async () => {
    const available = linkComment("message-1", "Moderate after commit");
    const blocked = linkComment("message-1", "Moderate after commit", {
      blocked: true,
    });
    const reconciliation = controllable<DiscussionPage>();
    const mutation = controllable<unknown>();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(
        discussionPage([available], {
          activityRevision: 81,
          nextCursor: "older-page",
        }),
      )
      .mockReturnValueOnce(reconciliation.promise);
    bridgeMock.blockRelayShareDiscussionPrincipal.mockReturnValueOnce(mutation.promise);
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
    const showMore = within(group).getByRole("button", {
      name: "Show more comments",
    });

    await user.click(within(row).getByRole("button", { name: "Block" }));
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Block",
      }),
    );

    await act(async () => {
      mutation.reject(new Error("block response lost after commit"));
      await Promise.resolve();
      fireEvent.click(showMore);
    });
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
    });
    expect(within(group).queryByText("dohc could not complete that change.")).not.toBeNull();
    expect(
      within(group).getByRole("button", { name: "Show more comments" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(2);
    expect(within(group).queryByText("dohc could not complete that change.")).not.toBeNull();

    await act(async () => {
      reconciliation.resolve(
        discussionPage([blocked], {
          activityRevision: 82,
          nextCursor: "older-page",
        }),
      );
    });

    const refreshedRow = within(group).getByTestId("share-comment-message-1");
    expect(within(refreshedRow).queryByRole("button", { name: "Unblock" })).not.toBeNull();
    expect(within(group).queryByText("dohc could not complete that change.")).toBeNull();
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: oldPoll.pollId,
    });
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        workspaceId: "ws-1",
        shareId: "share-1",
        since: 82,
      }),
    );
  });

  it("keeps reconciliation priority through a failed full read and retry", async () => {
    const available = linkComment("message-1", "Moderate through retry");
    const blocked = linkComment("message-1", "Moderate through retry", {
      blocked: true,
    });
    const retry = controllable<DiscussionPage>();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(
        discussionPage([available], {
          activityRevision: 91,
          nextCursor: "older-page",
        }),
      )
      .mockRejectedValueOnce(new Error("reconciliation read failed"))
      .mockImplementationOnce(({ cursor }: { cursor?: string }) =>
        cursor === undefined
          ? retry.promise
          : Promise.resolve(
              discussionPage([available], {
                activityRevision: 91,
                nextCursor: null,
              }),
            ),
      );
    bridgeMock.blockRelayShareDiscussionPrincipal.mockRejectedValueOnce(
      new Error("block response lost after commit"),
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

    await user.click(within(row).getByRole("button", { name: "Block" }));
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Block",
      }),
    );

    expect(await within(group).findByText("dohc could not load comments.")).toBeTruthy();
    expect(within(group).queryByText("dohc could not complete that change.")).not.toBeNull();
    expect(within(group).getByText("Moderate through retry")).toBeTruthy();
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(2);
    const showMore = within(group).getByRole("button", {
      name: "Show more comments",
    });
    expect(showMore.hasAttribute("disabled")).toBe(true);
    await user.click(showMore);
    expect(within(group).queryByText("dohc could not load comments.")).not.toBeNull();
    expect(within(group).queryByText("dohc could not complete that change.")).not.toBeNull();
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(2);

    await user.click(within(group).getByRole("button", { name: "Try again" }));
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(3, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
    });
    expect(within(group).queryByText("dohc could not load comments.")).not.toBeNull();
    expect(within(group).queryByText("dohc could not complete that change.")).not.toBeNull();
    expect(within(group).getByText("Moderate through retry")).toBeTruthy();
    const retryShowMore = within(group).getByRole("button", {
      name: "Show more comments",
    });
    expect(retryShowMore.hasAttribute("disabled")).toBe(true);
    await user.click(retryShowMore);
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(3);

    await act(async () => {
      retry.resolve(
        discussionPage([blocked], {
          activityRevision: 92,
          nextCursor: "older-page",
        }),
      );
    });

    const refreshedRow = within(group).getByTestId("share-comment-message-1");
    expect(within(refreshedRow).queryByRole("button", { name: "Unblock" })).not.toBeNull();
    expect(within(group).queryByText("dohc could not load comments.")).toBeNull();
    expect(within(group).queryByText("dohc could not complete that change.")).toBeNull();
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: oldPoll.pollId,
    });
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        workspaceId: "ws-1",
        shareId: "share-1",
        since: 92,
      }),
    );
  });

  it("keeps successor comments current while an old scope read settles", async () => {
    const scopeAFull = controllable<DiscussionPage>();
    const scopeBFull = controllable<DiscussionPage>();
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [readableLink("link-a", { shareId: "share-shared" })],
      })
      .mockResolvedValueOnce({
        links: [
          readableLink("link-b", {
            shareId: "share-shared",
            selector: { paths: [], versionId: "version-b" },
          }),
        ],
      });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(
        discussionPage([linkComment("message-a", "Scope A state")], {
          activityRevision: 101,
          nextCursor: "older-a",
        }),
      )
      .mockReturnValueOnce(scopeAFull.promise)
      .mockResolvedValueOnce(
        discussionPage([linkComment("message-b", "Scope B state")], {
          activityRevision: 111,
          nextCursor: "older-b",
        }),
      )
      .mockReturnValueOnce(scopeBFull.promise);
    bridgeMock.blockRelayShareDiscussionPrincipal.mockRejectedValueOnce(
      new Error("scope A response lost after commit"),
    );
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const groupA = await openOwnerComments(user, "share-shared");
    const rowA = await within(groupA).findByTestId("share-comment-message-a");
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(1, {
      workspaceId: "ws-1",
      shareId: "share-shared",
      direction: "newest-first",
    });
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(1);
    });
    const pollA = bridgeMock.pollRelayShareDiscussionActivity.mock.calls[0]![0];
    expect(pollA).toMatchObject({
      workspaceId: "ws-1",
      shareId: "share-shared",
      since: 101,
    });
    await user.click(within(rowA).getByRole("button", { name: "Block" }));
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Block",
      }),
    );
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-shared",
      direction: "newest-first",
    });
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: pollA.pollId,
    });

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-b" }}
        onClose={() => {}}
      />,
    );
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    const groupB = await screen.findByTestId("share-link-group-share-shared");

    await toggleComments(user, groupB);
    const seedB = await within(groupB).findByTestId("share-comment-message-b");
    expect(within(seedB).getByText("Scope B state")).toBeTruthy();
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(3, {
      workspaceId: "ws-1",
      shareId: "share-shared",
      direction: "newest-first",
    });
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(2);
    });
    const pollB = bridgeMock.pollRelayShareDiscussionActivity.mock.calls[1]![0];
    expect(pollB).toMatchObject({
      workspaceId: "ws-1",
      shareId: "share-shared",
      since: 111,
    });
    await user.click(within(seedB).getByRole("button", { name: "Block" }));
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Block",
      }),
    );
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(4);
    });
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(4, {
      workspaceId: "ws-1",
      shareId: "share-shared",
      direction: "newest-first",
    });
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: pollB.pollId,
    });

    await act(async () => {
      scopeAFull.resolve(
        discussionPage([namedComment("message-a-late", "Late Scope A state")], {
          activityRevision: 102,
        }),
      );
    });
    expect(within(groupB).queryByText("Late Scope A state")).toBeNull();
    expect(within(groupB).queryByText("Scope A state")).toBeNull();
    expect(within(groupB).getByText("Scope B state")).toBeTruthy();
    const scopeBCursor = within(groupB).getByRole("button", {
      name: "Show more comments",
    });
    expect(scopeBCursor.hasAttribute("disabled")).toBe(true);
    await user.click(scopeBCursor);
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(4);
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(2);

    await act(async () => {
      scopeBFull.resolve(
        discussionPage(
          [
            linkComment("message-b", "Scope B state", {
              blocked: true,
            }),
          ],
          {
            activityRevision: 112,
            nextCursor: "older-b",
          },
        ),
      );
    });
    expect(within(groupB).queryByText("Late Scope A state")).toBeNull();
    const rowB = within(groupB).getByTestId("share-comment-message-b");
    expect(within(rowB).getByRole("button", { name: "Unblock" })).toBeTruthy();
    expect(
      within(groupB).getByRole("button", { name: "Show more comments" }).hasAttribute("disabled"),
    ).toBe(false);
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(3);
    });
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        workspaceId: "ws-1",
        shareId: "share-shared",
        since: 112,
      }),
    );
  });

  it("reconciles lost block and unblock responses without reading either inventory", async () => {
    const available = linkComment("message-1", "Moderate after commit");
    const blocked = linkComment("message-1", "Moderate after commit", {
      blocked: true,
    });
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(discussionPage([available], { activityRevision: 31 }))
      .mockResolvedValueOnce(discussionPage([blocked], { activityRevision: 32 }))
      .mockResolvedValueOnce(discussionPage([available], { activityRevision: 33 }));
    bridgeMock.blockRelayShareDiscussionPrincipal.mockRejectedValueOnce(
      new Error("block response lost after commit"),
    );
    bridgeMock.unblockRelayShareDiscussionPrincipal.mockRejectedValueOnce(
      new Error("unblock response lost after commit"),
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
    let row = await within(group).findByTestId("share-comment-message-1");
    const linkInventoryCalls = bridgeMock.listRelayShareLinks.mock.calls.length;
    const grantInventoryCalls = bridgeMock.listRelayShares.mock.calls.length;

    await user.click(within(row).getByRole("button", { name: "Block" }));
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Block",
      }),
    );
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(2);
    });
    row = await within(group).findByTestId("share-comment-message-1");
    expect(await within(row).findByRole("button", { name: "Unblock" })).toBeTruthy();

    await user.click(within(row).getByRole("button", { name: "Unblock" }));
    row = await within(group).findByTestId("share-comment-message-1");
    expect(await within(row).findByRole("button", { name: "Block" })).toBeTruthy();
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
    });
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(3, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
    });
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(linkInventoryCalls);
    expect(bridgeMock.listRelayShares).toHaveBeenCalledTimes(grantInventoryCalls);
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(3);
    });
    expect(
      bridgeMock.pollRelayShareDiscussionActivity.mock.calls.map(([payload]) => payload.since),
    ).toEqual([31, 32, 33]);
  });

  it("reconciles lost pause and resume responses without reading either inventory", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(discussionPage([], { activityRevision: 41 }))
      .mockResolvedValueOnce(
        discussionPage([], {
          activityRevision: 42,
          linkCommentsPaused: true,
        }),
      )
      .mockResolvedValueOnce(discussionPage([], { activityRevision: 43 }));
    bridgeMock.pauseRelayShareDiscussion.mockRejectedValueOnce(
      new Error("pause response lost after commit"),
    );
    bridgeMock.resumeRelayShareDiscussion.mockRejectedValueOnce(
      new Error("resume response lost after commit"),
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
    expect(await within(group).findByRole("button", { name: "Pause link comments" })).toBeTruthy();
    const linkInventoryCalls = bridgeMock.listRelayShareLinks.mock.calls.length;
    const grantInventoryCalls = bridgeMock.listRelayShares.mock.calls.length;

    await user.click(within(group).getByRole("button", { name: "Pause link comments" }));
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(2);
    });
    expect(
      await within(group).findByText(
        "Link comments are paused. People with links can still read everything.",
      ),
    ).toBeTruthy();
    expect(within(group).getByRole("button", { name: "Resume link comments" })).toBeTruthy();

    await user.click(within(group).getByRole("button", { name: "Resume link comments" }));
    expect(await within(group).findByRole("button", { name: "Pause link comments" })).toBeTruthy();
    expect(
      within(group).queryByText(
        "Link comments are paused. People with links can still read everything.",
      ),
    ).toBeNull();
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
    });
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(3, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
    });
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(linkInventoryCalls);
    expect(bridgeMock.listRelayShares).toHaveBeenCalledTimes(grantInventoryCalls);
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(3);
    });
    expect(
      bridgeMock.pollRelayShareDiscussionActivity.mock.calls.map(([payload]) => payload.since),
    ).toEqual([41, 42, 43]);
  });

  it("keeps the loaded discussion and both errors until reconciliation retry succeeds", async () => {
    const live = namedComment("message-1", "Still loaded after read failure");
    const tombstone: RelayShareDiscussionMessage = {
      messageId: "message-1",
      createdAtMs: CREATED_MS,
      deleted: true,
      author: { kind: "named", displayName: "Owner Name" },
    };
    const retry = controllable<DiscussionPage>();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(discussionPage([live], { activityRevision: 51 }))
      .mockRejectedValueOnce(new Error("reconciliation read failed"))
      .mockReturnValueOnce(retry.promise);
    bridgeMock.deleteRelayShareDiscussionMessage.mockRejectedValueOnce(
      new Error("delete response lost after commit"),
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
    expect(await within(group).findByText("dohc could not load comments.")).toBeTruthy();
    expect(within(group).queryByText("dohc could not complete that change.")).not.toBeNull();
    expect(within(group).getByText("Still loaded after read failure")).toBeTruthy();
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: oldPoll.pollId,
    });
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(1);

    await user.click(within(group).getByRole("button", { name: "Try again" }));
    expect(within(group).queryByText("dohc could not complete that change.")).not.toBeNull();
    expect(within(group).getByText("Still loaded after read failure")).toBeTruthy();
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(3, {
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
    });
    await act(async () => {
      retry.resolve(discussionPage([tombstone], { activityRevision: 52 }));
    });

    expect(await within(group).findByText("Comment deleted by the owner")).toBeTruthy();
    expect(within(group).queryByText("dohc could not load comments.")).toBeNull();
    expect(within(group).queryByText("dohc could not complete that change.")).toBeNull();
    expect(within(group).queryByText("Still loaded after read failure")).toBeNull();
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(2);
    });
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        shareId: "share-1",
        since: 52,
      }),
    );
  });

  it("does not reconcile a rejected mutation from a replaced target", async () => {
    const pause = controllable<{ linkCommentsPaused: true }>();
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [readableLink("link-a", { shareId: "share-shared" })],
      })
      .mockResolvedValueOnce({
        links: [
          readableLink("link-b", {
            shareId: "share-shared",
            selector: { paths: [], versionId: "version-b" },
          }),
        ],
      });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(
        discussionPage([namedComment("message-a", "Old target state")], {
          activityRevision: 61,
        }),
      )
      .mockResolvedValueOnce(
        discussionPage([namedComment("message-b", "Current target state")], {
          activityRevision: 71,
        }),
      )
      .mockResolvedValueOnce(
        discussionPage([], {
          activityRevision: 62,
          linkCommentsPaused: true,
        }),
      );
    bridgeMock.pauseRelayShareDiscussion.mockReturnValueOnce(pause.promise);
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const groupA = await openOwnerComments(user, "share-shared");
    expect(await within(groupA).findByText("Old target state")).toBeTruthy();
    await user.click(within(groupA).getByRole("button", { name: "Pause link comments" }));

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-b" }}
        onClose={() => {}}
      />,
    );
    const groupB = await openOwnerComments(user, "share-shared");
    expect(await within(groupB).findByText("Current target state")).toBeTruthy();
    const discussionCallsBeforeRejection = bridgeMock.listRelayShareDiscussion.mock.calls.length;

    await act(async () => {
      pause.reject(new Error("old target response lost after commit"));
    });

    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(
      discussionCallsBeforeRejection,
    );
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-shared",
      direction: "newest-first",
    });
    expect(screen.queryByText("Old target state")).toBeNull();
    expect(screen.queryByText("dohc could not complete that change.")).toBeNull();
    expect(
      screen.queryByText("Link comments are paused. People with links can still read everything."),
    ).toBeNull();
    expect(within(groupB).getByText("Current target state")).toBeTruthy();
  });

  it("keeps a confirmation-action error visible through its pending retry", async () => {
    const retry = controllable<{
      message: { messageId: string; createdAtMs: number; deleted: true };
    }>();
    const reconciliation = controllable<DiscussionPage>();
    const live = namedComment("message-1", "Retry deletion");
    const tombstone: RelayShareDiscussionMessage = {
      messageId: "message-1",
      createdAtMs: CREATED_MS,
      deleted: true,
      author: { kind: "named", displayName: "Owner Name" },
    };
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(discussionPage([live]))
      .mockReturnValueOnce(reconciliation.promise)
      .mockResolvedValueOnce(discussionPage([tombstone]));
    bridgeMock.deleteRelayShareDiscussionMessage
      .mockRejectedValueOnce(new Error("delete failed"))
      .mockReturnValueOnce(retry.promise);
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
    await user.click(within(row).getByRole("button", { name: "Delete comment" }));
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Delete comment",
      }),
    );
    expect(await within(group).findByText("dohc could not complete that change.")).toBeTruthy();

    await user.click(within(row).getByRole("button", { name: "Delete comment" }));
    expect(within(group).getByText("dohc could not complete that change.")).toBeTruthy();
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Delete comment",
      }),
    );
    expect(bridgeMock.deleteRelayShareDiscussionMessage).toHaveBeenCalledTimes(2);
    expect(within(group).getByText("dohc could not complete that change.")).toBeTruthy();

    await act(async () => {
      retry.resolve({
        message: {
          messageId: "message-1",
          createdAtMs: CREATED_MS,
          deleted: true,
        },
      });
    });
    expect(await within(group).findByText("Comment deleted by the owner")).toBeTruthy();
    expect(within(group).queryByText("dohc could not complete that change.")).toBeNull();
  });

  it("keeps a direct pause error visible through its pending retry", async () => {
    const retry = controllable<{ linkCommentsPaused: true }>();
    const reconciliation = controllable<DiscussionPage>();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(discussionPage())
      .mockReturnValueOnce(reconciliation.promise)
      .mockResolvedValueOnce(discussionPage([], { linkCommentsPaused: true }));
    bridgeMock.pauseRelayShareDiscussion
      .mockRejectedValueOnce(new Error("pause failed"))
      .mockReturnValueOnce(retry.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");
    await user.click(within(group).getByRole("button", { name: "Pause link comments" }));
    expect(await within(group).findByText("dohc could not complete that change.")).toBeTruthy();

    await user.click(within(group).getByRole("button", { name: "Pause link comments" }));
    expect(bridgeMock.pauseRelayShareDiscussion).toHaveBeenCalledTimes(2);
    expect(within(group).getByText("dohc could not complete that change.")).toBeTruthy();
    await act(async () => {
      retry.resolve({ linkCommentsPaused: true });
    });
    expect(
      await within(group).findByText(
        "Link comments are paused. People with links can still read everything.",
      ),
    ).toBeTruthy();
    expect(within(group).queryByText("dohc could not complete that change.")).toBeNull();
  });

  it("promotes under the displayed parent and keeps Remove access reachable, which acts at once", async () => {
    const parentWithDependent = readableLink("parent-link", {
      shareId: "share-1",
      generation: 7,
      dependents: [dependent("dependent-1", "friend@example.test", "friend-user", "comment")],
    });
    const parentWithoutDependent = { ...parentWithDependent, dependents: [] };
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [parentWithDependent],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [],
      })
      .mockResolvedValueOnce({
        links: [parentWithoutDependent],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [independentGrant("dependent-1", { shareId: "share-1" })],
      })
      .mockResolvedValueOnce({
        links: [parentWithoutDependent],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [],
      });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await openOwnerComments(user, "share-1");
    const dependentRow = await screen.findByTestId("share-dependent-dependent-1");
    expect(dependentRow.textContent).toContain("Joined through a linkCan comment");
    // Their level follows the link, so it is words, and the row's one control is its menu.
    expect(
      within(dependentRow)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Options for friend@example.test"]);
    await choosePersonOption(user, dependentRow, "Make independent");
    const confirmation = screen.getByTestId("owner-comments-confirmation");
    expect(confirmation.querySelector("p")?.textContent).toBe(
      "Make friend@example.test's access independent of this link? This is permanent. Resetting or ending the link no longer affects their access. You can end their access here at any time.",
    );
    await user.click(within(confirmation).getByRole("button", { name: "Make independent" }));
    expect(bridgeMock.promoteRelayShareGrant).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-1",
      grantId: "dependent-1",
      expectedParentGrantId: "parent-link",
      expectedParentGeneration: 7,
    });

    const independentRow = await screen.findByTestId("share-independent-dependent-1");
    await choosePersonOption(user, independentRow, "Remove access");
    expect(screen.queryByTestId("owner-comments-confirmation")).toBeNull();
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-1",
      grantId: "dependent-1",
    });
    await act(async () => {});
    expect(screen.queryByTestId("share-independent-dependent-1")).toBeNull();
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(3);
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();
  });

  it("refreshes stale owner inventories after promotion fails and keeps recovery reachable", async () => {
    const retry = controllable<{
      grantId: string;
      access: "comment";
      generation: number;
      status: "active";
      revokedAtMs: null;
      parentGrantId: null;
    }>();
    const staleParent = readableLink("parent-link", {
      shareId: "share-1",
      generation: 7,
      dependents: [dependent("dependent-1", "friend@example.test", "friend-user", "comment")],
    });
    const currentParent = { ...staleParent, generation: 8 };
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [staleParent],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [independentGrant("stale-independent")],
      })
      .mockResolvedValueOnce({
        links: [currentParent],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [independentGrant("current-independent")],
      });
    bridgeMock.promoteRelayShareGrant
      .mockRejectedValueOnce(new Error("stale parent generation"))
      .mockReturnValueOnce(retry.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await openOwnerComments(user, "share-1");
    expect(await screen.findByTestId("share-independent-stale-independent")).toBeTruthy();
    await choosePersonOption(
      user,
      await screen.findByTestId("share-dependent-dependent-1"),
      "Make independent",
    );
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Make independent",
      }),
    );

    expect(
      await within(screen.getByTestId("share-people-share-1")).findByText(
        "dohc could not complete that change.",
      ),
    ).toBeTruthy();
    expect(await screen.findByTestId("share-independent-current-independent")).toBeTruthy();
    expect(screen.queryByTestId("share-independent-stale-independent")).toBeNull();
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();
    expect(
      within(screen.getByTestId("share-people-share-1")).getByText(
        "dohc could not complete that change.",
      ),
    ).toBeTruthy();

    await choosePersonOption(
      user,
      screen.getByTestId("share-dependent-dependent-1"),
      "Make independent",
    );
    expect(
      within(screen.getByTestId("share-people-share-1")).getByText(
        "dohc could not complete that change.",
      ),
    ).toBeTruthy();
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Make independent",
      }),
    );
    expect(bridgeMock.promoteRelayShareGrant).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      shareId: "share-1",
      grantId: "dependent-1",
      expectedParentGrantId: "parent-link",
      expectedParentGeneration: 8,
    });
    expect(
      within(screen.getByTestId("share-people-share-1")).getByText(
        "dohc could not complete that change.",
      ),
    ).toBeTruthy();
  });

  it("retries an initial bounded inventory failure without account inventory", async () => {
    bridgeMock.listRelayShareLinks
      .mockRejectedValueOnce(new Error("private inventory failure"))
      .mockResolvedValueOnce({
        links: [readableLink("link-1", { shareId: "share-1" })],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [independentGrant("independent-1")],
      });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const error = await screen.findByText("private inventory failure");

    await user.click(within(error.parentElement!).getByRole("button", { name: "Try again" }));
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    await openOwnerComments(user, "share-1");
    const independent = await screen.findByTestId("share-independent-independent-1");
    expect(screen.queryByText("private inventory failure")).toBeNull();
    expect(
      within(independent).getByRole("button", { name: /: Can (view|comment|edit)$/ }),
    ).toBeTruthy();
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();
  });

  it("keeps promotion recovery reachable when its bounded refresh fails", async () => {
    const parentWithDependent = readableLink("parent-link", {
      shareId: "share-1",
      generation: 7,
      dependents: [dependent("dependent-1", "friend@example.test", "friend-user", "comment")],
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [parentWithDependent],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [independentGrant("existing-1", { shareId: "share-1" })],
      })
      .mockRejectedValueOnce(new Error("bounded refresh failure"))
      .mockResolvedValueOnce({
        links: [{ ...parentWithDependent, dependents: [] }],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [
          independentGrant("existing-1", { shareId: "share-1" }),
          independentGrant("dependent-1", { shareId: "share-1" }),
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
    await openOwnerComments(user, "share-1");
    await choosePersonOption(
      user,
      await screen.findByTestId("share-dependent-dependent-1"),
      "Make independent",
    );
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Make independent",
      }),
    );

    const error = await screen.findByText("bounded refresh failure");
    expect(screen.getByTestId("share-dependent-dependent-1")).toBeTruthy();
    expect(screen.queryByTestId("share-independent-dependent-1")).toBeNull();
    expect(screen.getByTestId("share-independent-existing-1")).toBeTruthy();
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    await user.click(within(error.parentElement!).getByRole("button", { name: "Try again" }));
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(3);
    const independent = await screen.findByTestId("share-independent-dependent-1");
    expect(
      within(independent).getByRole("button", { name: /: Can (view|comment|edit)$/ }),
    ).toBeTruthy();
    expect(screen.queryByTestId("share-dependent-dependent-1")).toBeNull();
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();
  });

  it("ignores a bounded inventory failure from an old target", async () => {
    const stale = controllable<{
      links: LinkRow[];
      supportedLinkAccess: ["view", "comment"];
      independentGrants: ReadableGrantedRow[];
    }>();
    bridgeMock.listRelayShareLinks.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({
      links: [
        readableLink("version-link", {
          shareId: "share-version",
          selector: { paths: [], versionId: "version-2" },
        }),
      ],
      supportedLinkAccess: ["view", "comment"],
      independentGrants: [],
    });
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(1);
    });
    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-2" }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-version");
    await act(async () => {
      stale.reject(new Error("stale inventory failure"));
    });
    expect(screen.queryByText("stale inventory failure")).toBeNull();
    expect(within(group).getByRole("textbox", { name: "Add a comment" })).toBeTruthy();
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();
  });

  it("ignores an older bounded refresh failure after a replacement target request", async () => {
    const stale = controllable<{
      links: LinkRow[];
      supportedLinkAccess: ["view", "comment"];
      independentGrants: ReadableGrantedRow[];
    }>();
    const parent = readableLink("parent-link", {
      shareId: "share-1",
      dependents: [dependent("dependent-1", "friend@example.test", "friend-user", "comment")],
    });
    const versionLink = readableLink("version-link", {
      shareId: "share-version",
      selector: { paths: [], versionId: "version-2" },
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [parent],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [],
      })
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({
        links: [versionLink],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [independentGrant("version-root", { shareId: "share-version" })],
      });
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    await openOwnerComments(user, "share-1");
    await choosePersonOption(
      user,
      await screen.findByTestId("share-dependent-dependent-1"),
      "Make independent",
    );
    await user.click(
      within(screen.getByTestId("owner-comments-confirmation")).getByRole("button", {
        name: "Make independent",
      }),
    );
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
    });
    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-2" }}
        onClose={() => {}}
      />,
    );
    await openOwnerComments(user, "share-version");
    expect(await screen.findByTestId("share-independent-version-root")).toBeTruthy();
    await act(async () => {
      stale.reject(new Error("replaced inventory failure"));
    });
    expect(screen.queryByText("replaced inventory failure")).toBeNull();
    expect(screen.getByTestId("share-independent-version-root")).toBeTruthy();
    expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(3);
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();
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

  it("lets a newer read win and refuses an append after Close", async () => {
    const firstRead = controllable<DiscussionPage>();
    const secondRead = controllable<DiscussionPage>();
    const append = controllable<{ message: RelayShareDiscussionMessage }>();
    const onClose = vi.fn();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion
      .mockReturnValueOnce(firstRead.promise)
      .mockReturnValueOnce(secondRead.promise);
    bridgeMock.appendRelayShareDiscussion.mockReturnValueOnce(append.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={onClose}
      />,
    );
    const group = await openOwnerComments(user, "share-1");
    await toggleComments(user, group);
    await toggleComments(user, group);
    await act(async () => {
      secondRead.resolve(discussionPage([namedComment("current", "Current page")]));
    });
    expect(await within(group).findByText("Current page")).toBeTruthy();
    const activityPollId = bridgeMock.pollRelayShareDiscussionActivity.mock.calls[0]![0].pollId;
    await act(async () => {
      firstRead.resolve(discussionPage([namedComment("stale", "Stale page")]));
    });
    expect(within(group).queryByText("Stale page")).toBeNull();

    const field = within(group).getByRole("textbox", { name: "Add a comment" });
    await user.type(field, "Late append");
    await user.click(within(group).getByRole("button", { name: "Post" }));
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: activityPollId,
    });
    await act(async () => {
      append.resolve({ message: namedComment("late", "Late append") });
    });
    expect(within(group).queryByTestId("share-comment-late")).toBeNull();
  });

  it("settles concurrent discussion reads for different shares independently", async () => {
    const readA = controllable<DiscussionPage>();
    const readB = controllable<DiscussionPage>();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("link-a", { shareId: "share-a" }),
        readableLink("link-b", { shareId: "share-b" }),
      ],
    });
    bridgeMock.listRelayShareDiscussion
      .mockReturnValueOnce(readA.promise)
      .mockReturnValueOnce(readB.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const groupA = await openOwnerComments(user, "share-a");
    const groupB = await openOwnerComments(user, "share-b");

    await act(async () => {
      readB.resolve(discussionPage([namedComment("message-b", "From B")]));
    });
    expect(await within(groupB).findByText("From B")).toBeTruthy();
    await act(async () => {
      readA.resolve(discussionPage([namedComment("message-a", "From A")]));
    });
    expect(await within(groupA).findByText("From A")).toBeTruthy();
    expect(within(groupB).getByText("From B")).toBeTruthy();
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

  it("applies current principal activity states to an older page captured before the delta", async () => {
    const olderPage = controllable<DiscussionPage>();
    const firstActivity = controllable<DiscussionActivity>();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion.mockImplementation(({ cursor }: { cursor?: string }) =>
      cursor === undefined
        ? Promise.resolve(
            discussionPage([], {
              activityRevision: 10,
              nextCursor: "older",
            }),
          )
        : olderPage.promise,
    );
    bridgeMock.pollRelayShareDiscussionActivity.mockReturnValueOnce(firstActivity.promise);

    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");
    await user.click(within(group).getByRole("button", { name: "Show more comments" }));
    expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      shareId: "share-1",
      direction: "newest-first",
      cursor: "older",
    });

    await act(async () => {
      firstActivity.resolve(
        discussionActivity(11, {
          principals: [
            { principalId: "principal-blocked", blocked: true },
            { principalId: "principal-unblocked", blocked: false },
          ],
        }),
      );
    });
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      olderPage.resolve(
        discussionPage([
          linkComment("stale-blocked", "Stale blocked state", {
            linkPrincipalId: "principal-blocked",
            blocked: false,
          }),
          linkComment("stale-unblocked", "Stale unblocked state", {
            linkPrincipalId: "principal-unblocked",
            blocked: true,
          }),
        ]),
      );
    });

    expect(
      within(await screen.findByTestId("share-comment-stale-blocked")).getByRole("button", {
        name: "Unblock",
      }),
    ).toBeTruthy();
    expect(
      within(screen.getByTestId("share-comment-stale-unblocked")).getByRole("button", {
        name: "Block",
      }),
    ).toBeTruthy();
  });

  it("keeps the last activity page visible while retrying only an expanded share", async () => {
    const retry = controllable<DiscussionActivity>();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
    });
    bridgeMock.listRelayShareDiscussion.mockResolvedValue(
      discussionPage([namedComment("kept", "Kept through retry")], {
        activityRevision: 9,
      }),
    );
    bridgeMock.pollRelayShareDiscussionActivity
      .mockRejectedValueOnce(new Error("transient activity failure"))
      .mockReturnValueOnce(retry.promise);

    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await openOwnerComments(user, "share-1");
    expect(await within(group).findByText("Kept through retry")).toBeTruthy();
    await vi.waitFor(() => {
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(2);
    });
    const retryPayload = bridgeMock.pollRelayShareDiscussionActivity.mock.calls[1]![0];
    expect(retryPayload).toMatchObject({
      workspaceId: "ws-1",
      shareId: "share-1",
      since: 9,
      hold: 30_000,
      limit: 100,
    });
    expect(within(group).getByText("Kept through retry")).toBeTruthy();

    await toggleComments(user, group);
    expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledWith({
      pollId: retryPayload.pollId,
    });
    expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(2);
  });

  it("keeps a mutation refresh current while another share is read", async () => {
    const refreshA = controllable<DiscussionPage>();
    const readB = controllable<DiscussionPage>();
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("link-a", { shareId: "share-a" }),
        readableLink("link-b", { shareId: "share-b" }),
      ],
    });
    bridgeMock.listRelayShareDiscussion
      .mockResolvedValueOnce(discussionPage([namedComment("message-a-old", "A before refresh")]))
      .mockReturnValueOnce(refreshA.promise)
      .mockReturnValueOnce(readB.promise);
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const groupA = await openOwnerComments(user, "share-a");
    expect(await within(groupA).findByText("A before refresh")).toBeTruthy();
    await user.click(within(groupA).getByRole("button", { name: "Pause link comments" }));
    await vi.waitFor(() => {
      expect(bridgeMock.listRelayShareDiscussion).toHaveBeenCalledTimes(2);
    });

    const groupB = await openOwnerComments(user, "share-b");
    await act(async () => {
      readB.resolve(discussionPage([namedComment("message-b", "B current")]));
    });
    expect(await within(groupB).findByText("B current")).toBeTruthy();
    await act(async () => {
      refreshA.resolve(
        discussionPage([namedComment("message-a-new", "A after refresh")], {
          linkCommentsPaused: true,
        }),
      );
    });
    expect(await within(groupA).findByText("A after refresh")).toBeTruthy();
    expect(
      within(groupA).getByText(
        "Link comments are paused. People with links can still read everything.",
      ),
    ).toBeTruthy();
  });

  it("ignores moderation after a target change", async () => {
    const pause = controllable<{ linkCommentsPaused: true }>();
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [readableLink("link-a", { shareId: "share-a" })],
      })
      .mockResolvedValueOnce({
        links: [
          readableLink("link-b", {
            shareId: "share-b",
            selector: { paths: [], versionId: "version-b" },
          }),
        ],
      });
    bridgeMock.pauseRelayShareDiscussion.mockReturnValueOnce(pause.promise);
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const groupA = await openOwnerComments(user, "share-a");
    await user.click(within(groupA).getByRole("button", { name: "Pause link comments" }));
    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-b" }}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByTestId("share-link-group-share-b")).toBeTruthy();
    await act(async () => {
      pause.resolve({ linkCommentsPaused: true });
    });
    expect(
      screen.queryByText("Link comments are paused. People with links can still read everything."),
    ).toBeNull();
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

  it("keeps owner controls and existing link controls keyboard operable", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("keyboard-link", { shareId: "share-keyboard" })],
    });
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs/plan.md"] }}
        onClose={() => {}}
      />,
    );
    const group = await screen.findByTestId("share-link-group-share-keyboard");
    const options = within(group).getByRole("button", { name: "Link options" });
    options.focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Comments", hidden: true }),
    );
    await user.keyboard("{Enter}");
    expect(await within(group).findByRole("textbox", { name: "Add a comment" })).toBeTruthy();
    expect(document.activeElement).toBe(options);
    // At rest a link shows its level, Copy link when there is a link to copy, the menu and the disclosure.
    for (const name of [
      "Access for this link: Can view",
      "Link options",
      "Link details",
      "Pause link comments",
      "Post",
    ]) {
      expect(within(group).getByRole("button", { name })).toBeTruthy();
    }
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Hide comments", hidden: true }),
    );
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "End link", hidden: true }),
    );
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Reset link", hidden: true }),
    );
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu", { hidden: true })).toBeNull();
    expect(document.activeElement).toBe(options);
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });
});

describe("people and links on one surface", () => {
  const PLAN: RelayShareTarget = { kind: "paths", paths: ["docs/plan.md"] };
  const EMAIL_LIMIT = { limit: 50, windowHours: 24, sent: 50 };

  it("offers Resend invitation to a person invited by email, and to no one who joined through a link", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("parent-link", {
          shareId: "share-1",
          generation: 7,
          dependents: [dependent("dependent-1", "friend@example.test", "friend-user", "comment")],
        }),
      ],
      supportedLinkAccess: ["view", "comment"],
      independentGrants: [],
    });
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([
        invitedRow("ana", "ana@dohc.test"),
        invitedRow("new", "new@example.test", { recipientUserId: null }),
      ]),
    );
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    const itemsOf = async (row: HTMLElement) => {
      const trigger = within(row).getByRole("button", {
        name: /(: Can (view|comment|edit)$|^Options for )/,
      });
      await user.click(trigger);
      const names = screen
        .getAllByRole("menuitem", { hidden: true })
        .map((item) => item.textContent);
      await user.click(trigger);
      return names;
    };

    const ana = await screen.findByTestId("share-invited-ana");
    expect(ana.textContent).toContain("Invited by email");
    expect(await itemsOf(ana)).toEqual(["Copy invitation", "Resend invitation", "Remove access"]);
    const pending = screen.getByTestId("share-invited-new");
    expect(pending.textContent).toContain("Pending invite");
    expect(await itemsOf(pending)).toEqual([
      "Copy invitation",
      "Resend invitation",
      "Remove access",
    ]);

    await openOwnerComments(user, "share-1");
    const joined = await screen.findByTestId("share-dependent-dependent-1");
    expect(joined.textContent).toContain("Joined through a link");
    const offered = await itemsOf(joined);
    expect(offered).toEqual(["Make independent"]);
    expect(bridgeMock.resendRelayShareInvitation).not.toHaveBeenCalled();
  });

  it("resends an invitation once, cannot be picked again while it is sent, and says each answer on the person's line", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test")]),
    );
    const sending = controllable<unknown>();
    bridgeMock.resendRelayShareInvitation.mockReturnValueOnce(sending.promise);
    const report = vi.fn<ReportShellFailure>();
    const user = userEvent.setup();
    render(
      <ShellErrorReporter.Provider value={report}>
        <RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />
      </ShellErrorReporter.Provider>,
    );
    const ana = await screen.findByTestId("share-invited-ana");
    const line = () => screen.getByTestId("share-invited-ana").textContent;

    await choosePersonOption(user, ana, "Resend invitation");
    expect(bridgeMock.resendRelayShareInvitation).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      shareId: "share-ana",
      grantId: "ana",
    });
    expect(line()).toContain("ana@dohc.testSending email…");

    await user.click(screen.getByTestId("share-person-access-ana"));
    const item = await screen.findByTestId("share-resend-invitation-ana");
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.textContent).toBe("Resend invitationdohc is sending the email.");
    await user.click(item);
    await user.keyboard("{Escape}");
    expect(bridgeMock.resendRelayShareInvitation).toHaveBeenCalledOnce();

    await act(async () => sending.resolve({ invitationEmail: "sent" }));
    expect(line()).toContain("ana@dohc.testEmail invitation sent.");
    expect(within(ana).getByRole("status").textContent).toBe("Email invitation sent.");

    const limited = { invitationEmail: "limit" as const, invitationEmailLimit: EMAIL_LIMIT };
    for (const [answer, words] of [
      [{ invitationEmail: "unavailable" }, "This server does not send email."],
      [limited, "No email sent: 50 of 50 invitation emails used in the last 24 hours."],
      [{ invitationEmail: "recent" }, "Sent recently. Wait a minute before trying again."],
    ] as const) {
      bridgeMock.resendRelayShareInvitation.mockResolvedValueOnce(answer);
      await choosePersonOption(user, ana, "Resend invitation");
      await waitFor(() => expect(line()).toContain(`ana@dohc.test${words}`));
    }
    expect(bridgeMock.resendRelayShareInvitation).toHaveBeenCalledTimes(4);
    expect(report).not.toHaveBeenCalled();

    bridgeMock.getShareCopyDetails.mockResolvedValue({
      status: "active",
      shareCode: "dohc-share:share-ana:http://r.test",
    });
    await copyInvitation(user, "ana");
    await waitFor(() => expect(line()).toContain("ana@dohc.testInvitation copied"));
    await waitFor(() => expect(line()).toContain("ana@dohc.testInvited by email"), {
      timeout: 5000,
    });
  });

  it("keeps a resend that failed on the person's line while Share shows them, and files no notice", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test")]),
    );
    const report = vi.fn<ReportShellFailure>();
    const clear = vi.fn<(identity: string) => void>();
    const user = userEvent.setup();
    render(
      <ShellErrorReporter.Provider value={report}>
        <ShellNoticeClear.Provider value={clear}>
          <RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />
        </ShellNoticeClear.Provider>
      </ShellErrorReporter.Provider>,
    );
    const ana = await screen.findByTestId("share-invited-ana");

    bridgeMock.resendRelayShareInvitation.mockResolvedValueOnce({ invitationEmail: "failed" });
    await choosePersonOption(user, ana, "Resend invitation");
    await waitFor(() =>
      expect(ana.textContent).toContain("ana@dohc.testdohc could not send the email."),
    );
    expect(ana.querySelector(".text-danger")?.textContent).toBe("dohc could not send the email.");

    bridgeMock.resendRelayShareInvitation.mockRejectedValueOnce(new Error("relay down"));
    await choosePersonOption(user, ana, "Resend invitation");
    await waitFor(() => expect(bridgeMock.resendRelayShareInvitation).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(ana.textContent).toContain("ana@dohc.testdohc could not send the email."),
    );
    expect(report).not.toHaveBeenCalled();

    bridgeMock.resendRelayShareInvitation.mockResolvedValueOnce({ invitationEmail: "sent" });
    await choosePersonOption(user, ana, "Resend invitation");
    await waitFor(() => expect(ana.textContent).toContain("ana@dohc.testEmail invitation sent."));
    expect(clear).toHaveBeenCalledExactlyOnceWith("share-invitation-email:ana");
    expect(report).not.toHaveBeenCalled();
  });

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

  it("reports an invitation the clipboard refused, the way a copy button does", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test")]),
    );
    bridgeMock.getShareCopyDetails.mockResolvedValue({
      status: "active",
      shareCode: "dohc-share:share-ana:http://r.test",
    });
    writeText.mockRejectedValueOnce(new Error("Document is not focused."));
    const report = vi.fn<ReportShellFailure>();
    const user = userEvent.setup();
    render(
      <ShellErrorReporter.Provider value={report}>
        <RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />
      </ShellErrorReporter.Provider>,
    );

    await copyInvitation(user, "ana");
    await waitFor(() =>
      expect(report).toHaveBeenCalledExactlyOnceWith({
        message: "dohc could not copy the invitation. Document is not focused.",
        cause: expect.anything(),
        retry: expect.any(Function),
      }),
    );
    expect(screen.getByTestId("share-invited-ana").textContent).toContain("Could not copy");
    expect(JSON.stringify(report.mock.calls[0]![0])).not.toContain("dohc-share:share-ana");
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

  it("keeps an invited person's row and its Try again when the people cannot be read again", async () => {
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(
        sharingAccess([invitedRow("ana", "ana@dohc.test"), invitedRow("ben", "ben@dohc.test")]),
      )
      .mockRejectedValue(new Error("offline"));
    bridgeMock.revokeRelayShareGrant.mockRejectedValueOnce(new Error("relay down"));
    bridgeMock.retuneRelayShareGrant.mockResolvedValue({
      grantId: "ben",
      access: "edit",
      generation: 2,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const ana = await screen.findByTestId("share-invited-ana");
    await choosePersonOption(user, ana, "Remove access");
    expect(await within(ana).findByTestId("share-remove-error-ana")).toBeTruthy();
    await user.click(screen.getByTestId("share-person-access-ben"));
    await user.click(await screen.findByTestId("share-person-access-ben-edit"));

    expect(await screen.findByTestId("share-people-failed")).toBeTruthy();
    const kept = screen.getByTestId("share-invited-ana");
    expect(within(kept).getByTestId("share-remove-error-ana").textContent).toBe(
      "dohc could not end ana@dohc.test's access to docs/plan.md. relay down",
    );
    expect(within(kept).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getByTestId("share-person-access-ben").textContent).toBe("Can edit");
  });

  it("hands a level change refused after Share closed to the shell, with a Try again that a later success clears", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test")]),
    );
    const refusal = controllable<never>();
    bridgeMock.retuneRelayShareGrant.mockReturnValueOnce(refusal.promise);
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

    await user.click(await screen.findByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));
    await waitFor(() => expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledOnce());
    view.unmount();
    await act(async () => refusal.reject(new Error("relay down")));
    expect(report).toHaveBeenCalledExactlyOnceWith({
      message: "dohc could not change ana@dohc.test's access.",
      cause: expect.any(Error),
      identity: "share-access:ana",
      retry: expect.any(Function),
    });
    expect(clear).not.toHaveBeenCalled();

    bridgeMock.retuneRelayShareGrant.mockRejectedValueOnce(new Error("still down"));
    await act(async () => report.mock.calls[0]![0].retry!());
    expect(bridgeMock.retuneRelayShareGrant).toHaveBeenLastCalledWith({
      workspaceId: "ws-1",
      shareId: "share-ana",
      grantId: "ana",
      access: "edit",
    });
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[1]![0]).toMatchObject({ identity: "share-access:ana" });

    bridgeMock.retuneRelayShareGrant.mockResolvedValueOnce({
      grantId: "ana",
      access: "edit",
      generation: 2,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    await act(async () => report.mock.calls[1]![0].retry!());
    expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledTimes(3);
    expect(clear).toHaveBeenCalledExactlyOnceWith("share-access:ana");
    expect(report).toHaveBeenCalledTimes(2);
  });

  it("says a refused level change under the person while Share is open, and tells the shell nothing", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test")]),
    );
    bridgeMock.retuneRelayShareGrant.mockRejectedValueOnce(new Error("relay down"));
    const report = vi.fn<ReportShellFailure>();
    const clear = vi.fn<(identity: string) => void>();
    const user = userEvent.setup();
    render(
      <ShellErrorReporter.Provider value={report}>
        <ShellNoticeClear.Provider value={clear}>
          <RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />
        </ShellNoticeClear.Provider>
      </ShellErrorReporter.Provider>,
    );

    await user.click(await screen.findByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));
    expect((await screen.findByTestId("share-person-error-ana")).textContent).toBe("relay down");
    expect(report).not.toHaveBeenCalled();

    bridgeMock.retuneRelayShareGrant.mockResolvedValueOnce({
      grantId: "ana",
      access: "edit",
      generation: 2,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    await user.click(await screen.findByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));
    await waitFor(() => expect(clear).toHaveBeenCalledExactlyOnceWith("share-access:ana"));
  });

  it("drops a removal that finishes after Share moved to another selection", async () => {
    const NOTES: RelayShareTarget = { kind: "paths", paths: ["docs/notes.md"] };
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([
        invitedRow("ana", "ana@dohc.test"),
        invitedRow("ben", "ben@dohc.test", {
          selector: { paths: ["docs/notes.md"], versionId: null },
        }),
      ]),
    );
    const slow = controllable<{ undo: typeof UNDO }>();
    bridgeMock.revokeRelayShareGrant.mockReturnValueOnce(slow.promise);
    const user = userEvent.setup();
    const view = render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await choosePersonOption(user, await screen.findByTestId("share-invited-ana"), "Remove access");
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledOnce();
    view.rerender(<RelayShareDialog workspaceId="ws-1" target={NOTES} onClose={() => {}} />);
    await choosePersonOption(user, await screen.findByTestId("share-invited-ben"), "Remove access");
    await waitFor(() => expect(screen.queryByTestId("share-invited-ben")).toBeNull());
    const reads = bridgeMock.listSharingAccess.mock.calls.length;

    await act(async () => slow.resolve({ undo: UNDO }));
    await act(async () => {});
    expect(screen.queryByTestId("share-invited-ben")).toBeNull();
    expect(bridgeMock.listSharingAccess).toHaveBeenCalledTimes(reads);
  });

  it("lists an invitation nobody has used on a share that also has a link, and removes it", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-linked" })],
      independentGrants: [
        independentGrant("joined", { shareId: "share-linked", recipientEmail: "joined@dohc.test" }),
        independentGrant("pending", {
          shareId: "share-linked",
          recipientUserId: null,
          recipientEmail: "new@dohc.test",
        }),
      ],
    });
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([
        invitedRow("joined", "joined@dohc.test", { shareId: "share-linked" }),
        invitedRow("pending", "new@dohc.test", {
          shareId: "share-linked",
          recipientUserId: null,
        }),
      ]),
    );
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const people = await screen.findByTestId("share-people");
    await within(people).findByTestId("share-independent-joined");
    const pending = await within(people).findByTestId("share-invited-pending");
    expect(pending.textContent).toContain("new@dohc.testPending invite");
    expect(within(people).queryByTestId("share-invited-joined")).toBeNull();
    expect(within(people).queryByTestId("share-independent-pending")).toBeNull();

    await choosePersonOption(user, pending, "Remove access");
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      shareId: "share-linked",
      grantId: "pending",
    });
  });

  it("stops offering Copy share code once a lookup shows this server makes no browser invitation", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test", { access: "edit" })]),
    );
    bridgeMock.getShareCopyDetails.mockResolvedValue({
      status: "active",
      shareCode: "dohc-share:share-ana:http://r.test",
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.click(await screen.findByTestId("share-person-access-ana"));
    expect(screen.getByTestId("share-copy-code-ana")).toBeTruthy();
    await user.click(screen.getByTestId("share-copy-invitation-ana"));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledExactlyOnceWith("dohc-share:share-ana:http://r.test"),
    );

    await user.click(await screen.findByTestId("share-person-access-ana"));
    expect(screen.getByTestId("share-copy-invitation-ana")).toBeTruthy();
    expect(screen.queryByTestId("share-copy-code-ana")).toBeNull();
  });

  it("files no notice for a cut-off level change that fails after a newer change to that person worked", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test")]),
    );
    const older = controllable<never>();
    bridgeMock.retuneRelayShareGrant.mockReturnValueOnce(older.promise).mockResolvedValueOnce({
      grantId: "ana",
      access: "edit",
      generation: 2,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    const report = vi.fn<ReportShellFailure>();
    const user = userEvent.setup();
    const dialog = () => (
      <ShellErrorReporter.Provider value={report}>
        <RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />
      </ShellErrorReporter.Provider>
    );
    const first = render(dialog());
    await user.click(await screen.findByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));
    await waitFor(() => expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledOnce());
    first.unmount();

    render(dialog());
    await user.click(await screen.findByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));
    await waitFor(() =>
      expect(screen.getByTestId("share-person-access-ana").textContent).toBe("Can edit"),
    );

    await act(async () => older.reject(new Error("relay down")));
    expect(report).not.toHaveBeenCalled();
  });

  it("hands a removal refused after Share closed to the shell, with Try again", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test")]),
    );
    const refusal = controllable<never>();
    bridgeMock.revokeRelayShareGrant.mockReturnValueOnce(refusal.promise);
    const shareRemovals = { removed: vi.fn(), failed: vi.fn(), agentDisconnected: vi.fn() };
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={PLAN}
        onClose={() => {}}
        shareRemovals={shareRemovals}
      />,
    );

    await choosePersonOption(user, await screen.findByTestId("share-invited-ana"), "Remove access");
    view.unmount();
    await act(async () => refusal.reject(new Error("relay down")));
    expect(shareRemovals.failed).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      message: "dohc could not end ana@dohc.test's access to docs/plan.md.",
      cause: expect.any(Error),
      retry: expect.any(Function),
    });

    await act(async () => shareRemovals.failed.mock.calls[0]![0].retry());
    await waitFor(() => expect(shareRemovals.removed).toHaveBeenCalledTimes(1));
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledTimes(2);
  });

  it("removes a person invited a moment ago, before any list has them", async () => {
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
    await user.type(screen.getByTestId("share-email"), "friend@dohc.test{Enter}");
    const invited = await screen.findByTestId("share-invited-grant-1");

    await choosePersonOption(user, invited, "Remove access");
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      shareId: "share-1",
      grantId: "grant-1",
    });
    await waitFor(() => expect(screen.queryByTestId("share-invited-grant-1")).toBeNull());
    expect(screen.queryByTestId("share-people")).toBeNull();
  });

  it("changes the access of a person who no longer depends on a link, from their row", async () => {
    const link = readableLink("link-1", { shareId: "share-1" });
    const person = independentGrant("named-1", { recipientEmail: "friend@example.test" });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [link], independentGrants: [person] })
      .mockResolvedValue({ links: [link], independentGrants: [{ ...person, access: "edit" }] });
    const change = controllable<unknown>();
    bridgeMock.retuneRelayShareGrant.mockReturnValue(change.promise);
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const row = await screen.findByTestId("share-independent-named-1");
    expect(row.textContent).toBe("Ffriend@example.testCan comment");
    const access = within(row).getByTestId<HTMLButtonElement>("share-person-access-named-1");
    await user.click(access);
    expect(
      screen.getAllByRole("menuitemradio", { hidden: true }).map((level) => level.textContent),
    ).toEqual([
      "Can viewCan read, not change.",
      "Can commentCan read and comment.",
      "Can editCan edit and view History.",
    ]);
    expect(
      screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent),
    ).toEqual(["Remove access"]);
    await user.click(screen.getByTestId("share-person-access-named-1-edit"));

    expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      shareId: "share-1",
      grantId: "named-1",
      access: "edit",
    });
    expect(access.disabled).toBe(true);
    expect(access.textContent).toBe("Can comment");
    const reads = bridgeMock.listRelayShareLinks.mock.calls.length;
    await act(async () => {
      change.resolve({
        grantId: "named-1",
        access: "edit",
        generation: 3,
        status: "active",
        revokedAtMs: null,
        parentGrantId: null,
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("share-person-access-named-1").textContent).toBe("Can edit"),
    );
    await waitFor(() =>
      expect(bridgeMock.listRelayShareLinks.mock.calls.length).toBeGreaterThan(reads),
    );
    expect(screen.getByTestId<HTMLButtonElement>("share-person-access-named-1").disabled).toBe(
      false,
    );
  });

  it("keeps the level of a person on a link's share and says why when the change fails", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
      independentGrants: [independentGrant("named-1", { recipientEmail: "friend@example.test" })],
    });
    bridgeMock.retuneRelayShareGrant.mockRejectedValue(
      new Error("dohc could not reach the server."),
    );
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.click(await screen.findByTestId("share-person-access-named-1"));
    await user.click(await screen.findByTestId("share-person-access-named-1-view"));
    expect((await screen.findByTestId("share-person-error-named-1")).textContent).toContain(
      "dohc could not reach the server.",
    );
    const access = screen.getByTestId<HTMLButtonElement>("share-person-access-named-1");
    expect(access.textContent).toBe("Can comment");
    expect(access.disabled).toBe(false);
  });

  it("copies a listed person's invitation from their row", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([
        invitedRow("ana", "ana@dohc.test"),
        invitedRow("ben", "ben@dohc.test", { access: "edit" }),
      ]),
    );
    bridgeMock.getShareCopyDetails.mockImplementation(async ({ grantId }: { grantId: string }) =>
      grantId === "ben"
        ? {
            status: "active",
            shareCode: "dohc-share:share-ben:http://r.test",
            browserInvitationUrl: "https://share.test/invite#ben",
          }
        : { status: "active", shareCode: "dohc-share:share-ana:http://r.test" },
    );
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const ana = await screen.findByTestId("share-invited-ana");
    expect(within(ana).getAllByRole("button")).toHaveLength(1);
    await copyInvitation(user, "ana");
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith("dohc-share:share-ana:http://r.test"),
    );
    expect(bridgeMock.getShareCopyDetails).toHaveBeenLastCalledWith({
      shareId: "share-ana",
      grantId: "ana",
    });
    // The menu has closed, so the row says the copy was made, then says how they came again.
    await waitFor(() => expect(ana.textContent).toContain("Invitation copied"));
    expect(ana.textContent).not.toContain("Invited by email");
    expect(screen.queryByRole("menu", { hidden: true })).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("share-person-access-ana"));

    await copyInvitation(user, "ben");
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith("https://share.test/invite#ben"),
    );
  });

  it("says an invited person has not signed in yet while their invitation is pending", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([
        invitedRow("ana", "ana@dohc.test"),
        invitedRow("new", "new@dohc.test", { recipientUserId: null }),
      ]),
    );
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const people = await screen.findByTestId("share-people");
    expect((await within(people).findByTestId("share-invited-new")).textContent).toContain(
      "new@dohc.testPending invite",
    );
    expect(within(people).getByTestId("share-invited-ana").textContent).toContain(
      "ana@dohc.testInvited by email",
    );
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

  it("keeps the level it set while the list it reads is older than the change", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test")]),
    );
    bridgeMock.retuneRelayShareGrant.mockResolvedValue({
      grantId: "ana",
      access: "edit",
      generation: 2,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.click(await screen.findByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));

    await waitFor(() => expect(bridgeMock.listSharingAccess).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect((screen.getByTestId("share-person-access-ana") as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(screen.getByTestId("share-person-access-ana").textContent).toBe("Can edit");
  });

  it("shows the level a later reading of the list reports, over the one it set", async () => {
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(sharingAccess([invitedRow("ana", "ana@dohc.test")]))
      .mockResolvedValue(
        sharingAccess([invitedRow("ana", "ana@dohc.test", { access: "comment", generation: 3 })]),
      );
    bridgeMock.retuneRelayShareGrant.mockResolvedValue({
      grantId: "ana",
      access: "edit",
      generation: 2,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.click(await screen.findByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));

    await waitFor(() =>
      expect(screen.getByTestId("share-person-access-ana").textContent).toBe("Can comment"),
    );
  });

  it("keeps a newer level the list shows when an older answer to a change arrives", async () => {
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(
        sharingAccess([invitedRow("ana", "ana@dohc.test", { access: "comment", generation: 3 })]),
      )
      .mockRejectedValue(new Error("offline"));
    bridgeMock.retuneRelayShareGrant.mockResolvedValue({
      grantId: "ana",
      access: "edit",
      generation: 2,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.click(await screen.findByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));

    await waitFor(() => expect(bridgeMock.listSharingAccess).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect((screen.getByTestId("share-person-access-ana") as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(screen.getByTestId("share-person-access-ana").textContent).toBe("Can comment");
  });

  it("keeps the level and says why when the change fails", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test", { access: "edit" })]),
    );
    bridgeMock.retuneRelayShareGrant.mockRejectedValue(
      new Error("dohc could not reach the server."),
    );
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.click(await screen.findByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-view"));

    expect((await screen.findByTestId("share-person-error-ana")).textContent).toContain(
      "dohc could not reach the server.",
    );
    const access = screen.getByTestId("share-person-access-ana") as HTMLButtonElement;
    expect(access.textContent).toBe("Can edit");
    expect(access.disabled).toBe(false);
  });

  it("warns before Edit stops an automation, and changes on the second choice", async () => {
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(sharingAccess([invitedRow("ana", "ana@dohc.test")]))
      .mockResolvedValueOnce(
        sharingAccess([invitedRow("ana", "ana@dohc.test", { access: "edit", generation: 2 })]),
      )
      .mockResolvedValue(sharingAccess([invitedRow("ana", "ana@dohc.test", { generation: 3 })]));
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
    const changed = { grantId: "ana", status: "active", revokedAtMs: null, parentGrantId: null };
    bridgeMock.retuneRelayShareGrant
      .mockResolvedValueOnce({ ...changed, access: "edit", generation: 2 })
      .mockResolvedValue({ ...changed, access: "view", generation: 3 });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.click(await screen.findByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));
    expect((await screen.findByTestId("share-automation-warning")).textContent).toContain(
      "ana@dohc.test",
    );
    expect(bridgeMock.retuneRelayShareGrant).not.toHaveBeenCalled();
    expect(screen.getByTestId("share-person-access-ana").textContent).toBe("Can view");

    await user.click(screen.getByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));
    await waitFor(() =>
      expect(screen.getByTestId("share-person-access-ana").textContent).toBe("Can edit"),
    );
    expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("share-automation-warning")).toBeNull();

    await user.click(screen.getByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-view"));
    await waitFor(() => expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect((screen.getByTestId("share-person-access-ana") as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    await user.click(screen.getByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));
    expect(await screen.findByTestId("share-automation-warning")).toBeTruthy();
    expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledTimes(2);
  });

  it("copies only the invitation asked for last, when an earlier one answers late", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test"), invitedRow("ben", "ben@dohc.test")]),
    );
    const slow = controllable<unknown>();
    bridgeMock.getShareCopyDetails.mockImplementation(({ grantId }: { grantId: string }) =>
      grantId === "ana"
        ? slow.promise
        : Promise.resolve({ status: "active", shareCode: "dohc-share:share-ben:http://r.test" }),
    );
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await copyInvitation(user, "ana");
    await copyInvitation(user, "ben");
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith("dohc-share:share-ben:http://r.test"),
    );
    await act(async () => {
      slow.resolve({ status: "active", shareCode: "dohc-share:share-ana:http://r.test" });
    });

    expect(writeText).toHaveBeenCalledExactlyOnceWith("dohc-share:share-ben:http://r.test");
  });

  it("reads the people again for a share that ended, even after another copy was asked for", async () => {
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(
        sharingAccess([invitedRow("ana", "ana@dohc.test"), invitedRow("ben", "ben@dohc.test")]),
      )
      .mockResolvedValue(sharingAccess([invitedRow("ben", "ben@dohc.test")]));
    const slow = controllable<unknown>();
    bridgeMock.getShareCopyDetails.mockImplementation(({ grantId }: { grantId: string }) =>
      grantId === "ana"
        ? slow.promise
        : Promise.resolve({ status: "active", shareCode: "dohc-share:share-ben:http://r.test" }),
    );
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await copyInvitation(user, "ana");
    await copyInvitation(user, "ben");
    await act(async () => {
      slow.resolve({ status: "ended" });
    });

    await waitFor(() => expect(screen.queryByTestId("share-invited-ana")).toBeNull());
    expect(writeText).toHaveBeenCalledExactlyOnceWith("dohc-share:share-ben:http://r.test");
  });

  it("copies nothing for a share that ended, and reads the people again", async () => {
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(sharingAccess([invitedRow("ana", "ana@dohc.test")]))
      .mockResolvedValue(sharingAccess([]));
    bridgeMock.getShareCopyDetails.mockResolvedValue({ status: "ended" });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await copyInvitation(user, "ana");
    await waitFor(() => expect(screen.queryByTestId("share-invited-ana")).toBeNull());
    expect(writeText).not.toHaveBeenCalled();
  });

  it("lists the people invited to exactly this selection, each with one menu", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-linked" })],
      independentGrants: [
        independentGrant("on-link-share", {
          shareId: "share-linked",
          recipientEmail: "linked@dohc.test",
        }),
      ],
    });
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(
        sharingAccess(
          [
            invitedRow("ana", "ana@dohc.test", { access: "edit" }),
            invitedRow("other-file", "other@dohc.test", {
              selector: { paths: ["docs/other.md"], versionId: null },
            }),
            invitedRow("ended", "ended@dohc.test", { status: "revoked" }),
          ],
          "page-2",
        ),
      )
      .mockResolvedValueOnce(
        sharingAccess([
          invitedRow("ben", "ben@dohc.test"),
          invitedRow("a-link", "", { via: "link", recipientEmail: null }),
          // A share with links lists its people beside its links' people.
          invitedRow("on-link-share", "linked@dohc.test", { shareId: "share-linked" }),
        ]),
      );
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const people = await screen.findByTestId("share-people");
    await within(people).findByTestId("share-invited-ben");
    expect(
      within(people)
        .getAllByTestId(/^share-invited-(?!options)/u)
        .map((row) => row.getAttribute("data-testid")),
    ).toEqual(["share-invited-ana", "share-invited-ben"]);
    expect(within(people).getByTestId("share-invited-ana").textContent).toContain(
      "ana@dohc.testInvited by emailCan edit",
    );
    expect(within(people).getByTestId("share-invited-ben").textContent).toContain(
      "ben@dohc.testInvited by emailCan view",
    );
    expect(bridgeMock.requestAccessRefresh).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      reason: "sharing-open",
    });
    expect(bridgeMock.listSharingAccess).toHaveBeenNthCalledWith(1, {
      workspaceId: "ws-1",
      lane: "granted",
    });
    expect(bridgeMock.listSharingAccess).toHaveBeenNthCalledWith(2, {
      workspaceId: "ws-1",
      lane: "granted",
      cursor: "page-2",
    });
    expect(bridgeMock.listRelayShares).not.toHaveBeenCalled();

    expect(screen.getByRole("heading", { name: "People with access" })).toBeTruthy();
    // The level is each row's one control. Its menu holds the levels, then the row's other actions.
    expect(
      within(people)
        .getAllByRole("button")
        .map((button) => button.getAttribute("data-testid")),
    ).toEqual([
      "share-person-access-ana",
      "share-person-access-ben",
      "share-person-access-on-link-share",
    ]);
    expect(
      within(people)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
      "Access for ana@dohc.test: Can edit",
      "Access for ben@dohc.test: Can view",
      "Access for linked@dohc.test: Can comment",
    ]);
    expect(within(people).getByTestId("share-person-access-ana").textContent).toBe("Can edit");
    await user.click(within(people).getByTestId("share-person-access-ben"));
    expect(
      screen
        .getAllByRole("menuitemradio", { hidden: true })
        .map((level) => level.getAttribute("data-testid")),
    ).toEqual(["share-person-access-ben-view", "share-person-access-ben-edit"]);
    expect(
      screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent),
    ).toEqual(["Copy invitation", "Resend invitation", "Remove access"]);
    expect(screen.getAllByRole("separator", { hidden: true })).toHaveLength(1);
  });

  it("says in place that the invited people could not load, and reads again on Try again", async () => {
    bridgeMock.listSharingAccess
      .mockRejectedValueOnce(new Error("relay unavailable"))
      .mockResolvedValueOnce(sharingAccess([invitedRow("ana", "ana@dohc.test")]));
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const failed = await screen.findByTestId("share-people-failed");
    expect(failed.textContent).toContain("dohc could not load the people you invited by email.");
    await user.click(within(failed).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("share-invited-ana")).toBeTruthy();
    expect(screen.queryByTestId("share-people-failed")).toBeNull();
  });

  it("claims nothing about who was invited while the listing covers nothing", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue({
      ...sharingAccess([]),
      coverage: { kind: "unavailable", complete: false, observation: "interval" },
      unknownReason: "not-listed-yet",
      freshness: "unknown",
    });
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    expect(await screen.findByTestId("share-people-failed")).toBeTruthy();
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

  it("shows one share's links, and every other link once more links opens", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        // The relay's order does not choose the share that shows: the oldest working link does.
        readableLink("newer", { shareId: "share-newer", createdAtMs: CREATED_MS + 10 }),
        readableLink("oldest", { shareId: "share-oldest", createdAtMs: CREATED_MS }),
        readableLink("ended", {
          shareId: "share-ended",
          status: "revoked",
          revokedAtMs: CREATED_MS + 20,
        }),
      ],
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    expect(await screen.findByTestId("share-link-group-share-oldest")).toBeTruthy();
    const more = screen.getByTestId("share-links-more");
    expect(more.textContent).toBe("2 more links");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getAllByTestId(/^share-link-group-/u)).toHaveLength(1);
    expect(screen.queryByTestId("share-link-create")).toBeNull();

    await user.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(
      screen
        .getAllByTestId(/^share-link-group-/u)
        .map((group) => group.getAttribute("data-testid")),
    ).toEqual([
      "share-link-group-share-oldest",
      "share-link-group-share-newer",
      "share-link-group-share-ended",
    ]);
    expect(screen.queryByTestId("share-link-create")).toBeNull();

    await user.click(more);
    expect(screen.getAllByTestId(/^share-link-group-/u)).toHaveLength(1);

    // A separate link is made beside the other separate links, so asking for one opens them.
    await openSeparateLink(user);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(
      document
        .getElementById("share-links-more-list")
        ?.contains(screen.getByRole("region", { name: "Separate link" })),
    ).toBe(true);
  });

  it("offers a separate link under the one share when there are no more links, and takes Cancel", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("only", { shareId: "share-only" })],
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    expect(await screen.findByTestId("share-link-group-share-only")).toBeTruthy();
    expect(screen.queryByTestId("share-links-more")).toBeNull();
    expect(screen.queryByTestId("share-link-create")).toBeNull();

    await openSeparateLink(user);
    const separate = screen.getByRole("region", { name: "Separate link" });
    expect(
      separate.compareDocumentPosition(screen.getByTestId("share-link-group-share-only")),
    ).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    await user.click(within(separate).getByRole("button", { name: "Cancel separate link" }));
    expect(screen.queryByRole("region", { name: "Separate link" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Link options" }));
    expect(bridgeMock.createRelayShareLink).not.toHaveBeenCalled();
  });

  it("keeps a new separate link in view beside the links it joins", async () => {
    const first = readableLink("first", { shareId: "share-first", createdAtMs: CREATED_MS });
    const second = readableLink("second", { shareId: "share-second", createdAtMs: CREATED_MS + 5 });
    const made = readableLink("made", {
      shareId: "share-made",
      createdAtMs: CREATED_MS + 9,
      url: LINK_URL_B,
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [first, second] })
      .mockResolvedValue({ links: [first, second, made] });
    bridgeMock.createRelayShareLink.mockResolvedValue({
      shareId: "share-made",
      grantId: "made",
      url: LINK_URL_B,
    });
    bridgeMock.listRelayShareLinkAgents.mockResolvedValue({
      agents: [
        {
          connectionId: "connection-1",
          reportedName: null,
          connectedAtMs: CREATED_MS,
          lastActionAtMs: null,
        },
      ],
      nextCursor: null,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await openMoreLinks(user);
    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-create"));
    const group = await screen.findByTestId("share-link-group-share-made");
    expect((await findLinkUrl(user, group)).textContent).toBe(LINK_URL_B);
    const more = screen.getByTestId("share-links-more");
    expect(more.textContent).toBe("2 more links");
    expect(more.getAttribute("aria-expanded")).toBe("true");

    await chooseLinkOption(user, screen.getByTestId("share-link-row-second"), "End link");
    expect(await screen.findByTestId("share-link-confirmation")).toBeTruthy();
    await user.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("share-link-group-share-made")).toBeNull();
    expect(screen.queryByTestId("share-link-confirmation")).toBeNull();
    const shown = screen.getByTestId("share-link-row-first");
    expect(
      (within(shown).getByRole("button", { name: "Link options" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    await chooseLinkOption(user, shown, "End link");
    expect(await screen.findByTestId("share-link-confirmation")).toBeTruthy();
  });

  it("folds the shown share's ended links under more links, and counts them", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("working", { shareId: "share-1" }),
        readableLink("ended", {
          shareId: "share-1",
          status: "revoked",
          revokedAtMs: CREATED_MS + 20,
        }),
      ],
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const group = await screen.findByTestId("share-link-group-share-1");
    expect(
      within(group)
        .getAllByTestId(/^share-link-row-/u)
        .map((row) => row.getAttribute("data-testid")),
    ).toEqual(["share-link-row-working"]);
    expect(screen.queryByTestId("share-link-row-ended")).toBeNull();
    const more = screen.getByTestId("share-links-more");
    expect(more.textContent).toBe("1 more link");

    await user.click(more);
    expect(
      within(screen.getByTestId("share-link-rest-share-1")).getByTestId("share-link-row-ended")
        .textContent,
    ).toContain("Ended");
    // The share still has one card, with its comments and Add link.
    expect(screen.getAllByTestId(/^share-link-group-/u)).toHaveLength(1);
  });

  it("says beside the link being added that it could not be added", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("first", { shareId: "share-first", createdAtMs: CREATED_MS }),
        readableLink("second", { shareId: "share-second", createdAtMs: CREATED_MS + 5 }),
      ],
    });
    bridgeMock.addRelayShareLink.mockRejectedValue(new Error("The sync relay is unavailable."));
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await addLinkWith(
      user,
      await screen.findByTestId("share-link-group-share-first"),
      "Can comment",
    );
    const another = screen.getByRole("region", { name: "Another link" });
    expect((await within(another).findByTestId("share-link-error")).textContent).toBe(
      "The sync relay is unavailable.",
    );
    expect(screen.getByTestId("share-links-more").getAttribute("aria-expanded")).toBe("false");
    // The link is still there to try again, at the level chosen.
    expect(screen.getByTestId("share-link-add-access-share-first").textContent).toBe("Can comment");
    const submit = screen.getByTestId<HTMLButtonElement>("share-link-add-submit-share-first");
    expect(submit.textContent).toBe("Add link");
    expect(submit.disabled).toBe(false);

    await user.click(within(another).getByRole("button", { name: "Cancel another link" }));
    expect(screen.queryByRole("region", { name: "Another link" })).toBeNull();
    expect(screen.queryByTestId("share-link-error")).toBeNull();
    expect(document.activeElement).toBe(
      within(screen.getByTestId("share-link-group-share-first")).getByRole("button", {
        name: "Link options",
      }),
    );
  });

  it("says a link could not be added without opening a list the person never opened", async () => {
    const only = readableLink("only", { shareId: "share-only" });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [only] })
      .mockResolvedValueOnce({ links: [only] })
      .mockResolvedValue({ links: [{ ...only, status: "revoked", revokedAtMs: CREATED_MS + 20 }] });
    bridgeMock.addRelayShareLink.mockRejectedValue(new Error("The sync relay is unavailable."));
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await addLinkWith(
      user,
      await screen.findByTestId("share-link-group-share-only"),
      "Can comment",
    );
    expect((await screen.findByTestId("share-link-error")).textContent).toBe(
      "The sync relay is unavailable.",
    );
    expect(screen.queryByTestId("share-links-more")).toBeNull();

    await chooseLinkOption(user, screen.getByTestId("share-link-row-only"), "End link");
    expect((await screen.findByTestId("share-links-more")).getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(screen.queryByTestId("share-link-row-only")).toBeNull();
  });

  it("keeps the shown share in place when its oldest link ends", async () => {
    const olderA = readableLink("a-old", { shareId: "share-a", createdAtMs: CREATED_MS });
    const newerA = readableLink("a-new", { shareId: "share-a", createdAtMs: CREATED_MS + 9 });
    const b = readableLink("b", { shareId: "share-b", createdAtMs: CREATED_MS + 5 });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [olderA, newerA, b] })
      .mockResolvedValue({
        links: [{ ...olderA, status: "revoked", revokedAtMs: CREATED_MS + 20 }, newerA, b],
      });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await chooseLinkOption(user, await screen.findByTestId("share-link-row-a-old"), "End link");
    await waitFor(() => expect(screen.queryByTestId("share-link-row-a-old")).toBeNull());
    // Share B's link is now the oldest working one, and share A still shows.
    expect(
      within(screen.getByTestId("share-link-group-share-a")).getByTestId("share-link-row-a-new"),
    ).toBeTruthy();
    expect(screen.queryByTestId("share-link-group-share-b")).toBeNull();
    expect(screen.getByTestId("share-links-more").textContent).toBe("2 more links");
  });

  it("stops reading comments of a share that moves under the closed list", async () => {
    const a = readableLink("a", { shareId: "share-a", createdAtMs: CREATED_MS });
    const b = readableLink("b", { shareId: "share-b", createdAtMs: CREATED_MS + 5 });
    const stays = independentGrant("stays", { shareId: "share-a" });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [a, b],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [stays],
      })
      .mockResolvedValue({
        links: [{ ...a, status: "revoked", revokedAtMs: CREATED_MS + 20 }, b],
        supportedLinkAccess: ["view", "comment"],
        independentGrants: [stays],
      });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const group = await openOwnerComments(user, "share-a");
    await within(group).findByText("No comments yet.");
    await waitFor(() =>
      expect(bridgeMock.pollRelayShareDiscussionActivity).toHaveBeenCalledTimes(1),
    );
    await chooseLinkOption(user, screen.getByTestId("share-link-row-a"), "End link");

    expect(await screen.findByTestId("share-link-group-share-b")).toBeTruthy();
    expect(screen.queryByTestId("share-link-group-share-a")).toBeNull();
    await waitFor(() =>
      expect(bridgeMock.cancelRelayShareDiscussionActivity).toHaveBeenCalledTimes(1),
    );
    await openMoreLinks(user);
    expect(screen.queryByTestId("share-comments-share-a")).toBeNull();
    expect(await linkOptions(user, screen.getByTestId("share-link-group-share-a"))).toEqual([
      "Comments",
      "Add another link",
    ]);
  });

  it("keeps a question about a person open when their share's comments close", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("link-1", {
          shareId: "share-1",
          dependents: [dependent("joined", "joined@dohc.test", "user-joined")],
        }),
      ],
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const group = await openOwnerComments(user, "share-1");
    await choosePersonOption(
      user,
      await screen.findByTestId("share-dependent-joined"),
      "Make independent",
    );
    expect(screen.getByTestId("owner-comments-confirmation")).toBeTruthy();
    await toggleComments(user, group);
    expect(
      within(screen.getByTestId("share-people-share-1")).getByTestId("owner-comments-confirmation"),
    ).toBeTruthy();
  });

  it("stops a People read under way when sharing can no longer work", async () => {
    const refresh = controllable<{ status: "requested" }>();
    bridgeMock.requestAccessRefresh.mockReturnValue(refresh.promise);
    const view = render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    await waitFor(() => expect(bridgeMock.requestAccessRefresh).toHaveBeenCalledTimes(1));

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={PLAN}
        onClose={() => {}}
        accessContext={accessContextFor({
          connected: true,
          workspaceSynced: false,
          workspaceSyncConnected: false,
        })}
      />,
    );
    await act(async () => refresh.resolve({ status: "requested" }));
    expect(bridgeMock.listSharingAccess).not.toHaveBeenCalled();
  });

  it("reads the invited people from the start when the listing changes between pages", async () => {
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(sharingAccess([invitedRow("gone", "gone@dohc.test")], "page-2"))
      .mockResolvedValueOnce({
        ...sharingAccess([]),
        coverage: { kind: "unavailable", complete: false, observation: "interval" },
        unknownReason: "changed",
        freshness: "unknown",
      })
      .mockResolvedValueOnce(sharingAccess([invitedRow("ana", "ana@dohc.test")]));
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    expect(await screen.findByTestId("share-invited-ana")).toBeTruthy();
    expect(screen.queryByTestId("share-invited-gone")).toBeNull();
    expect(screen.queryByTestId("share-people-failed")).toBeNull();
    expect(bridgeMock.listSharingAccess).toHaveBeenNthCalledWith(3, {
      workspaceId: "ws-1",
      lane: "granted",
    });
  });

  it("opens more links for a first separate link, so the link just made shows", async () => {
    const only = readableLink("only", { shareId: "share-only", createdAtMs: CREATED_MS });
    const made = readableLink("made", {
      shareId: "share-made",
      createdAtMs: CREATED_MS + 9,
      url: LINK_URL_B,
    });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [only] })
      .mockResolvedValue({ links: [only, made] });
    bridgeMock.createRelayShareLink.mockResolvedValue({
      shareId: "share-made",
      grantId: "made",
      url: LINK_URL_B,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await screen.findByTestId("share-link-group-share-only");
    await openSeparateLink(user);
    await user.click(await screen.findByTestId("share-link-create"));
    expect(await screen.findByTestId("share-link-group-share-made")).toBeTruthy();
    expect(screen.getByTestId("share-links-more").textContent).toBe("1 more link");
    expect(screen.getByTestId("share-links-more").getAttribute("aria-expanded")).toBe("true");
  });

  it("shows one link of a share that has several, and the rest under more links", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("second", {
          shareId: "share-1",
          createdAtMs: CREATED_MS + 5,
          url: LINK_URL_B,
        }),
        readableLink("first", { shareId: "share-1", createdAtMs: CREATED_MS, url: LINK_URL_A }),
        readableLink("other", { shareId: "share-2", createdAtMs: CREATED_MS + 9, url: LINK_URL }),
      ],
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await screen.findByTestId("share-link-group-share-1");
    const shownRows = () =>
      screen.getAllByTestId(/^share-link-row-/u).map((row) => row.getAttribute("data-testid"));
    expect(shownRows()).toEqual(["share-link-row-first"]);
    expect(screen.getAllByRole("button", { name: "Copy link" })).toHaveLength(1);
    const more = screen.getByTestId("share-links-more");
    expect(more.textContent).toBe("2 more links");
    expect(more.getAttribute("aria-expanded")).toBe("false");

    await user.click(more);
    expect(shownRows()).toEqual([
      "share-link-row-first",
      "share-link-row-second",
      "share-link-row-other",
    ]);
    const rest = screen.getByTestId("share-link-rest-share-1");
    expect(within(rest).getByTestId("share-link-row-second")).toBeTruthy();
    expect(await linkOptions(user, within(rest).getByTestId("share-link-row-second"))).toEqual([
      "Comments",
      "Add another link",
      "New separate link",
      "Copy link ID",
      "Reset link",
      "End link",
    ]);
    await user.click(
      within(screen.getByTestId("share-link-row-second")).getByRole("button", {
        name: "Copy link",
      }),
    );
    expect(writeText).toHaveBeenCalledExactlyOnceWith(LINK_URL_B);
  });

  it("keeps the link that shows when an older link of its share works again", async () => {
    const older = readableLink("older", { shareId: "share-1", createdAtMs: CREATED_MS });
    const newer = readableLink("newer", { shareId: "share-1", createdAtMs: CREATED_MS + 9 });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [{ ...older, status: "revoked", revokedAtMs: CREATED_MS + 20 }, newer],
      })
      .mockResolvedValue({ links: [older, newer] });
    bridgeMock.addRelayShareLink.mockRejectedValue(new Error("The sync relay is unavailable."));
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const group = await screen.findByTestId("share-link-group-share-1");
    expect(within(group).getByTestId("share-link-row-newer")).toBeTruthy();
    await addLinkWith(user, group, "Can view");
    await screen.findByTestId("share-link-error");
    await waitFor(() => expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2));

    await openMoreLinks(user);
    const olderRow = await screen.findByTestId("share-link-row-older");
    expect(olderRow.getAttribute("data-status")).toBe("active");
    expect(screen.getByTestId("share-link-rest-share-1").contains(olderRow)).toBe(true);
    expect(
      within(group)
        .getAllByTestId(/^share-link-row-/u)
        .map((row) => row.getAttribute("data-testid")),
    ).toEqual(["share-link-row-newer"]);
    expect(screen.getByTestId("share-links-more").textContent).toBe("1 more link");
  });

  it("hands the removal of a person on a link's share to the shell when Share closed first", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
      independentGrants: [independentGrant("named-1", { recipientEmail: "friend@example.test" })],
    });
    const refusal = controllable<never>();
    bridgeMock.revokeRelayShareGrant.mockReturnValueOnce(refusal.promise);
    const shareRemovals = { removed: vi.fn(), failed: vi.fn(), agentDisconnected: vi.fn() };
    const user = userEvent.setup();
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={PLAN}
        onClose={() => {}}
        shareRemovals={shareRemovals}
      />,
    );

    await choosePersonOption(
      user,
      await screen.findByTestId("share-independent-named-1"),
      "Remove access",
    );
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledOnce();
    view.unmount();
    await act(async () => refusal.reject(new Error("relay down")));
    expect(shareRemovals.failed).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      message: "dohc could not end friend@example.test's access to docs/plan.md.",
      cause: expect.any(Error),
      retry: expect.any(Function),
    });

    await act(async () => shareRemovals.failed.mock.calls[0]![0].retry());
    await waitFor(() => expect(shareRemovals.removed).toHaveBeenCalledTimes(1));
    expect(bridgeMock.revokeRelayShareGrant).toHaveBeenCalledTimes(2);
  });

  it("keeps the access the relay answered for a person on a link's share while the lists are older", async () => {
    const link = readableLink("link-1", { shareId: "share-1" });
    const person = independentGrant("named-1", { recipientEmail: "friend@example.test" });
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [link],
      independentGrants: [person],
    });
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([onLinkShareRow("named-1", "friend@example.test")]),
    );
    bridgeMock.retuneRelayShareGrant.mockResolvedValue({
      grantId: "named-1",
      access: "edit",
      generation: 3,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.click(await screen.findByTestId("share-person-access-named-1"));
    const linkReads = bridgeMock.listRelayShareLinks.mock.calls.length;
    const peopleReads = bridgeMock.listSharingAccess.mock.calls.length;
    await user.click(await screen.findByTestId("share-person-access-named-1-edit"));

    await waitFor(() => {
      expect(bridgeMock.listRelayShareLinks.mock.calls.length).toBeGreaterThan(linkReads);
      expect(bridgeMock.listSharingAccess.mock.calls.length).toBeGreaterThan(peopleReads);
      expect(screen.getByTestId<HTMLButtonElement>("share-person-access-named-1").disabled).toBe(
        false,
      );
    });
    expect(screen.getByTestId("share-person-access-named-1").textContent).toBe("Can edit");
    expect(screen.getAllByTestId(/^share-independent-/u)).toHaveLength(1);
    expect(screen.queryByTestId("share-invited-named-1")).toBeNull();
  });

  it("follows the lists for a person on a link's share once they hold the change", async () => {
    const link = readableLink("link-1", { shareId: "share-1" });
    const person = independentGrant("named-1", { recipientEmail: "friend@example.test" });
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [link], independentGrants: [person] })
      .mockResolvedValue({ links: [link], independentGrants: [{ ...person, access: "view" }] });
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(sharingAccess([onLinkShareRow("named-1", "friend@example.test")]))
      .mockResolvedValue(
        sharingAccess([
          onLinkShareRow("named-1", "friend@example.test", { access: "view", generation: 4 }),
        ]),
      );
    bridgeMock.retuneRelayShareGrant.mockResolvedValue({
      grantId: "named-1",
      access: "edit",
      generation: 3,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.click(await screen.findByTestId("share-person-access-named-1"));
    await user.click(await screen.findByTestId("share-person-access-named-1-edit"));
    await waitFor(() =>
      expect(screen.getByTestId("share-person-access-named-1").textContent).toBe("Can view"),
    );
  });

  it("keeps the people on a link's share, one at the access just changed, when the links cannot be read again", async () => {
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({
        links: [readableLink("link-1", { shareId: "share-1" })],
        independentGrants: [
          independentGrant("named-1", { recipientEmail: "friend@example.test" }),
          independentGrant("named-2", { recipientEmail: "other@example.test" }),
        ],
      })
      .mockRejectedValue(new Error("The sync relay is unavailable."));
    bridgeMock.retuneRelayShareGrant.mockResolvedValue({
      grantId: "named-1",
      access: "edit",
      generation: 3,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.click(await screen.findByTestId("share-person-access-named-1"));
    await user.click(await screen.findByTestId("share-person-access-named-1-edit"));

    expect(await screen.findByText("The sync relay is unavailable.")).toBeTruthy();
    expect(screen.getByTestId("share-independent-named-1")).toBeTruthy();
    expect(screen.getByTestId("share-person-access-named-1").textContent).toBe("Can edit");
    expect(screen.getByTestId("share-person-access-named-2").textContent).toBe("Can comment");
  });

  it.each([
    {
      name: "is still old",
      linksFail: false,
      listed: { access: "edit", generation: 3 },
      shows: "Can edit",
    },
    {
      name: "is still old, and the Sharing listing holds a later change",
      linksFail: false,
      listed: { access: "view", generation: 4 },
      shows: "Can view",
    },
    {
      name: "cannot be read",
      linksFail: true,
      listed: { access: "view", generation: 4 },
      shows: "Can view",
    },
  ])(
    "shows the newest role of a person on a link's share once the Sharing listing has it, while the link listing $name",
    async ({ linksFail, listed, shows }) => {
      const old = {
        links: [readableLink("link-1", { shareId: "share-1" })],
        independentGrants: [independentGrant("named-1", { recipientEmail: "friend@example.test" })],
      };
      const linksAgain = controllable<unknown>();
      bridgeMock.listRelayShareLinks.mockResolvedValueOnce(old).mockReturnValue(linksAgain.promise);
      const listingAgain = controllable<unknown>();
      bridgeMock.listSharingAccess
        .mockResolvedValueOnce(sharingAccess([onLinkShareRow("named-1", "friend@example.test")]))
        .mockReturnValue(listingAgain.promise);
      bridgeMock.retuneRelayShareGrant.mockResolvedValue({
        grantId: "named-1",
        access: "edit",
        generation: 3,
        status: "active",
        revokedAtMs: null,
        parentGrantId: null,
      });
      const user = userEvent.setup();
      render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

      await user.click(await screen.findByTestId("share-person-access-named-1"));
      await user.click(await screen.findByTestId("share-person-access-named-1-edit"));
      await waitFor(() => {
        expect(bridgeMock.listRelayShareLinks).toHaveBeenCalledTimes(2);
        expect(bridgeMock.listSharingAccess).toHaveBeenCalledTimes(2);
      });
      expect(screen.getByTestId("share-person-access-named-1").textContent).toBe("Can edit");

      await act(async () => {
        if (linksFail) linksAgain.reject(new Error("The sync relay is unavailable."));
        else linksAgain.resolve(old);
      });
      if (linksFail) expect(await screen.findByText("The sync relay is unavailable.")).toBeTruthy();
      await act(async () =>
        listingAgain.resolve(
          sharingAccess([
            onLinkShareRow("named-1", "friend@example.test", listed),
            invitedRow("ana", "ana@dohc.test"),
          ]),
        ),
      );
      expect(await screen.findByTestId("share-invited-ana")).toBeTruthy();
      await act(async () => {});
      expect(screen.getByTestId("share-person-access-named-1").textContent).toBe(shows);
    },
  );

  it("asks which automations Edit stops for a person whose email is not known, and names them", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("link-1", { shareId: "share-1" })],
      independentGrants: [
        independentGrant("named-1", { recipientEmail: null, recipientUserId: "user-sam" }),
      ],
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
    bridgeMock.retuneRelayShareGrant.mockResolvedValue({
      grantId: "named-1",
      access: "edit",
      generation: 3,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.click(await screen.findByTestId("share-person-access-named-1"));
    await user.click(await screen.findByTestId("share-person-access-named-1-edit"));
    expect((await screen.findByTestId("share-automation-warning")).textContent).toBe(
      'This share stops the automation "Spend" in Trip because user-sam cannot edit Budget.',
    );
    expect(bridgeMock.automationShareImpact).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      recipientEmail: null,
      paths: ["docs/plan.md"],
      access: "edit",
    });
    expect(bridgeMock.retuneRelayShareGrant).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("share-person-access-named-1"));
    await user.click(await screen.findByTestId("share-person-access-named-1-edit"));
    await waitFor(() => expect(bridgeMock.retuneRelayShareGrant).toHaveBeenCalledOnce());
    expect(bridgeMock.automationShareImpact).toHaveBeenCalledOnce();
  });

  it("offers Copy share code to a person whose invitation can be a browser link, and copies the code", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([
        invitedRow("ana", "ana@dohc.test"),
        invitedRow("ben", "ben@dohc.test", { access: "edit" }),
      ]),
    );
    bridgeMock.getShareCopyDetails.mockResolvedValue({
      status: "active",
      shareCode: "dohc-share:share-ben:http://r.test",
      browserInvitationUrl: "https://share.test/invite#ben",
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    const actions = async (grantId: string) => {
      const access = await screen.findByTestId(`share-person-access-${grantId}`);
      await user.click(access);
      const names = screen
        .getAllByRole("menuitem", { hidden: true })
        .map((item) => item.textContent);
      await user.click(access);
      return names;
    };
    expect(await actions("ana")).toEqual(["Copy invitation", "Resend invitation", "Remove access"]);
    expect(await actions("ben")).toEqual([
      "Copy invitation",
      "Resend invitation",
      "Copy share code",
      "Remove access",
    ]);

    await user.click(screen.getByTestId("share-person-access-ben"));
    await user.click(await screen.findByTestId("share-copy-code-ben"));
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith("dohc-share:share-ben:http://r.test"),
    );
    expect(bridgeMock.getShareCopyDetails).toHaveBeenLastCalledWith({
      shareId: "share-ben",
      grantId: "ben",
    });
    const ben = screen.getByTestId("share-invited-ben");
    await waitFor(() => expect(ben.textContent).toContain("Share code copied"));

    await copyInvitation(user, "ben");
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith("https://share.test/invite#ben"),
    );
    await waitFor(() => expect(ben.textContent).toContain("Invitation copied"));
  });

  it("offers no Copy share code for a version, whose invitation is always the code", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([
        invitedRow("ben", "ben@dohc.test", {
          access: "edit",
          selector: { paths: [], versionId: "version-1" },
        }),
      ]),
    );
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-1" }}
        onClose={() => {}}
      />,
    );

    await user.click(await screen.findByTestId("share-person-access-ben"));
    expect(
      screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent),
    ).toEqual(["Copy invitation", "Resend invitation", "Remove access"]);
  });

  it("lets only the copy asked for last reach the clipboard, from a person's menu or the invite line", async () => {
    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("ana", "ana@dohc.test", { access: "edit" })]),
    );
    const slow = controllable<unknown>();
    const anaDetails = {
      status: "active",
      shareCode: "dohc-share:share-ana:http://r.test",
      browserInvitationUrl: "https://share.test/invite#ana",
    };
    bridgeMock.getShareCopyDetails.mockReturnValueOnce(slow.promise).mockResolvedValue(anaDetails);
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.type(screen.getByTestId("share-email"), "friend@dohc.test{Enter}");
    const fromInviteLine = await screen.findByTestId("share-invitation-copy");
    await copyInvitation(user, "ana");
    await user.click(fromInviteLine);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(SHARE_CODE);
    await act(async () => slow.resolve(anaDetails));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(SHARE_CODE);

    const slowCode = controllable<unknown>();
    bridgeMock.getShareCopyDetails.mockReturnValueOnce(slowCode.promise);
    await user.click(screen.getByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-copy-code-ana"));
    await user.click(fromInviteLine);
    await act(async () => slowCode.resolve(anaDetails));
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith(SHARE_CODE);

    await user.click(fromInviteLine);
    await copyInvitation(user, "ana");
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith("https://share.test/invite#ana"),
    );
  });

  it("takes a person invited here off the list once a list that held them leaves them out", async () => {
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(sharingAccess([]))
      .mockResolvedValueOnce(
        sharingAccess([invitedRow("grant-1", "friend@dohc.test", { shareId: "share-1" })]),
      )
      .mockResolvedValue(sharingAccess([]));
    bridgeMock.createRelayShare
      .mockResolvedValueOnce({
        shareId: "share-1",
        grantId: "grant-1",
        shareCode: SHARE_CODE,
        recipientEmail: "friend@dohc.test",
      })
      .mockResolvedValueOnce({
        shareId: "share-2",
        grantId: "grant-2",
        shareCode: "dohc-share:share-2:http://relay.test",
        recipientEmail: "ana@dohc.test",
      });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    await waitFor(() => expect(bridgeMock.listSharingAccess).toHaveBeenCalledTimes(1));

    await user.type(screen.getByTestId("share-email"), "friend@dohc.test{Enter}");
    expect(await screen.findByTestId("share-invited-grant-1")).toBeTruthy();
    await waitFor(() => expect(bridgeMock.listSharingAccess).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("share-invited-grant-1")).toBeTruthy();

    await user.type(screen.getByTestId("share-email"), "ana@dohc.test{Enter}");
    expect(await screen.findByTestId("share-invited-grant-2")).toBeTruthy();
    await waitFor(() => expect(bridgeMock.listSharingAccess).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByTestId("share-invited-grant-1")).toBeNull());
    expect(screen.getByTestId("share-invited-grant-2")).toBeTruthy();
  });

  it("stops offering the invitation of the person invited last once a list that held them leaves them out", async () => {
    bridgeMock.listSharingAccess
      .mockResolvedValueOnce(sharingAccess([]))
      .mockResolvedValueOnce(
        sharingAccess([
          invitedRow("ana", "ana@dohc.test"),
          invitedRow("grant-1", "friend@dohc.test", { shareId: "share-1" }),
        ]),
      )
      .mockResolvedValue(
        sharingAccess([invitedRow("ana", "ana@dohc.test", { access: "edit", generation: 2 })]),
      );
    bridgeMock.retuneRelayShareGrant.mockResolvedValue({
      grantId: "ana",
      access: "edit",
      generation: 2,
      status: "active",
      revokedAtMs: null,
      parentGrantId: null,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    await waitFor(() => expect(bridgeMock.listSharingAccess).toHaveBeenCalledTimes(1));

    await user.type(screen.getByTestId("share-email"), "friend@dohc.test{Enter}");
    expect(await screen.findByText(INVITED)).toBeTruthy();
    expect(await screen.findByTestId("share-invited-ana")).toBeTruthy();
    await act(async () => {});
    expect(screen.getByTestId("share-invited-grant-1")).toBeTruthy();
    expect(screen.getByTestId("share-invitation-copy")).toBeTruthy();

    await user.click(screen.getByTestId("share-person-access-ana"));
    await user.click(await screen.findByTestId("share-person-access-ana-edit"));
    await waitFor(() => expect(screen.queryByTestId("share-invited-grant-1")).toBeNull());
    await waitFor(() => expect(screen.queryByTestId("share-invitation-copy")).toBeNull());
    expect(screen.queryByText(INVITED)).toBeNull();
    expect(screen.getByTestId("share-invited-ana")).toBeTruthy();
  });

  it.each([
    {
      name: "no Copy share code when the relay answered without a browser invitation",
      browserInvitationUrl: undefined,
      offers: ["Copy invitation", "Resend invitation", "Remove access"],
    },
    {
      name: "Copy share code when the relay answered with a browser invitation",
      browserInvitationUrl: "https://share.test/invite#grant-1",
      offers: ["Copy invitation", "Resend invitation", "Copy share code", "Remove access"],
    },
  ])(
    "offers $name, in the menu of a person invited here to edit",
    async ({ browserInvitationUrl, offers }) => {
      bridgeMock.createRelayShare.mockResolvedValue({
        shareId: "share-1",
        grantId: "grant-1",
        shareCode: SHARE_CODE,
        recipientEmail: "friend@dohc.test",
        ...(browserInvitationUrl ? { browserInvitationUrl } : {}),
      });
      bridgeMock.listSharingAccess
        .mockResolvedValueOnce(sharingAccess([]))
        .mockResolvedValue(
          sharingAccess([
            invitedRow("grant-1", "friend@dohc.test", { shareId: "share-1", access: "edit" }),
            invitedRow("ana", "ana@dohc.test"),
          ]),
        );
      const user = userEvent.setup();
      render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
      await waitFor(() => expect(bridgeMock.listSharingAccess).toHaveBeenCalledTimes(1));

      await chooseEmailAccess(user, "edit");
      await user.type(screen.getByTestId("share-email"), "friend@dohc.test{Enter}");
      expect(await screen.findByTestId("share-invited-ana")).toBeTruthy();
      await act(async () => {});
      expect(screen.queryByRole("button", { name: "Copy share code" })).toBeNull();

      await user.click(screen.getByTestId("share-person-access-grant-1"));
      expect(
        screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent),
      ).toEqual(offers);
    },
  );

  it("stops offering an invitation on the invite line once its copy learns the share ended", async () => {
    bridgeMock.getShareCopyDetails.mockResolvedValue({ status: "ended" });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await user.type(screen.getByTestId("share-email"), "friend@dohc.test{Enter}");
    expect(await screen.findByText(INVITED)).toBeTruthy();
    await copyInvitation(user, "grant-1");

    await waitFor(() => expect(screen.queryByTestId("share-invitation-copy")).toBeNull());
    expect(screen.queryByText(INVITED)).toBeNull();
    await waitFor(() => expect(screen.queryByTestId("share-invited-grant-1")).toBeNull());
    expect(writeText).not.toHaveBeenCalled();
  });

  it("does not offer the invitation on the invite line again when a removal is undone", async () => {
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
    await user.type(screen.getByTestId("share-email"), "friend@dohc.test{Enter}");
    expect(await screen.findByText(INVITED)).toBeTruthy();
    await choosePersonOption(
      user,
      await screen.findByTestId("share-invited-grant-1"),
      "Remove access",
    );
    await waitFor(() => expect(screen.queryByTestId("share-invited-grant-1")).toBeNull());
    expect(screen.queryByText(INVITED)).toBeNull();

    bridgeMock.listSharingAccess.mockResolvedValue(
      sharingAccess([invitedRow("grant-1", "friend@dohc.test", { shareId: "share-1" })]),
    );
    await act(async () => shareRemovals.removed.mock.calls[0]![0].restored());
    expect(await screen.findByTestId("share-invited-grant-1")).toBeTruthy();
    expect(screen.queryByText(INVITED)).toBeNull();
    expect(screen.queryByTestId("share-invitation-copy")).toBeNull();
  });

  it("keeps a link just made as one row, its URL under Link details, and copied, when the links cannot be read again", async () => {
    const secret = "A".repeat(43);
    const shareLink = `https://share.dohc.test/s/#${secret}`;
    const agentAddress = `https://share.dohc.test/mcp/s/${secret}`;
    bridgeMock.listRelayShareLinks
      .mockResolvedValueOnce({ links: [] })
      .mockRejectedValue(new Error("The sync relay is unavailable."));
    bridgeMock.createRelayShareLink.mockResolvedValue({
      shareId: "share-link-1",
      grantId: "grant-link-1",
      url: shareLink,
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);

    await chooseNewLinkAccess(user, "Can comment");
    await user.click(await screen.findByTestId("share-link-create"));
    const made = await screen.findByTestId("share-link-new");
    expect(await screen.findByText("The sync relay is unavailable.")).toBeTruthy();
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(shareLink));
    expect(screen.queryByTestId("share-link-url")).toBeNull();
    expect(document.body.textContent).not.toContain(shareLink);
    expect(
      within(made)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Copy link", "", "Link details"]);
    const details = within(made).getByRole("button", { name: "Link details" });
    expect(details.getAttribute("aria-expanded")).toBe("false");
    expect(await linkOptions(user, made)).toEqual([
      "Copy for an agent",
      "Copy message for Grok Bot",
      "Copy commands for Claude Code",
      "Copy commands for Codex",
      "Copy link ID",
    ]);

    await user.click(within(made).getByRole("button", { name: "Copy link" }));
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith(shareLink);
    await chooseLinkOption(user, made, "Copy for an agent");
    expect(writeText).toHaveBeenLastCalledWith(agentAddress);

    await user.click(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(within(made).getByTestId("share-link-url").textContent).toBe(shareLink);
  });

  it("copies the choice that failed when Try again follows a later copy for an agent", async () => {
    const secret = "A".repeat(43);
    const agentAddress = `https://share.dohc.test/mcp/s/${secret}`;
    const forCodex = `codex mcp add dohc-share --url ${agentAddress}
codex mcp login dohc-share`;
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [readableLink("grant-link-1", { url: `https://share.dohc.test/s/#${secret}` })],
    });
    writeText.mockRejectedValueOnce(new Error("The clipboard is busy."));
    const report = vi.fn<ReportShellFailure>();
    const user = userEvent.setup();
    render(
      <ShellErrorReporter.Provider value={report}>
        <RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />
      </ShellErrorReporter.Provider>,
    );
    const row = await screen.findByTestId("share-link-row-grant-link-1");

    await chooseLinkOption(user, row, "Copy commands for Codex");
    await waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(writeText).toHaveBeenLastCalledWith(forCodex);
    await chooseLinkOption(user, row, "Copy for an agent");
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(agentAddress));

    await act(async () => report.mock.calls[0]![0].retry?.());
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(3));
    expect(writeText).toHaveBeenLastCalledWith(forCodex);
  });

  it("returns focus to the Link options that opened a draft when it is cancelled", async () => {
    bridgeMock.listRelayShareLinks.mockResolvedValue({
      links: [
        readableLink("first", { shareId: "share-1", createdAtMs: CREATED_MS }),
        readableLink("second", { shareId: "share-1", createdAtMs: CREATED_MS + 5 }),
      ],
    });
    const user = userEvent.setup();
    render(<RelayShareDialog workspaceId="ws-1" target={PLAN} onClose={() => {}} />);
    await screen.findByTestId("share-link-row-first");
    await openMoreLinks(user);
    const optionsOf = (grantId: string) =>
      within(screen.getByTestId(`share-link-row-${grantId}`)).getByRole("button", {
        name: "Link options",
      });

    await chooseLinkOption(user, screen.getByTestId("share-link-row-second"), "New separate link");
    await user.click(screen.getByRole("button", { name: "Cancel separate link" }));
    expect(screen.queryByRole("region", { name: "Separate link" })).toBeNull();
    expect(document.activeElement).toBe(optionsOf("second"));

    await chooseLinkOption(user, screen.getByTestId("share-link-row-second"), "Add another link");
    await user.click(screen.getByRole("button", { name: "Cancel another link" }));
    expect(screen.queryByRole("region", { name: "Another link" })).toBeNull();
    expect(document.activeElement).toBe(optionsOf("second"));

    await chooseLinkOption(user, screen.getByTestId("share-link-row-second"), "Add another link");
    await user.click(screen.getByTestId("share-links-more"));
    expect(screen.queryByTestId("share-link-row-second")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cancel another link" }));
    expect(document.activeElement).toBe(optionsOf("first"));
  });
});

describe("advertised public Edit release", () => {
  it.each(["View", "Comment"] as const)(
    "names editing when an Edit link changes to %s",
    async (access) => {
      bridgeMock.listRelayShareLinks.mockResolvedValue({
        links: [readableLink("edit-link", { access: "edit" })],
        independentGrants: [],
        supportedLinkAccess: ["view", "comment", "edit"],
      });
      const user = userEvent.setup();
      render(
        <RelayShareDialog
          workspaceId="ws-1"
          target={{ kind: "paths", paths: ["docs/plan.md"] }}
          onClose={() => {}}
        />,
      );
      const row = await screen.findByTestId("share-link-row-edit-link");
      await chooseLinkAccess(user, row, access === "View" ? "Can view" : "Can comment");
      const confirmation = screen.getByTestId("share-link-confirmation");
      expect(confirmation.querySelector("p")?.textContent).toBe(
        access === "View"
          ? "Turn off editing for this link? The same link keeps working, for viewing only."
          : "Turn off editing for this link? The same link keeps working. Anyone with the link can view and comment.",
      );
      expect(
        within(confirmation).getByRole("button", {
          name: access === "View" ? "Turn off editing" : "Use Comment access",
        }),
      ).toBeTruthy();
    },
  );
  it.each([["docs/plan.md"], ["docs"], ["docs/one.md", "docs/two.md"]])(
    "offers Edit with its History disclosure for %j",
    async (...paths) => {
      bridgeMock.listRelayShareLinks.mockResolvedValue({
        links: [],
        independentGrants: [],
        supportedLinkAccess: ["view", "comment", "edit"],
      });
      const user = userEvent.setup();
      render(
        <RelayShareDialog
          workspaceId="ws-1"
          target={{ kind: "paths", paths }}
          onClose={() => {}}
        />,
      );
      expect(await newLinkLevels(user)).toContain("Can editCan edit and view History.");
      await chooseNewLinkAccess(user, "Can edit");
      await user.click(await screen.findByTestId("share-link-create"));
      expect(bridgeMock.createRelayShareLink).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        paths,
        access: "edit",
      });
    },
  );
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

  it("prompts to connect a server directly when neither connected nor synced", async () => {
    const context = accessContextFor({
      connected: false,
      workspaceSynced: false,
      workspaceSyncConnected: false,
    });
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={PLAN}
        onClose={onClose}
        accessContext={context}
        server={null}
      />,
    );
    const setup = screen.getByTestId("share-setup");
    expect(setup.dataset.reason).toBe("signed-out");
    expect([...setup.querySelectorAll("p")].map((line) => line.textContent)).toEqual([
      "Connect a server to share.",
    ]);
    await user.click(within(setup).getByRole("button", { name: "Connect server" }));
    expect(context.connect).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("hides the forms and says it is checking until the server connection is read", () => {
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={PLAN}
        onClose={() => {}}
        accessContext={accessContextFor("checking")}
      />,
    );
    expect(screen.queryByTestId("share-setup")).toBeNull();
    expect(screen.getByTestId("share-checking").textContent).toBe(
      "Checking your server connection…",
    );
    for (const control of formControls()) expect(control.closest(".hidden")).not.toBeNull();
    expect(modalFocusableElements(document.body)).not.toContain(formControls()[2]);

    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={PLAN}
        onClose={() => {}}
        accessContext={CAN_SHARE}
      />,
    );
    expect(screen.queryByTestId("share-setup")).toBeNull();
    expect(screen.queryByTestId("share-checking")).toBeNull();
    for (const control of formControls()) expect(control.closest(".hidden")).toBeNull();
    expect(modalFocusableElements(document.body)).toContain(formControls()[2]);
    expect(screen.getByTestId("share-email")).toHaveProperty("disabled", false);
    expect(screen.getByTestId("share-access")).toHaveProperty("disabled", false);
  });

  it("says which new notes the server has no file for yet, and how to send them", () => {
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={PLAN}
        onClose={() => {}}
        accessContext={CAN_SHARE}
      />,
    );
    const band = (
      notSentWhileOpen: readonly string[],
      target: RelayShareTarget = PLAN,
      accessContext = CAN_SHARE,
    ) => {
      view.rerender(
        <RelayShareDialog
          workspaceId="ws-1"
          target={target}
          onClose={() => {}}
          accessContext={accessContext}
          notSentWhileOpen={notSentWhileOpen}
        />,
      );
      const shown = screen.queryByTestId("share-not-sent");
      return shown ? [...shown.querySelectorAll("p")].map((line) => line.textContent) : null;
    };
    expect(band([])).toBeNull();
    expect(band(["docs/plan.md"])).toEqual([
      "This note has not been sent yet.",
      "It is sent when you next edit it or leave it.",
    ]);
    // Another note, or one whose name only begins the same, is not this one.
    expect(band(["docs/other.md", "docs/plan.md.bak"])).toBeNull();
    const docs: RelayShareTarget = { kind: "paths", paths: ["docs"] };
    expect(band(["docs/plan.md", "docs-old/a.md"], docs)).toEqual([
      "1 open note has not been sent yet.",
      "It is sent when you next edit it or leave it.",
    ]);
    expect(band(["docs/plan.md", "docs/a/b.md", "notes/c.md"], docs)).toEqual([
      "2 open notes have not been sent yet.",
      "They are sent when you next edit them or leave them.",
    ]);
    expect(band(["docs/plan.md"], { kind: "version", versionId: "version-7" })).toBeNull();
    // While sharing can't work, the dialog says why instead.
    expect(band(["docs/plan.md"], PLAN, accessContextFor("checking"))).toBeNull();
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

  it("reports partial and full rules coverage and warns about values written in rules files", async () => {
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["trip/app", "budget/schema.sql"] }}
        onClose={() => {}}
      />,
    );
    expect((await screen.findByTestId("share-app-notice")).textContent).toBe(
      "The app in trip/app uses the Budget Collection. Recipients get app files, not live records. Some rules files stay outside this share (budget/dataset.json, budget/operations.js). Shared rules files can include values written in them; rule changes apply only after an Owner or Admin approves them.",
    );
    cleanup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["trip", "budget"] }}
        onClose={() => {}}
      />,
    );
    expect((await screen.findByTestId("share-app-notice")).textContent).toBe(
      "The app in trip/app uses the Budget Collection. Recipients get app files, not live records. Its rules files are in this share. Shared rules files can include values written in them; rule changes apply only after an Owner or Admin approves them.",
    );
  });

  it("distinguishes folder, selected record, and metadata-only document Collection shares", async () => {
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["signup/app", "signup/responses/collection.yaml"] }}
        onClose={() => {}}
      />,
    );
    expect((await screen.findByTestId("share-app-notice")).textContent).toBe(
      "Records the app in signup/app saves to signup/responses stay outside this share.",
    );
    cleanup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["signup/app", "signup/responses/ana.md"] }}
        onClose={() => {}}
      />,
    );
    expect((await screen.findByTestId("share-app-notice")).textContent).toBe(
      "Recipients can read selected records the app in signup/app saves to signup/responses, with all fields.",
    );
    cleanup();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["signup"] }}
        onClose={() => {}}
      />,
    );
    expect((await screen.findByTestId("share-app-notice")).textContent).toBe(
      "Recipients can read the records the app in signup/app saves to signup/responses, with all fields.",
    );
  });

  it("keeps the notice stable on equivalent path spellings and skips version shares", async () => {
    const view = render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["trip/app"] }}
        onClose={() => {}}
      />,
    );
    await screen.findByTestId("share-app-notice");
    const calls = bridgeMock.listSites.mock.calls.length;
    view.rerender(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["./trip\\app"] }}
        onClose={() => {}}
      />,
    );
    expect(bridgeMock.listSites).toHaveBeenCalledTimes(calls);
    cleanup();
    bridgeMock.listSites.mockClear();
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "version", versionId: "version-7" }}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByTestId("share-link-create")).toBeTruthy();
    expect(bridgeMock.listSites).not.toHaveBeenCalled();
    expect(screen.queryByTestId("share-app-notice")).toBeNull();
  });

  it("does not claim rules are excluded when dataset.json cannot be parsed", async () => {
    bridgeMock.readWorkspaceText.mockResolvedValue({
      text: "[]",
      truncated: false,
      contentHash: null,
    });
    render(
      <RelayShareDialog
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["trip/app", "budget/schema.sql"] }}
        onClose={() => {}}
      />,
    );
    expect((await screen.findByTestId("share-app-notice")).textContent).toBe(
      "The app in trip/app uses a Collection. Recipients get app files, not live records. budget/dataset.json stays outside this share, and dohc could not check its other rules files. Any shared rules files can include values written in them; rule changes apply only after an Owner or Admin approves them.",
    );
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
});
