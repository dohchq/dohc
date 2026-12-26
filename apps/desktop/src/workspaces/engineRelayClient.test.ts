import { existsSync, mkdirSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  DaemonRefusalError,
  type JsonValue,
  Request,
  type Response,
} from "@dohc/workspace-engine-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EngineWorkspaceSessions,
  type EngineDaemonClient,
} from "@dohc/workspace-engine-client/daemon";
import {
  RelayClaimRefusedError,
  RelayIdentityMissingError,
  RelayUnauthorizedError,
  RelayUnreachableError,
  SharedChannelPushError,
  SharedFileArrivingError,
  ShareUnavailableError,
} from "@dohc/workspace-contracts/relay";
import {
  allowInsecureLoopbackRelayForTests,
  EngineRelayClient,
  type EngineRelayClientOptions,
  RelayBusyError,
  RelayConfiguredDaemonClientSource,
  RelayLimitReachedError,
  RelayTransportRouteGuard,
} from "./engineRelayClient";
import { INSECURE_LOOPBACK_RELAY_TEST_ENV } from "./cloudConfiguration";
import { refreshStandaloneShareThroughOwnerForTest } from "../testing/shareViewFilesMountHarness";

// Every test in this file pulls with the selector its share record pins. The
// damaged-record path has its own tests in sharedView.test.ts. This is a real
// selector — no paths and no version selects nothing at all, which the engine
// refuses.
const PINNED_SELECTOR = {
  paths: ["docs"],
  versionId: null,
  access: "view",
} as const;
import { createCaptureLiveStores } from "./workspaceEngineCaptureLiveStore";
import { createTestScratch } from "./testTemp";
import { readLocalStateFrom } from "./workspaceLocalState";

class MockDaemon implements EngineDaemonClient {
  readonly requests: Request[] = [];

  constructor(private readonly override?: (request: Request) => JsonValue | undefined) {}

  async sendRequest(request: Request): Promise<Response> {
    this.requests.push(request);
    const overridden = this.override?.(request);
    if (overridden !== undefined) {
      return { id: request.id, result: overridden };
    }
    const result = (() => {
      switch (request.method) {
        case "workspace.open": {
          // As the engine's open does, make `.dohc/local` and say so.
          const { rootDir } = request.params as { rootDir: string };
          if (existsSync(rootDir)) {
            mkdirSync(join(rootDir, ".dohc", "local"), { recursive: true, mode: 0o700 });
          }
          return { workspace: "ws-mock", localStateReady: true };
        }
        case "workspace.close":
          return { closed: true };
        case "sync.push":
          return {
            status: "complete",
            refused: 0,
            pushed: 3,
            ownerAdmissionPending: [],
            fetched: 0,
            applied: 0,
            skipped: 0,
            conflictsOpened: 0,
            hasMore: false,
            nextCursor: null,
            pendingCursor: null,
            changedPaths: [],
            sharingDeclined: [],
            refusals: [],
          };
        case "sync.fetchPull":
          return { pageToken: "page-token" };
        case "sync.applyPull":
          return {
            status: "complete",
            refused: 0,
            pushed: 0,
            ownerAdmissionPending: [],
            fetched: 4,
            applied: 2,
            skipped: 2,
            conflictsOpened: 1,
            hasMore: false,
            holdsWork: false,
            nextCursor: 9,
            pendingCursor: { kind: "relay", token: "cursor-9" },
            changedPaths: [
              {
                versionId: "main",
                path: "notes/plan.md",
                operation: "write",
                contentKind: "text",
              },
              {
                versionId: "main",
                path: ".env",
                operation: "write",
                contentKind: "secret",
              },
            ],
            sharingDeclined: [],
            refusals: [],
          };
        case "sync.commitCursor":
          return { committed: true, sharingDeclined: [] };
        case "sync.recoverOrigin":
          return {
            oldOriginId: "origin-old",
            newOriginId: "origin-new",
            sharedPrefixLength: 5,
            preservedOps: 2,
          };
        case "sync.resetClaimRefusal":
          return { reset: true };
        case "sync.collectionsWaiting":
          return { waiting: true };
        case "sync.claim":
          return { claimed: true };
        case "sync.adoptJoinIdentity":
          return { adopted: true };
        case "sync.probe":
          return { hasContent: true };
        case "share.channel.pull":
          return {
            fetched: 7,
            applied: 5,
            refused: 1,
            skipped: 2,
            hasMore: false,
            nextCursor: 11,
          };
        case "share.channel.push":
          return { pushed: 6 };
        case "share.view.pushChat":
          return { pushed: 3 };
        case "share.view.pull":
          return {
            fetched: 2,
            applied: 0,
            skipped: 2,
            refusals: [],
            refusalCount: 0,
            hasMore: false,
            nextCursor: 13,
            changedPaths: [],
            pendingCursor: { kind: "shareView", token: "share-cursor-13" },
          };
        case "share.proposal.submit":
          return {
            submitted: 2,
            proposalId: "proposal-1",
            skippedOutsideShare: 0,
            morePending: false,
          };
        case "versions.ensureMain":
          return {
            id: "main",
            workspaceId: "workspace-a",
            kind: "main",
            name: "Main",
            createdAtMs: 1,
          };
        case "versionedText.list":
          return { files: [], nextAfterPath: null };
        default:
          throw new Error(`Unexpected mock daemon method: ${request.method}`);
      }
    })();
    return { id: request.id, result };
  }

