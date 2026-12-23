import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { prepareOwnerAppPublication, readLocalAppSource } from "./ownerAppPublication";
import { atSyncedHead, createPhoneAppSender } from "./phoneAppSender";
import type { CloudSyncSnapshot } from "./relaySyncEngine";

vi.mock("./ownerAppPublication", () => ({
  readLocalAppSource: vi.fn(),
  prepareOwnerAppPublication: vi.fn(),
}));
const readSource = vi.mocked(readLocalAppSource);
const prepare = vi.mocked(prepareOwnerAppPublication);
type Prepared = Awaited<ReturnType<typeof prepareOwnerAppPublication>>;

const credentials = {
  serverUrl: "https://drive.test",
  email: "owner@example.test",
  userId: "owner",
  token: "token",
};
const REFUSED =
  "This app calls outside services with a workspace secret, so it opens on your phone only through a link. Share it by link in the dohc window.";

const html = (...roots: string[]) => roots.map((root) => `${root}/index.html`);
const prepared = (appRoot: string, sourceRevision: string, extra: object = {}): Prepared => ({
  candidate: {
    appRoot,
    sourceRevision,
    capabilities: [],
    ...extra,
  } as unknown as AppPublicationCandidate,
  files: [
    {
      path: "bundle.js",
      sha256: "a".repeat(64),
      byteLength: 1,
      contentType: "text/javascript",
      bytes: new Uint8Array([1]),
    },
  ],
  likelySecrets: [],
});

type Row = {
  publicationId: string;
  authorityRevision: number;
  sourceRevision: string;
  needsRefresh?: boolean;
};
const row = (
  publicationId: string,
  sourceRevision: string,
  authorityRevision = 1,
  needsRefresh?: boolean,
): Row => ({
  publicationId,
  authorityRevision,
  sourceRevision,
  ...(needsRefresh ? { needsRefresh } : {}),
});