  close(): void {}
}

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

async function harness(
  daemon = new MockDaemon(),
  onRefusalsChanged?: () => void,
  onShareViewPullProgress?: EngineRelayClientOptions["onShareViewPullProgress"],
) {
  const rootPath = await createTestScratch("dohc-relay-client-unit-");
  const attachmentId = Symbol("test-workspace-attachment");
  roots.push(rootPath);
  const routes = new RelayTransportRouteGuard();
  const source = new RelayConfiguredDaemonClientSource({ currentClient: () => daemon }, routes);
  const sessions = new EngineWorkspaceSessions(source, {
    transportRebindAttempts: 1,
  });
  // Writers of `.dohc/local` ask the engine's open, as the desktop's do.
  readLocalStateFrom(sessions);
  const live = new EngineRelayClient({
    sessions,
    routes,
    requestDeadlineMs: 1_000,
    onRefusalsChanged,
    onShareViewPullProgress,
  });
  const relay = { baseUrl: "https://relay.test/", token: "secret-token" };
  const client = live.bind({
    workspaceId: "workspace-a",
    rootPath,
    attachmentId,
    relay,
  });
  return {
    rootPath,
    attachmentId,
    daemon,
    routes,
    sessions,
    live,
    relay,
    client,
  };
}

describe("EngineRelayClient", () => {
  it("materializes each workspace pull page before committing its cursor", async () => {
    let committedPages = 0;
    const materializedPaths: string[] = [];
    const daemon = new MockDaemon((request) => {
      if (request.method === "sync.applyPull") {
        const page = committedPages + 1;
        return {
          status: "complete",
          refused: 0,
          pushed: 0,
          ownerAdmissionPending: [],
          fetched: 1,
          applied: 1,
          skipped: 0,
          conflictsOpened: 0,
          hasMore: page === 1,
          holdsWork: false,
          nextCursor: page,
          pendingCursor: { kind: "relay", token: `cursor-${page}` },
          changedPaths: [
            {
              versionId: "main",
              path: `notes/page-${page}.md`,
              operation: "write",
              contentKind: "text",
            },
          ],
          sharingDeclined: [],
          refusals: [],
        };
      }
      if (request.method === "sync.commitCursor") {
        const cursor = (
          request.params as unknown as {
            pendingCursor: { token?: string };
          }
        ).pendingCursor;
        expect(cursor.token).toBe(`cursor-${committedPages + 1}`);
        expect(materializedPaths.at(-1)).toBe(`notes/page-${committedPages + 1}.md`);
        committedPages += 1;
        return { committed: true, sharingDeclined: [] };
      }
      return undefined;
    });
    const { sessions, client } = await harness(daemon);
    let failSecondPage = true;
    const materializePage = vi.fn(async (paths: readonly { path: string }[]): Promise<void> => {
      const path = paths[0]?.path;
      if (path === "notes/page-2.md" && failSecondPage) {
        failSecondPage = false;
        throw new Error("disk unavailable");
      }
      if (path) materializedPaths.push(path);
    });

    await expect(client.pull(async (apply) => apply(materializePage))).rejects.toThrow(
      "disk unavailable",
    );
    expect(committedPages).toBe(1);
    expect(materializedPaths).toEqual(["notes/page-1.md"]);

    const pulled = await client.pull(async (apply) => apply(materializePage));
    expect(committedPages).toBe(2);
    expect(pulled.fastForwardedPaths).toEqual([
      expect.objectContaining({ path: "notes/page-2.md" }),
    ]);
    expect(materializePage).toHaveBeenNthCalledWith(1, [
      expect.objectContaining({ path: "notes/page-1.md" }),
    ]);
    expect(materializePage).toHaveBeenNthCalledWith(2, [
      expect.objectContaining({ path: "notes/page-2.md" }),
    ]);
    expect(materializePage).toHaveBeenNthCalledWith(3, [
      expect.objectContaining({ path: "notes/page-2.md" }),
    ]);
    await sessions.closeAll();
  });

  it("asks the engine to withhold a Room's posts and to say where each named post stands", async () => {
    const daemon = new MockDaemon((request) =>
      request.method === "share.channel.push"
        ? {
            pushed: 1,
            setAside: 1,
            posts: [
              { messageId: "m1", state: "sent" },
              { messageId: "m2", state: "withheld" },
            ],
          }
        : undefined,
    );
    const { sessions, client } = await harness(daemon);
    await expect(
      client.pushSharedChannel({
        shareId: "room-share",
        channelWireId: "room-wire",
        mode: "unlessPostsWait",
        withhold: true,
        posts: ["m1", "m2"],
      }),
    ).resolves.toEqual({
      pushed: 1,
      posts: [
        { messageId: "m1", state: "sent" },
        { messageId: "m2", state: "withheld" },
      ],
    });
    const sent = daemon.requests.find((request) => request.method === "share.channel.push")!;
    expect(sent.params).toEqual({
      workspaceId: "workspace-a",
      shareId: "room-share",
      channelWireId: "room-wire",
      mode: "unlessPostsWait",
      withhold: true,
      posts: ["m1", "m2"],
    });
    await sessions.closeAll();
  });

  it("says where each named post stands when a Room push fails, and why it failed", async () => {
    const daemon = new MockDaemon((request) =>
      request.method === "share.channel.push"
        ? {
            pushed: 1,
            setAside: 0,
            posts: [
              { messageId: "m1", state: "sent" },
              { messageId: "m2", state: "unanswered" },
            ],
            failed: { code: "AUTH_FAILED", message: "workspace operation failed", retry: "no" },
          }
        : undefined,
    );
    const { sessions, client } = await harness(daemon);
    const failed = await client
      .pushSharedChannel({
        shareId: "room-share",
        channelWireId: "room-wire",
        mode: "send",
        posts: ["m1", "m2"],
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failed).toBeInstanceOf(SharedChannelPushError);
    expect((failed as SharedChannelPushError).cause).toBeInstanceOf(RelayUnauthorizedError);
    expect((failed as SharedChannelPushError).posts).toEqual([
      { messageId: "m1", state: "sent" },
      { messageId: "m2", state: "unanswered" },
    ]);
    await sessions.closeAll();
  });

  it.each([
    { failed: "down" },
    { failed: { code: "NOT_A_CODE", message: "x", retry: "no" } },
    { failed: { code: "AUTH_FAILED", message: 7, retry: "no" } },
    { failed: { code: "AUTH_FAILED", message: "x", retry: "later" } },
  ])("refuses a push answer that fails without saying why: $failed", async ({ failed }) => {
    const daemon = new MockDaemon((request) =>
      request.method === "share.channel.push"
        ? { pushed: 0, setAside: 0, posts: [], failed }
        : undefined,
    );
    const { sessions, client } = await harness(daemon);
    await expect(
      client.pushSharedChannel({
        shareId: "room-share",
        channelWireId: "room-wire",
        mode: "send",
        posts: [],
      }),
    ).rejects.toThrow("must say why the push failed");
    await sessions.closeAll();
  });

  it.each([
    { posts: "m2" },
    { posts: [{ messageId: "", state: "sent" }] },
    { posts: [{ messageId: 7, state: "sent" }] },
    { posts: [{ messageId: "m2", state: "lost" }] },
  ])(
    "refuses a push answer whose posts aren't message ids and states: $posts",
    async ({ posts }) => {
      const daemon = new MockDaemon((request) =>
        request.method === "share.channel.push" ? { pushed: 0, setAside: 1, posts } : undefined,
      );
      const { sessions, client } = await harness(daemon);
      await expect(
        client.pushSharedChannel({
          shareId: "room-share",
          channelWireId: "room-wire",
          posts: ["m2"],
        }),
      ).rejects.toThrow("must name each post and where it stands");
      await sessions.closeAll();
    },
  );

  // A membership's page selected under other reach signatures applied nothing,
  // so the loop stops there and says so rather than pulling past it.
  it("stops a membership's pull at a page selected under another reach", async () => {
    const reach = {
      signature: "r1",
      visibilitySignature: "v1",
      rootLevel: "comment" as const,
      groupDefault: "comment" as const,
      groups: [],
      folders: [{ path: "Plans", level: "edit" as const }],
    };
    let pulls = 0;
    const daemon = new MockDaemon((request) => {
      if (request.method !== "share.view.pull") return undefined;
      pulls += 1;
      const first = pulls === 1;
      return {
        fetched: first ? 1 : 0,
        applied: first ? 1 : 0,
        skipped: 0,
        refusals: [],
        // The engine ends the page there: no more, and the cursor where it was.
        hasMore: first,
        nextCursor: 1,
        changedPaths: first
          ? [{ path: "Plans/a.md", operation: "write", contentKind: "text" }]
          : [],
        pendingCursor: { kind: "shareView", token: "share-cursor-1" },
        ...(first ? {} : { reachChanged: { signature: "r2", visibilitySignature: "v1" } }),
      };
    });
    const { sessions, client } = await harness(daemon);
    const pull = await client.pullShareView({
      shareId: "share-view",
      grantedSelector: { paths: [], versionId: null, access: "comment", wholeWorkspace: true },
      reach,
    });
    expect(pulls).toBe(2);
    expect(pull).toMatchObject({
      fetched: 1,
      applied: 1,
      nextCursor: 1,
      reachChanged: { signature: "r2", visibilitySignature: "v1" },
    });
    expect(pull.changedPaths.map((change) => change.path)).toEqual(["Plans/a.md"]);
    const sent = daemon.requests.find((request) => request.method === "share.view.pull")!
      .params as { grantedSelector: unknown };
    expect(sent.grantedSelector).toEqual({
      paths: [],
      versionId: null,
      access: "comment",
      wholeWorkspace: true,
      reach,
    });
    await sessions.closeAll();
  });

  it("reads on when the end of the log sends a copy back", async () => {
    const pages = [
      { nextCursor: 5, hasMore: true },
      { nextCursor: 2, hasMore: true, goesBack: true },
      { nextCursor: 4, hasMore: true },
      { nextCursor: 9, hasMore: false },
    ];
    let pulls = 0;
    const daemon = new MockDaemon((request) => {
      if (request.method !== "share.view.pull") return undefined;
      return {
        fetched: 1,
        applied: 1,
        skipped: 0,
        refusals: [],
        changedPaths: [],
        ...pages[pulls++]!,
        pendingCursor: { kind: "shareView", token: `share-cursor-${pulls}` },
      };
    });
    const { sessions, client } = await harness(daemon);
    const pull = await client.pullShareView({
      shareId: "share-view",
      grantedSelector: { paths: ["docs"], versionId: null, access: "view" },
    });
    expect(pull).toMatchObject({ fetched: 4, applied: 4, nextCursor: 9 });
    expect(pulls).toBe(pages.length);
    await sessions.closeAll();
  });

  it("waits for a large shared file, and ends a refresh it outlasts", async () => {
    let arrivesAt = 2;
    let pulls = 0;
    const daemon = new MockDaemon((request) => {
      if (request.method !== "share.view.pull") return undefined;
      return ++pulls < arrivesAt ? { filesArriving: true } : undefined;
    });
    const { sessions, client } = await harness(daemon);
    const pull = () =>
      client.pullShareView({
        shareId: "share-view",
        grantedSelector: { paths: ["docs"], versionId: null, access: "view" },
      });
    await expect(pull()).resolves.toMatchObject({ fetched: 2, nextCursor: 13 });
    arrivesAt = Infinity;
    pulls = 0;
    await expect(pull()).rejects.toThrow(SharedFileArrivingError);
    expect(pulls).toBe(2);
    await sessions.closeAll();
  });

  // A page can apply some changes before the relay refuses the next file. The
  // retry need not report those, and an ended share has no retry.
  it.each([
    ["asks again", true],
    ["says the share ended", false],
  ])("syncs what a refused page applied before it %s", async (_name, stands) => {
    let syncFails = true;
    const daemon = new MockDaemon((request) => {
      if (request.method === "automations.makeDurable") {
        if (syncFails) throw new Error("the disk is full");
        return {};
      }
      if (request.method !== "share.view.pull") return undefined;
      const synced = daemon.requests.some(({ method }) => method === "automations.makeDurable");
      if (!synced || syncFails || !stands) {
        throw new DaemonRefusalError(
          { code: "SHARE_UNAVAILABLE", message: "workspace operation failed", retry: "no" },
          undefined,
        );
      }
      return {
        fetched: 0,
        applied: 0,
        skipped: 0,
        refusals: [],
        hasMore: false,
        nextCursor: 0,
        changedPaths: [],
        pendingCursor: { kind: "shareView", token: "share-cursor-0" },
        reachChanged: { signature: "r2", visibilitySignature: "v1" },
      };
    });
    const { sessions, client } = await harness(daemon);
    const pull = () =>
      client.pullShareView({
        shareId: "share-view",
        grantedSelector: { paths: ["docs"], versionId: null, access: "view" },
        shareStands: async () => stands,
      });
    await expect(pull()).rejects.not.toBeInstanceOf(ShareUnavailableError);
    syncFails = false;
    daemon.requests.length = 0;
    if (stands) await expect(pull()).resolves.toMatchObject({ applied: 0 });
    else await expect(pull()).rejects.toBeInstanceOf(ShareUnavailableError);
    expect(
      daemon.requests.map(({ method }) => method).filter((method) => method !== "workspace.open"),
    ).toEqual([
      "share.view.pull",
      "automations.makeDurable",
      ...(stands ? ["share.view.pull"] : []),
    ]);
    await sessions.closeAll();
  });

  // The pull commits each intermediate page's cursor as it goes. So an early
  // page's refusals must be recorded before that commit: if a later page
  // fails, the retry starts past the refused op and the only remaining record
  // of why that content is missing is the one written here.
  it("records a page's refusals before committing its cursor, even when a later page fails", async () => {
    let pulls = 0;
    const daemon = new MockDaemon((request) => {
      if (request.method !== "share.view.pull") return undefined;
      pulls += 1;
      if (pulls > 1) throw new Error("relay went away mid-page");
      return {
        fetched: 1,
        applied: 0,
        skipped: 1,
        refusals: [
          {
            originId: "origin-granter",
            originSeq: 4,
            opKind: "moment.append",
            code: "share-boundary-violation",
            detail: "the share granted version main, the relay offered version version-other",
          },
        ],
        hasMore: true,
        nextCursor: 1,
        changedPaths: [],
        pendingCursor: { kind: "shareView", token: "share-cursor-1" },
      };
    });
    const { sessions, client } = await harness(daemon);
    const recorded: string[] = [];

    await expect(
      client.pullShareView({
        shareId: "share-view",
        grantedSelector: { paths: ["docs"], versionId: null, access: "view" },
        recordRefusals: async (refusals) => {
          recorded.push(...refusals.map((refusal) => refusal.detail));
        },
      }),
    ).rejects.toThrow();

    expect(
      recorded,
      "recording after the commit loses the reason while the cursor stays past the op",
    ).toEqual(["the share granted version main, the relay offered version version-other"]);
    await sessions.closeAll();
  });

  it("materializes a share view through the injected daemon store", async () => {
    const body = "read from daemon";
    const daemon = new MockDaemon((request) => {
      if (request.method === "share.view.pull") {
        return {
          fetched: 1,
          applied: 1,
          skipped: 0,
          refusals: [],
          refusalCount: 0,
          hasMore: false,
          nextCursor: 14,
          changedPaths: [
            {
              path: "notes/daemon.md",
              operation: "write",
              contentKind: "text",
            },
          ],
          pendingCursor: { kind: "shareView", token: "share-cursor-14" },
        };
      }
      if (request.method === "versions.ensureMain") {
        return {
          id: "main",
          workspaceId: "workspace-a",
          kind: "main",
          name: "Main",
          createdAtMs: 1,
        };
      }
      if (request.method === "versionedText.read") {
        return {
          workspaceId: "workspace-a",
          versionId: "main",
          objectId: "object-daemon",
          path: "notes/daemon.md",
          contentKind: "text",
          text: body,
          byteLength: Buffer.byteLength(body),
          blobSha256: "0".repeat(64),
          sha256: "0".repeat(64),
          updatedAtMs: 2,
          latestMomentId: "moment-daemon",
          metadataOrigin: "sync",
          metadataSummary: null,
          metadataCorrelationId: null,
        };
      }
      return undefined;
    });
    const { rootPath, attachmentId, sessions, client, relay } = await harness(daemon);
    const store = createCaptureLiveStores(
      { workspaceId: "workspace-a", rootPath, attachmentId },
      sessions,
    ).store;

    await expect(
      refreshStandaloneShareThroughOwnerForTest({
        rootDir: rootPath,
        workspaceId: "workspace-a",
        attachmentId,
        relay,
        shareId: "share-view",
        store,
        pinnedSelector: PINNED_SELECTOR,
        recordRefusals: async () => undefined,
        pull: async (input) => {
          const pull = await client.pullShareView({
            shareId: input.shareId,
            grantedSelector: input.grantedSelector,
          });
          expect(pull.nextCursor).toBe(14);
          return pull;
        },
      }),
    ).resolves.toEqual({
      status: "updated",
      changedPaths: 1,
      excludedPaths: [],
      unjournalablePaths: [],
      collisionRecordQuarantined: false,
      refusedOps: 0,
      refusedDetail: null,
    });

    expect(await readFile(join(rootPath, "notes/daemon.md"), "utf8")).toBe(body);
    expect(daemon.requests.map((request) => request.method)).toContain("versionedText.read");
    await sessions.closeAll();
  });

  it("isolates same-id physical successors through run and close", async () => {
    let opens = 0;
    const daemon = new MockDaemon((request) => {
      if (request.method === "workspace.open") {
        opens += 1;
        return { workspace: `ws-${opens}` };
      }
      return undefined;
    });
    const { rootPath, live, relay, routes, sessions } = await harness(daemon);
    const firstWorkspace = {
      workspaceId: "workspace-successor",
      rootPath,
      attachmentId: Symbol("relay-predecessor"),
    };
    const secondWorkspace = {
      ...firstWorkspace,
      attachmentId: Symbol("relay-successor"),
    };
    const first = live.bind({ ...firstWorkspace, relay });
    await first.push();
    await live.closeWorkspace(firstWorkspace);

    const second = live.bind({ ...secondWorkspace, relay });
    await second.push();
    expect(opens).toBe(2);

    await live.closeWorkspace(firstWorkspace);
    expect(routes.isBound(firstWorkspace.workspaceId)).toBe(true);
    await second.push();
    expect(opens).toBe(2);
    expect(
      daemon.requests
        .filter((request) => request.method === "workspace.close")
        .map((request) => request.workspace),
    ).toEqual(["ws-1"]);

    await live.closeWorkspace(secondWorkspace);
    expect(routes.isBound(firstWorkspace.workspaceId)).toBe(false);
    expect(
      daemon.requests
        .filter((request) => request.method === "workspace.close")
        .map((request) => request.workspace),
    ).toEqual(["ws-1", "ws-2"]);
    await sessions.closeAll();
  });

  it("keeps exact share-mount policy through relay token refresh", async () => {
    const { rootPath, daemon, live, relay } = await harness();
    const workspace = {
      workspaceId: "workspace-share-refresh",
      rootPath,
      attachmentId: Symbol("relay-share-refresh"),
    };

    const first = live.bind({ ...workspace, shareMount: true, relay });
    await first.push();
    const refreshed = live.bind({
      ...workspace,
      relay: { ...relay, token: "refreshed-token" },
    });
    await refreshed.push();

    const opens = daemon.requests.filter((request) => request.method === "workspace.open");
    expect(opens).toHaveLength(2);
    expect(opens.map((request) => request.params)).toEqual([
      expect.objectContaining({
        workspaceId: workspace.workspaceId,
        captureMode: "none",
      }),
      expect.objectContaining({
        workspaceId: workspace.workspaceId,
        captureMode: "none",
      }),
    ]);
    await live.closeWorkspace(workspace);
  });

  it("asks the engine to stop a Room pull and does not start the next page", async () => {
    const stop = new AbortController();
    let pages = 0;
    const daemon = new MockDaemon((request) => {
      if (request.method !== "share.channel.pull") return;
      pages++;
      stop.abort(Error("Stopped"));
      return { fetched: 1, applied: 1, skipped: 0, nextCursor: pages, hasMore: pages === 1 };
    });
    const send = vi.spyOn<EngineDaemonClient, "sendRequest">(daemon, "sendRequest");
    const { client, sessions } = await harness(daemon);
    const onApplied = vi.fn();
    try {
      await expect(
        client.pullSharedChannel({
          shareId: "room",
          channelWireId: "channel",
          signal: stop.signal,
          onApplied,
        }),
      ).rejects.toThrow("Stopped");
      expect(pages).toBe(1);
      expect(onApplied).toHaveBeenCalledOnce();
      expect(
        send.mock.calls.find(([request]) => request.method === "share.channel.pull")?.[3],
      ).toBe(stop.signal);
    } finally {
      await sessions.closeAll();
    }
  });

  // The engine takes the page before it applies it, so the session's second
  // try after a busy store finds the page gone.
  function daemonThatLosesPages(busyApplies: number) {
    let fetches = 0;
    let taken = true;
    return {
      fetches: () => fetches,
      daemon: new MockDaemon((request) => {
        if (request.method === "sync.fetchPull") {
          fetches += 1;
          taken = false;
          return { pageToken: `page-${fetches}` };
        }
        if (request.method !== "sync.applyPull") return undefined;
        const { pageToken } = request.params as { pageToken: string };
        if (taken || pageToken !== `page-${fetches}`) {
          throw new DaemonRefusalError(
            {
              code: "INVALID_PARAMS",
              message: "pull page token is stale or foreign",
              retry: "no",
            },
            undefined,
          );
        }
        taken = true;
        if (fetches > busyApplies) return undefined;
        throw new DaemonRefusalError(
          { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" },
          undefined,
        );
      }),
    };
  }

  it("answers a push whose file is still on its way as unfinished", async () => {
    const daemon = new MockDaemon((request) =>
      request.method === "sync.push" ? { fileSending: true } : undefined,
    );
    const { sessions, client } = await harness(daemon);
    try {
      expect(await client.push()).toMatchObject({ pushed: 0, hasMore: true, fileSending: true });
    } finally {
      await sessions.closeAll();
    }
  });

  it("goes on fetching while large files arrive, and applies only the finished page", async () => {
    let stages = 0;
    const daemon = new MockDaemon((request) =>
      request.method === "sync.fetchPull" && ++stages <= 3 ? { filesArriving: true } : undefined,
    );
    const { sessions, client } = await harness(daemon);
    const batch = vi.fn();
    const filesArriving = vi.fn(async () => expect(batch).not.toHaveBeenCalled());
    try {
      await client.pull(async (apply) => {
        batch();
        return await apply(async () => undefined);
      }, filesArriving);
      expect(filesArriving).toHaveBeenCalledTimes(3);
      expect(stages).toBeGreaterThan(3);
      expect(batch).toHaveBeenCalledTimes(stages - 3);
    } finally {
      await sessions.closeAll();
    }
  });

  it("reports a new work reference even when only an earlier page brought one", async () => {
    let first = true;
    const daemon = new MockDaemon((request) => {
      if (request.method !== "sync.applyPull" || !first) return undefined;
      first = false;
      return {
        status: "complete",
        fetched: 0,
        applied: 0,
        skipped: 0,
        conflictsOpened: 0,
        refused: 0,
        hasMore: true,
        holdsWork: false,
        nextCursor: 1,
        referencesChanged: true,
        changedPaths: [],
        refusals: [],
        sharingDeclined: [],
        pendingCursor: { kind: "relay", token: "cursor-1" },
      };
    });
    const { sessions, client } = await harness(daemon);
    try {
      const pulled = await client.pull(async (apply) => apply(async () => undefined));
      expect(pulled).toMatchObject({ nextCursor: 9, referencesChanged: true });
    } finally {
      await sessions.closeAll();
    }
  });

  it("fetches a page again when a busy store used it up", async () => {
    const { daemon, fetches } = daemonThatLosesPages(1);
    const { sessions, client } = await harness(daemon);
    try {
      const pulled = await client.pull(async (apply) => apply(async () => undefined));
      expect(pulled).toMatchObject({ fetched: 4, nextCursor: 9, refetched: true });
      expect(fetches()).toBe(2);
      expect(daemon.requests.filter(({ method }) => method === "sync.commitCursor")).toHaveLength(
        1,
      );
    } finally {
      await sessions.closeAll();
    }
  });

  it("fetches again when a busy store used up the cursor it was saving", async () => {
    let applies = 0;
    let commits = 0;
    const daemon = new MockDaemon((request) => {
      // The first try already wrote these files, so the second reports none.
      if (request.method === "sync.applyPull" && ++applies > 1) {
        return {
          status: "complete",
          refused: 0,
          pushed: 0,
          ownerAdmissionPending: [],
          fetched: 4,
          applied: 0,
          skipped: 4,
          conflictsOpened: 0,
          hasMore: false,
          holdsWork: false,
          nextCursor: 9,
          pendingCursor: { kind: "relay", token: "cursor-9-again" },
          changedPaths: [],
          sharingDeclined: [],
          refusals: [],
        };
      }
      if (request.method !== "sync.commitCursor") return undefined;
      commits += 1;
      if (commits > 2) return undefined;
      throw new DaemonRefusalError(
        commits === 1
          ? { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" }
          : { code: "INVALID_PARAMS", message: "invalid-pending-cursor", retry: "no" },
        undefined,
      );
    });
    const { sessions, client } = await harness(daemon);
    try {
      const pulled = await client.pull(async (apply) => apply(async () => undefined));
      expect(pulled).toMatchObject({ applied: 0, nextCursor: 9, refetched: true });
      expect(pulled.fastForwardedPaths).toHaveLength(2);
      expect(daemon.requests.filter(({ method }) => method === "sync.fetchPull")).toHaveLength(2);
    } finally {
      await sessions.closeAll();
    }
  });

  it("stops fetching a page that is used up every time", async () => {
    const { daemon, fetches } = daemonThatLosesPages(Number.POSITIVE_INFINITY);
    const { sessions, client } = await harness(daemon);
    try {
      await expect(client.pull(async (apply) => apply(async () => undefined))).rejects.toThrow(
        "pull page token is stale or foreign",
      );
      expect(fetches()).toBe(6);
    } finally {
      await sessions.closeAll();
    }
  });

  it("sends large files in a call of their own", async () => {
    const answers = [
      { accepted: false },
      { accepted: true, hasChanges: true, hasMore: true, refused: [] },
    ];
    const daemon = new MockDaemon((request) => {
      if (request.method !== "sync.sendLargeFiles") return undefined;
      const answer = answers.shift();
      if (answer) return answer;
      throw new DaemonRefusalError(
        { code: "OVERLOADED", message: "relay-server-busy", retry: "afterBackoff" },
        undefined,
      );
    });
    const expected = [...answers];
    const { sessions, client } = await harness(daemon);
    for (const answer of expected) expect(await client.sendLargeFiles()).toEqual(answer);
    await expect(client.sendLargeFiles()).rejects.toBeInstanceOf(RelayBusyError);
    await sessions.closeAll();
  });

  it.each([
    ["identity-required", RelayIdentityMissingError],
    ["relay-claim-refused", RelayClaimRefusedError],
  ] as const)("handles %s when sending large files", async (message, expected) => {
    const daemon = new MockDaemon((request) => {
      if (request.method !== "sync.sendLargeFiles") return undefined;
      throw new DaemonRefusalError({ code: "IDENTITY_REQUIRED", message, retry: "no" }, undefined);
    });
    const { sessions, client } = await harness(daemon);
    try {
      await expect(client.sendLargeFiles()).rejects.toBeInstanceOf(expected);
    } finally {
      await sessions.closeAll();
    }
  });

  it("tells a push the server refused at a limit from other failures", async () => {
    const daemon = new MockDaemon((request) => {
      if (request.method !== "sync.push") return undefined;
      throw new DaemonRefusalError(
        { code: "QUOTA_EXCEEDED", message: "relay-quota-exceeded", retry: "no" },
        undefined,
      );
    });
    const { sessions, client } = await harness(daemon);
    await expect(client.push()).rejects.toBeInstanceOf(RelayLimitReachedError);
    await sessions.closeAll();
  });

  it.each(["sync.claim", "keys.upload", "keys.download"])(
    "tells a server that is busy or out of reach from one that refused (%s)",
    async (method) => {
      const answers = [
        { code: "OVERLOADED", message: "relay-server-busy", retry: "afterBackoff" },
        { code: "WORKSPACE_UNAVAILABLE", message: "relay-unreachable", retry: "afterBackoff" },
      ] as const;
      let next = 0;
      const daemon = new MockDaemon((request) => {
        if (request.method !== method) return undefined;
        throw new DaemonRefusalError(answers[next++]!, undefined);
      });
      const { sessions, client } = await harness(daemon);
      const ask = () =>
        method === "sync.claim"
          ? client.claim()
          : method === "keys.upload"
            ? client.uploadKeyEnvelope({ envelopeJson: "{}" })
            : client.downloadKeyEnvelope();
      await expect(ask()).rejects.toBeInstanceOf(RelayBusyError);
      await expect(ask()).rejects.toBeInstanceOf(RelayUnreachableError);
      await sessions.closeAll();
    },
  );

  it("drains every daemon pull page before reporting synchronization complete", async () => {
    let workspacePulls = 0;
    let channelPulls = 0;
    let viewPulls = 0;
    const daemon = new MockDaemon((request) => {
      if (request.method === "sync.applyPull") {
        workspacePulls += 1;
        const first = workspacePulls === 1;
        return {
          status: "complete",
          refused: 0,
          pushed: 0,
          ownerAdmissionPending: [],
          fetched: first ? 2 : 3,
          hasMore: first,
          holdsWork: false,
          applied: first ? 1 : 2,
          skipped: 1,
          conflictsOpened: first ? 1 : 0,
          nextCursor: first ? 4 : 7,
          pendingCursor: {
            kind: "relay",
            token: first ? "cursor-4" : "cursor-7",
          },
          changedPaths: [
            {
              versionId: "main",
              path: first ? "first.md" : "second.md",
              operation: "write",
              contentKind: "text",
            },
          ],
          sharingDeclined: [],
          refusals: [],
        };
      }
      if (request.method === "share.channel.pull") {
        channelPulls += 1;
        return {
          fetched: 1,
          hasMore: channelPulls === 1,
          applied: 1,
          refused: 0,
          skipped: 0,
          nextCursor: channelPulls,
        };
      }
      if (request.method === "share.view.pull") {
        viewPulls += 1;
        const first = viewPulls === 1;
        return {
          fetched: 1,
          hasMore: first,
          applied: 1,
          skipped: 0,
          refusals: [],
          refusalCount: 0,
          nextCursor: viewPulls,
          changedPaths: [
            {
              path: first ? "view-first.md" : "view-second.md",
              operation: "write",
              contentKind: "text",
            },
          ],
          pendingCursor: {
            kind: "shareView",
            token: first ? "view-cursor-1" : "view-cursor-2",
          },
        };
      }
      return undefined;
    });
    const { client, sessions } = await harness(daemon);

    const workspace = await client.pull(async (apply) => apply(async () => undefined));
    expect(workspace).toMatchObject({
      fetched: 5,
      applied: 3,
      skipped: 2,
      conflictsOpened: 1,
      nextCursor: 7,
      fastForwardedPaths: [
        expect.objectContaining({ path: "first.md" }),
        expect.objectContaining({ path: "second.md" }),
      ],
    });
    expect(workspacePulls, "stopping after the first hasMore page strands remote data").toBe(2);
    expect(
      daemon.requests.filter((request) => request.method === "sync.commitCursor"),
    ).toHaveLength(2);

    await expect(
      client.pullSharedChannel({
        shareId: "share-channel",
        channelWireId: "wire-channel",
      }),
    ).resolves.toMatchObject({ fetched: 2, applied: 2, nextCursor: 2 });
    expect(channelPulls).toBe(2);

    const view = await client.pullShareView({
      shareId: "share-view",
      grantedSelector: { paths: ["docs"], versionId: null, access: "view" },
    });
    expect(view).toMatchObject({
      fetched: 2,
      applied: 2,
      nextCursor: 2,
      changedPaths: [
        expect.objectContaining({ path: "view-first.md" }),
        expect.objectContaining({ path: "view-second.md" }),
      ],
    });
    expect(viewPulls).toBe(2);
    await view.commitCursor();
    await sessions.closeAll();
  });
});

describe("allowInsecureLoopbackRelayForTests", () => {
  const enabled = { [INSECURE_LOOPBACK_RELAY_TEST_ENV]: "1" };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses non-loopback http hosts even with the flag set", () => {
    expect(allowInsecureLoopbackRelayForTests("http://relay.example.com", enabled)).toBe(false);
    expect(allowInsecureLoopbackRelayForTests("http://localhost.evil.test:8787", enabled)).toBe(
      false,
    );
    expect(allowInsecureLoopbackRelayForTests("http://192.168.1.10:8787", enabled)).toBe(false);
  });
});