function harness(input: { files: string[]; revisions: Record<string, string>; delayMs?: number }) {
  const owner = new Map<string, Row>();
  const pending = new Map<string, Row>();
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const reports: Array<{ installId: string; apps: unknown[] }> = [];
  let next = 1;
  const state = {
    enabled: true,
    signedIn: true,
    onMain: true,
    atHead: true,
    uploadRefused: false,
    synced: true,
    unavailable: false,
    hang: false,
    withdrawFails: false,
    refuseNextPublish: false,
    refuseNextActivate: false,
    refuseNextWithdraw: false,
    signOutOnList: false,
    publishReportsCurrent: false,
    failAfterOpen: false,
    reportFails: false,
    reportUnsupported: false,
    reportSkips: 0,
    signOutOnReport: false,
    activateFails: false,
    files: input.files,
    revisions: input.revisions,
    sourcePaths: {} as Record<string, string[]>,
    readFails: {} as Record<string, string>,
    unreviewed: new Set<string>(),
  };
  const relayJson = vi.fn(async (_credentials: unknown, path: string, init?: RequestInit) => {
    if (state.hang)
      return new Promise((_resolve, reject) =>
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)),
      );
    if (!init?.method && state.signOutOnList) {
      state.signOutOnList = false;
      sender.credentialsChanged();
      throw new Error("Your server session ended. Sign in again.");
    }
    if (!init?.method)
      return {
        publications: [
          ...[...owner].map(([appRoot, row]) => ({ ...row, appRoot, ownerState: "current" })),
          ...[...pending].map(([appRoot, row]) => ({ ...row, appRoot, ownerState: "pending" })),
        ].map((row) => ({ ...row, active: true })),
        nextCursor: null,
      };
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (path.endsWith("/app-publications/unsent")) {
      if (state.reportFails) throw new Error("dohc could not reach the server.");
      reports.push(body as (typeof reports)[number]);
      return { skipped: state.reportSkips };
    }
    posts.push({ path, body });
    const id = path.split("/").at(path.endsWith("/backend/activate") ? -3 : -2);
    if (path.endsWith("/withdraw")) {
      if (state.withdrawFails) throw new Error("dohc could not reach the server.");
      if (state.refuseNextWithdraw) {
        state.refuseNextWithdraw = false;
        for (const root of owner.keys()) pending.set(root, row("from-another-computer", "newer"));
        throw new Error("A newer version of this app reached your phones first.");
      }
      for (const [root, held] of [...pending, ...owner])
        if (held.publicationId === id) {
          pending.delete(root);
          owner.delete(root);
        }
      return { publicationId: id, active: false };
    }
    if (path.endsWith("/backend/activate")) {
      if (state.activateFails) throw new Error("dohc could not reach the server.");
      for (const [root, held] of pending) {
        if (held.publicationId !== id) continue;
        if (state.refuseNextActivate) {
          state.refuseNextActivate = false;
          pending.set(root, row("from-another-computer", "elsewhere"));
          throw new Error("A newer version of this app reached your phones first.");
        }
        owner.set(root, held);
        pending.delete(root);
      }
      return { publicationId: id, authorityRevision: body.authorityRevision };
    }
    const published = body.candidate as AppPublicationCandidate;
    if (published.external) throw new Error(REFUSED);
    if (state.refuseNextPublish) {
      state.refuseNextPublish = false;
      owner.set(published.appRoot, row("from-another-computer", "elsewhere"));
      throw new Error("Another version of this app reached your phones first.");
    }
    const sent = row(`p${next++}`, published.sourceRevision);
    const ownerState =
      published.capabilities.length && !state.publishReportsCurrent ? "pending" : "current";
    (ownerState === "pending" ? pending : owner).set(published.appRoot, sent);
    return { ...sent, active: true, ownerState };
  });
  readSource.mockImplementation(async (source, options) => {
    options.onSelected?.(
      state.sourcePaths[source.appRoot] ?? [`${source.appRoot}/index.html`],
      "source",
    );
    if (state.readFails[source.appRoot]) throw new Error(state.readFails[source.appRoot]);
    return { sourceRevision: state.revisions[source.appRoot]!, sourcePaths: [] };
  });
  prepare.mockImplementation(async (selection) =>
    prepared(selection.appRoot, state.revisions[selection.appRoot]!),
  );
  const adapter = {
    listTextFileMetadata: async ({ under }: { under?: string }) =>
      state.files
        .filter((path) => under === undefined || path.startsWith(`${under}/`))
        .map((path) => ({ path })),
  } as unknown as VersionedLiveAdapter;
  const upload = vi.fn(async () => {});
  const changed = vi.fn();
  const sync = vi.fn(async () => {
    sender.pulled("ws", false, state.uploadRefused);
    return state.atHead;
  });
  const reportSignOut = (): void => {
    if (!state.signOutOnReport) return;
    state.signOutOnReport = false;
    sender.credentialsChanged();
  };
  const sender = createPhoneAppSender<{ workspaceId: string }>({
    installId: "this-computer",
    open: async (workspaceId, work, clearing) => {
      if ((state.enabled || clearing) && state.signedIn)
        await work({ workspaceId }, new AbortController().signal, credentials);
      if (!state.failAfterOpen) return;
      sender.close(workspaceId);
      throw new Error("The workspace closed.");
    },
    admitted: async () => state.enabled && state.onMain,
    reviewed: async (_workspace, app) => !state.unreviewed.has(app.sourceRevision),
    sync,
    synced: () => state.synced,
    withAdapter: async <Result>(
      _workspace: unknown,
      work: (engine: VersionedLiveAdapter) => Promise<Result>,
    ) => work(adapter),
    compile: async () => {
      throw new Error("Unexpected compile.");
    },
    resolveDatasetRevision: (_workspace, _binding, signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      ),
    relayJson,
    relayJsonOrUnavailable: async (_credentials, path, init) => {
      if (state.unavailable) return { kind: "unavailable" as const };
      if (state.reportUnsupported && path.endsWith("/unsent")) {
        reportSignOut();
        return { kind: "unavailable" as const };
      }
      return { kind: "success" as const, body: await relayJson(credentials, path, init) };
    },
    upload,
    changed,
    ...(input.delayMs === undefined ? {} : { delayMs: input.delayMs }),
    timeoutMs: 50,
  });
  return { sender, owner, pending, posts, reports, state, upload, changed, relayJson, sync };
}

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("atSyncedHead", () => {
  const synced: CloudSyncSnapshot = {
    syncing: false,
    lastSyncedAtMs: 1,
    pendingChangeCount: 0,
    conflictCount: 0,
    authExpired: false,
    sharingDeclined: [],
    syncFailure: null,
    retrying: false,
  };
  it("needs an attached, signed-in, connected engine with nothing left to send", () => {
    const status = { state: "synced" };
    expect(atSyncedHead(synced, status)).toBe(true);
    expect(atSyncedHead(null, status)).toBe(false);
    expect(atSyncedHead({ ...synced, authExpired: true }, status)).toBe(false);
    expect(atSyncedHead({ ...synced, updateRequired: "app" }, status)).toBe(false);
    expect(atSyncedHead({ ...synced, pendingChangeCount: 1 }, status)).toBe(false);
    expect(atSyncedHead({ ...synced, lastSyncedAtMs: null }, status)).toBe(false);
    expect(atSyncedHead(synced, { state: "synced", syncPause: {} })).toBe(false);
    expect(atSyncedHead(synced, { state: "not-connected" })).toBe(false);
  });
});

describe("createPhoneAppSender", () => {
  it("sends a changed app as the owner's, and skips one the phones already have", async () => {
    const test = harness({
      files: html("apps/trip", "apps/poll"),
      revisions: { "apps/trip": "r1", "apps/poll": "r2" },
    });
    test.owner.set("apps/trip", row("trip-1", "r1"));
    await test.sender.run("ws");
    expect(prepare.mock.calls.map(([selection]) => selection.appRoot)).toEqual(["apps/poll"]);
    expect(test.upload).toHaveBeenCalledOnce();
    expect(test.posts).toEqual([
      {
        path: "/sync/ws/app-publications",
        body: expect.objectContaining({ audience: "owner", expectedCurrentPublicationId: null }),
      },
    ]);

    test.state.revisions["apps/trip"] = "r3";
    await test.sender.run("ws");
    expect(test.posts.at(-1)!.body.expectedCurrentPublicationId).toBe("trip-1");
  });

  it("waits to send source someone else could have written until it is approved here", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.unreviewed.add("r1");
    await test.sender.run("ws");
    expect(prepare).not.toHaveBeenCalled();
    expect(test.posts).toEqual([]);
    expect(test.sender.notSent("ws")).toEqual([
      { appRoot: "apps/trip", reason: expect.stringContaining("Someone else can edit this app.") },
    ]);

    // Approving it changes no file, so the next pass must ask again.
    test.state.unreviewed.clear();
    await test.sender.run("ws");
    expect(test.posts).toHaveLength(1);
    expect(test.sender.notSent("ws")).toEqual([]);

    // A later change by someone else waits too, and the phones keep the approved one.
    test.state.revisions["apps/trip"] = "r2";
    test.state.unreviewed.add("r2");
    await test.sender.run("ws");
    expect(test.posts).toHaveLength(1);
    expect(test.sender.notSent("ws")).toHaveLength(1);
  });

  it("sends an app that reads the work summary without it, which stays on this computer", async () => {
    const test = harness({ files: html("apps/island"), revisions: { "apps/island": "r1" } });
    prepare.mockResolvedValueOnce(prepared("apps/island", "r1", { workSummary: true }));
    await test.sender.run("ws");
    expect(test.posts.map((post) => post.path)).toEqual(["/sync/ws/app-publications"]);
    expect(test.posts[0]!.body.candidate).toEqual({
      appRoot: "apps/island",
      sourceRevision: "r1",
      capabilities: [],
    });
    expect(test.sender.notSent("ws")).toEqual([]);
  });

  it("waits for room on the server, then sends an app that arrived meanwhile", async () => {
    vi.useFakeTimers();
    const test = harness({
      files: html("apps/trip"),
      revisions: { "apps/trip": "r1" },
      delayMs: 10,
    });
    await test.sender.run("ws");
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(1_000);
    test.sync.mockClear();
    Object.assign(test.state, { uploadRefused: true, atHead: false });
    test.state.revisions["apps/trip"] = "r2";
    for (let pull = 0; pull < 3; pull++) {
      test.sender.pulled("ws", true, true);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(test.sync).not.toHaveBeenCalled();
    Object.assign(test.state, { uploadRefused: false, atHead: true });
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(test.posts.at(-1)!.body.candidate).toMatchObject({ sourceRevision: "r2" });
  });

  it("stops uploading and forgets its rows when the account signs out mid-send", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockImplementationOnce(async (selection) => {
      const build = prepared(selection.appRoot, "r1");
      return { ...build, files: [...build.files, ...build.files] };
    });
    test.upload.mockImplementationOnce(async () => {
      test.state.signedIn = false;
      test.sender.credentialsChanged();
    });
    await test.sender.run("ws");
    expect(test.upload).toHaveBeenCalledOnce();
    expect(test.posts).toEqual([]);
    expect(test.sender.notSent("ws")).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
  });
});
