import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { prepareOwnerAppPublication, readLocalAppSource } from "./ownerAppPublication";
import { atSyncedHead, createPhoneAppSender, sendableRoots } from "./phoneAppSender";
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
  "Apps that create Collection files or call outside services open on your phone only through a link.";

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
    options.onSelected?.(state.sourcePaths[source.appRoot] ?? [`${source.appRoot}/index.html`]);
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
    sender.pulled("ws", false);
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

describe("sendableRoots", () => {
  it("picks folders the closed compiler builds from main's file list", () => {
    expect(
      sendableRoots([
        "index.html",
        "apps/trip/index.html",
        "apps/trip/style.css",
        "apps/trip/dist/index.html",
        "apps/signup/app.publish.json",
        "apps/signup/vite.config.ts",
        "apps/next/index.html",
        "apps/next/package.json",
        "apps/vite/index.html",
        "apps/vite/vite.config.ts",
        ".drafts/app/index.html",
        "shared-with-me/ana/app/index.html",
        "tools/node_modules/kit/index.html",
      ]).sort(),
    ).toEqual(["apps/signup", "apps/trip"]);
  });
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
  it("doesn't start another pass from the pulls its own sync makes", async () => {
    vi.useFakeTimers();
    const test = harness({ files: [], revisions: {} });
    test.owner.set("apps/old", row("old-1", "r1"));
    test.state.withdrawFails = true;
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps an app folder restored on main while the pass ran", async () => {
    const test = harness({ files: html("apps/a"), revisions: { "apps/a": "r1" } });
    test.owner.set("apps/b", row("b-1", "r0"));
    prepare.mockImplementationOnce(async (selection) => {
      test.state.files = [...test.state.files, "apps/b/index.html"];
      return prepared(selection.appRoot, "r1");
    });
    await test.sender.run("ws");
    expect(test.posts.map((post) => post.path)).toEqual(["/sync/ws/app-publications"]);
  });

  it("watches a newly declared outside input as soon as it is read", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    readSource.mockImplementationOnce(async (_source, options) => {
      options.onSelected?.(["apps/trip/index.html", "shared/new.css"]);
      test.sender.filesChanged("ws", ["shared/new.css"]);
      return { sourceRevision: "r1", sourcePaths: [] };
    });
    await test.sender.run("ws");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("gives up on a stalled Collection lookup at the request deadline", async () => {
    const test = harness({ files: html("apps/books"), revisions: { "apps/books": "r1" } });
    prepare.mockImplementationOnce(async (selection, _grant, options) => {
      await options.resolveDatasetRevision!({ datasetId: "books" });
      return prepared(selection.appRoot, "r1");
    });
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([
      { appRoot: "apps/books", reason: expect.stringContaining("timeout") },
    ]);
  });

  it("schedules nothing while sending is off, and clears rows before reporting the change", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockRejectedValueOnce(new Error("index.html has a syntax error."));
    await test.sender.run("ws");
    const seen: unknown[] = [];
    test.changed.mockImplementation(() => seen.push(test.sender.notSent("ws")));
    test.sender.settingChanged(false);
    expect(seen).toEqual([[]]);
    test.sender.schedule("ws");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("doesn't bring back a closed workspace's state when its pass ends", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.failAfterOpen = true;
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([]);
  });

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

  it("files nothing for a workspace that opted out or isn't signed in", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.enabled = false;
    await test.sender.run("ws");
    test.state.enabled = true;
    test.state.signedIn = false;
    await test.sender.run("ws");
    expect(test.relayJson).not.toHaveBeenCalled();
    expect(test.sender.notSent("ws")).toEqual([]);
  });

  it("parks quietly when sync fails, and tries again on the next pull", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.atHead = false;
    await test.sender.run("ws");
    expect(test.relayJson).not.toHaveBeenCalled();
    expect(test.sender.notSent("ws")).toEqual([]);

    test.state.atHead = true;
    test.sender.pulled("ws", false);
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(test.owner.get("apps/trip")?.sourceRevision).toBe("r1"));
  });

  it("returns quietly when the server doesn't publish apps", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.unavailable = true;
    await test.sender.run("ws");
    expect(test.posts).toEqual([]);
    expect(test.sender.notSent("ws")).toEqual([]);
  });

  it("gives up on a stalled server request instead of holding every workspace", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.hang = true;
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([
      { appRoot: null, reason: expect.stringContaining("timeout") },
    ]);
  });

  it("withdraws an app folder gone from main with one request for its newest version", async () => {
    const test = harness({ files: [], revisions: {} });
    test.owner.set("apps/books", row("books-1", "r0", 3));
    test.pending.set("apps/books", row("books-2", "r1", 2));
    await test.sender.run("ws");
    expect(test.posts).toEqual([
      {
        path: "/sync/ws/app-publications/books-2/withdraw",
        body: { expectedAuthorityRevision: 2 },
      },
    ]);
    expect([...test.owner, ...test.pending]).toEqual([]);
  });

  it("starts a fresh pass instead of a Notice when a withdrawal loses to a newer version", async () => {
    vi.useFakeTimers();
    const test = harness({ files: [], revisions: {} });
    test.owner.set("apps/books", row("books-1", "r0"));
    test.state.refuseNextWithdraw = true;
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("tries a withdrawal again later when the workspace is behind the server at that moment", async () => {
    vi.useFakeTimers();
    const test = harness({ files: [], revisions: {} });
    test.owner.set("apps/books", row("books-1", "r0"));
    test.state.synced = false;
    await test.sender.run("ws");
    expect(test.posts).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("keeps the owner version of a folder that is still on main but no longer sent", async () => {
    const test = harness({
      files: ["apps/trip/index.html", "apps/trip/package.json"],
      revisions: {},
    });
    test.owner.set("apps/trip", row("trip-1", "r1"));
    await test.sender.run("ws");
    expect(test.posts).toEqual([]);
  });

  it("files a failed withdrawal as a workspace row and tries again on the next pull", async () => {
    vi.useFakeTimers();
    const test = harness({ files: [], revisions: {} });
    test.owner.set("apps/old", row("old-1", "r1"));
    test.state.withdrawFails = true;
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([
      { appRoot: null, reason: "dohc could not reach the server." },
    ]);

    test.state.withdrawFails = false;
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(test.owner.size).toBe(0));
    expect(test.sender.notSent("ws")).toEqual([]);
  });

  it("files one row per app that can't be sent, waits for a change or Try again, and clears it on success", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockRejectedValueOnce(new Error("index.html has a syntax error."));
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([
      { appRoot: "apps/trip", reason: "index.html has a syntax error." },
    ]);
    await test.sender.run("ws");
    expect(prepare).toHaveBeenCalledTimes(1);

    await test.sender.retry("ws", "apps/elsewhere");
    expect(prepare).toHaveBeenCalledTimes(1);
    await test.sender.retry("ws", "apps/trip");
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(test.sender.notSent("ws")).toEqual([]);
  });

  it("tells the phones which apps it couldn't send, once per change, naming the newest copy it saw", async () => {
    const test = harness({
      files: html("apps/trip", "apps/books", ".hidden/app"),
      revisions: { "apps/trip": "r1", "apps/books": "r1", ".hidden/app": "r1" },
    });
    await test.sender.run("ws");
    expect(test.reports).toEqual([{ installId: "this-computer", apps: [] }]);

    test.state.revisions = { "apps/trip": "r2", "apps/books": "r2", ".hidden/app": "r1" };
    prepare.mockImplementation(async (selection) =>
      selection.appRoot === "apps/books"
        ? prepared("apps/books", "r2", { capabilities: [{ kind: "dataset" }] })
        : Promise.reject(new Error("index.html has a syntax error.")),
    );
    test.state.activateFails = true;
    await test.sender.run("ws");
    await test.sender.run("ws");
    expect(test.reports.slice(1)).toEqual([
      {
        installId: "this-computer",
        apps: [
          { appRoot: "apps/books", newest: { publicationId: "p3", ownerState: "pending" } },
          { appRoot: "apps/trip", newest: { publicationId: "p1", ownerState: "current" } },
        ],
      },
    ]);

    prepare.mockImplementation(async (selection) =>
      prepared(selection.appRoot, test.state.revisions[selection.appRoot]!),
    );
    await test.sender.retry("ws", "apps/trip");
    expect(test.reports.at(-1)?.apps).toEqual([
      { appRoot: "apps/books", newest: { publicationId: "p3", ownerState: "pending" } },
    ]);
  });

  it("retries only the report after it fails, and stops asking a server without it", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockRejectedValueOnce(new Error("index.html has a syntax error."));
    test.state.reportFails = true;
    await test.sender.run("ws");
    expect(test.reports).toEqual([]);

    test.state.reportFails = false;
    test.sender.pulled("ws", false);
    await vi.waitFor(() => expect(test.reports).toHaveLength(1));
    expect(readSource).toHaveBeenCalledTimes(1);
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(test.reports).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    test.sender.pulled("ws", false);
    await vi.waitFor(() => expect(test.reports).toHaveLength(2));
    expect(readSource).toHaveBeenCalledTimes(1);

    const switched = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    switched.state.reportFails = true;
    await switched.sender.run("ws");
    switched.state.reportFails = false;
    switched.state.reportUnsupported = true;
    switched.state.signOutOnReport = true;
    switched.sender.pulled("ws", false);
    await vi.waitFor(() => expect(switched.state.signOutOnReport).toBe(false));
    switched.state.reportUnsupported = false;
    await switched.sender.run("ws");
    expect(switched.reports).toEqual([{ installId: "this-computer", apps: [] }]);

    const old = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    old.state.reportUnsupported = true;
    prepare.mockRejectedValueOnce(new Error("index.html has a syntax error."));
    await old.sender.run("ws");
    old.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(old.relayJson.mock.calls.filter(([, path]) => path.endsWith("/unsent"))).toEqual([]);
  });

  it("clears its report when sending turns off, even if the last one may not have landed", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockRejectedValueOnce(new Error("index.html has a syntax error."));
    test.state.reportFails = true;
    await test.sender.run("ws");
    test.sender.filesChanged("ws", ["apps/trip/index.html"]);
    test.sender.settingChanged(false);
    test.state.enabled = false;
    await test.sender.run("ws");
    expect(test.reports).toEqual([]);

    test.state.reportFails = false;
    test.sender.pulled("ws", true);
    test.sender.pulled("ws", false);
    await vi.waitFor(() =>
      expect(test.reports).toEqual([{ installId: "this-computer", apps: [] }]),
    );
    test.sender.pulled("ws", false);
    await test.sender.run("ws");
    expect(test.reports).toHaveLength(1);
  });

  it("checks again with a full pass when the server finds its report out of date", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockRejectedValue(new Error("index.html has a syntax error."));
    test.state.reportSkips = 1;
    await test.sender.run("ws");
    expect(test.reports).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(test.reports).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(test.reports).toHaveLength(2);
    test.sender.credentialsChanged();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(test.reports).toHaveLength(4);
    test.state.reportSkips = 0;
    test.owner.set("apps/trip", row("from-another-computer", "r0"));
    test.sender.filesChanged("ws", ["apps/trip/index.html"]);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() =>
      expect(test.reports.at(-1)?.apps).toEqual([
        {
          appRoot: "apps/trip",
          newest: { publicationId: "from-another-computer", ownerState: "current" },
        },
      ]),
    );
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it("drops a queued clear when sending turns back on before it runs", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockRejectedValue(new Error("index.html has a syntax error."));
    await test.sender.run("ws");
    let reached = () => {};
    const reading = new Promise<void>((resolve) => (reached = resolve));
    readSource.mockImplementationOnce(async (_source, options) => {
      reached();
      return new Promise((_resolve, reject) =>
        options.signal.addEventListener("abort", () => reject(options.signal.reason)),
      );
    });
    const held = test.sender.run("ws");
    await reading;
    test.sender.settingChanged(false);
    test.sender.settingChanged(true);
    await held;
    await test.sender.run("ws");
    expect(test.reports.map((report) => report.apps.length)).toEqual([1, 1]);
  });

  it("drops a pending clear when sending turns back on, even if the next pass can't run", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockRejectedValueOnce(new Error("index.html has a syntax error."));
    await test.sender.run("ws");
    test.sender.pulled("ws", true);
    test.state.reportFails = true;
    test.sender.settingChanged(false);
    test.state.onMain = false;
    test.sender.settingChanged(true);
    test.state.reportFails = false;
    await vi.advanceTimersByTimeAsync(10_000);
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(0);
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(0);
    expect(test.reports.map((report) => report.apps.length)).toEqual([1]);
  });

  it("reports nothing from a pass that scheduled another", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockImplementationOnce(async () => {
      test.sender.filesChanged("ws", ["apps/trip/index.html"]);
      throw new Error("index.html has a syntax error.");
    });
    await test.sender.run("ws");
    expect(test.reports).toEqual([]);
    test.sender.close("ws");
  });

  it("files the server's refusal of an app with outside calls", async () => {
    const test = harness({ files: html("apps/quotes"), revisions: { "apps/quotes": "r1" } });
    prepare.mockResolvedValueOnce(
      prepared("apps/quotes", "r1", { external: [{ host: "x.test" }] }),
    );
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([{ appRoot: "apps/quotes", reason: REFUSED }]);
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

  it("sends an app that messages its owner's agent without it, which stays on this computer", async () => {
    const test = harness({ files: html("apps/island"), revisions: { "apps/island": "r1" } });
    prepare.mockResolvedValueOnce(
      prepared("apps/island", "r1", { agent: true, workSummary: true }),
    );
    await test.sender.run("ws");
    expect(test.posts.map((post) => post.path)).toEqual(["/sync/ws/app-publications"]);
    expect(test.posts[0]!.body.candidate).toEqual({
      appRoot: "apps/island",
      sourceRevision: "r1",
      capabilities: [],
    });
    expect(test.sender.notSent("ws")).toEqual([]);
  });

  it("activates a Collection app the server holds pending", async () => {
    const test = harness({ files: html("apps/books"), revisions: { "apps/books": "r1" } });
    prepare.mockResolvedValueOnce(
      prepared("apps/books", "r1", { capabilities: [{ kind: "dataset" }] }),
    );
    await test.sender.run("ws");
    expect(test.posts.map((post) => post.path)).toEqual([
      "/sync/ws/app-publications",
      "/sync/ws/app-publications/p1/backend/activate",
    ]);
  });

  it("doesn't activate a version the publish reports as current", async () => {
    const test = harness({ files: html("apps/books"), revisions: { "apps/books": "r1" } });
    test.state.publishReportsCurrent = true;
    prepare.mockResolvedValueOnce(
      prepared("apps/books", "r1", { capabilities: [{ kind: "dataset" }] }),
    );
    await test.sender.run("ws");
    expect(test.posts.map((post) => post.path)).toEqual(["/sync/ws/app-publications"]);
  });

  it("starts a fresh pass instead of a Notice when another version got there first", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.refuseNextPublish = true;
    await test.sender.run("ws");
    expect(test.posts).toHaveLength(1);
    expect(test.sender.notSent("ws")).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("starts a fresh pass instead of a Notice when activation loses to a newer version", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/books"), revisions: { "apps/books": "r1" } });
    test.pending.set("apps/books", row("books-2", "r1"));
    test.state.refuseNextActivate = true;
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("stops a send in flight when the setting turns off", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockImplementationOnce(async (selection) => {
      test.state.enabled = false;
      test.sender.settingChanged(false);
      return prepared(selection.appRoot, "r1");
    });
    await test.sender.run("ws");
    expect(test.upload).not.toHaveBeenCalled();
    expect(test.posts).toEqual([]);
    expect(test.sender.notSent("ws")).toEqual([]);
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

  it("files no row when the server ends the session while the pass lists apps", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.signOutOnList = true;
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([]);
  });

  it("clears a failed app's row when the account changes, and checks it again", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockRejectedValueOnce(new Error("index.html has a syntax error."));
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toHaveLength(1);
    test.sender.credentialsChanged();
    expect(test.sender.notSent("ws")).toEqual([]);
    expect(test.changed).toHaveBeenCalledWith("ws");
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(test.posts).toHaveLength(1));
  });

  it("stops a send in flight when a version other than main becomes active", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockImplementationOnce(async (selection) => {
      test.state.onMain = false;
      test.sender.versionSwitched("ws");
      return prepared(selection.appRoot, "r1");
    });
    await test.sender.run("ws");
    expect(test.upload).not.toHaveBeenCalled();
    expect(test.posts).toEqual([]);
  });

  it("clears pending passes when the setting turns off or the workspace closes", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.sender.schedule("ws");
    test.sender.settingChanged(false);
    expect(vi.getTimerCount()).toBe(0);

    test.sender.settingChanged(true);
    prepare.mockRejectedValueOnce(new Error("index.html has a syntax error."));
    await test.sender.run("ws");
    test.sender.schedule("ws");
    test.sender.close("ws");
    expect(vi.getTimerCount()).toBe(0);
    expect(test.sender.notSent("ws")).toEqual([]);
  });

  it("doesn't upload a build when local edits arrived after the sync", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.synced = false;
    await test.sender.run("ws");
    expect(test.upload).not.toHaveBeenCalled();
    expect(test.posts).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("doesn't upload a build whose files changed during preparation", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    prepare.mockResolvedValueOnce(prepared("apps/trip", "r2"));
    await test.sender.run("ws");
    expect(test.upload).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("doesn't send a stale app over a newer one another computer sent, once it has pulled", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.owner.set("apps/trip", row("a-2", "r2"));
    test.sync
      .mockImplementationOnce(async () => true)
      .mockImplementationOnce(async () => {
        test.state.revisions["apps/trip"] = "r2";
        return true;
      });
    await test.sender.run("ws");
    expect(test.sync).toHaveBeenCalledTimes(2);
    expect(prepare).not.toHaveBeenCalled();
    expect(test.posts).toEqual([]);
  });

  it("checks an app again when a missing declared input outside its folder appears", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.sourcePaths["apps/trip"] = ["apps/trip/app.publish.json", "shared/theme.css"];
    test.state.readFails["apps/trip"] = "apps/trip/app.publish.json lists shared/theme.css.";
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toHaveLength(1);
    test.sender.filesChanged("ws", ["notes/today.md"]);
    expect(vi.getTimerCount()).toBe(0);
    test.sender.filesChanged("ws", ["shared/theme.css"]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("keeps watching known outside inputs while a pass rebuilds them", async () => {
    const test = harness({
      files: html("apps/trip"),
      revisions: { "apps/trip": "r1" },
      delayMs: 0,
    });
    test.state.sourcePaths["apps/trip"] = ["apps/trip/index.html", "shared/theme.css"];
    await test.sender.run("ws");
    let release = () => {};
    readSource.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ sourceRevision: "r1", sourcePaths: [] });
        }),
    );
    const rebuilding = test.sender.run("ws");
    await vi.waitFor(() => expect(readSource).toHaveBeenCalledTimes(2));
    test.sender.filesChanged("ws", ["shared/theme.css"]);
    release();
    await rebuilding;
    await vi.waitFor(() => expect(readSource).toHaveBeenCalledTimes(3));
  });

  it("activates a pending version with unchanged files instead of sending it again", async () => {
    const test = harness({ files: html("apps/books"), revisions: { "apps/books": "r1" } });
    test.owner.set("apps/books", row("books-1", "r0"));
    test.pending.set("apps/books", row("books-2", "r1"));
    await test.sender.run("ws");
    expect(prepare).not.toHaveBeenCalled();
    expect(test.posts.map((post) => post.path)).toEqual([
      "/sync/ws/app-publications/books-2/backend/activate",
    ]);
  });

  it("names the pending version as the one it expects when the files changed again", async () => {
    const test = harness({ files: html("apps/books"), revisions: { "apps/books": "r2" } });
    test.owner.set("apps/books", row("books-1", "r0"));
    test.pending.set("apps/books", row("books-2", "r1"));
    await test.sender.run("ws");
    expect(test.posts[0]!.body.expectedCurrentPublicationId).toBe("books-2");
  });

  it("checks an app again when a declared input outside its folder changes", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.sourcePaths["apps/trip"] = ["apps/trip/app.publish.json", "shared/theme.css"];
    await test.sender.run("ws");
    test.state.revisions["apps/trip"] = "r2";
    test.sender.filesChanged("ws", ["shared/theme.css"]);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(test.owner.get("apps/trip")?.sourceRevision).toBe("r2"));
  });

  it("re-sends untouched apps when the server marks them needsRefresh on current or pending heads, deduplicates failures, and retries after datasetsChanged", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/money"), revisions: { "apps/money": "r1" } });
    test.owner.set("apps/money", row("money-old", "r1", 1, true));
    await test.sender.run("ws");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(test.posts[0]).toMatchObject({
      path: "/sync/ws/app-publications",
      body: { expectedCurrentPublicationId: "money-old" },
    });
    expect(test.owner.get("apps/money")?.publicationId).not.toBe("money-old");

    test.posts.length = 0;
    prepare.mockClear();
    test.pending.set("apps/money", row("money-stale-pending", "r1", 1, true));
    await test.sender.run("ws");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(test.posts[0]).toMatchObject({
      path: "/sync/ws/app-publications",
      body: { expectedCurrentPublicationId: "money-stale-pending" },
    });

    test.posts.length = 0;
    prepare.mockClear();
    test.owner.set("apps/money", row("money-broken", "r1", 1, true));
    prepare.mockRejectedValueOnce(new Error("Collection operation removed."));
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([
      { appRoot: "apps/money", reason: "Collection operation removed." },
    ]);
    await test.sender.run("ws");
    expect(prepare).toHaveBeenCalledTimes(1);

    test.sender.datasetsChanged("ws");
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
    expect(test.sender.notSent("ws")).toEqual([]);
  });

  it("checks published apps on rate-limited idle pulls and bounds retries of failed stale sends", async () => {
    vi.useFakeTimers();
    const test = harness({ files: html("apps/money"), revisions: { "apps/money": "r1" } });
    test.owner.set("apps/money", row("money-1", "r1"));
    await test.sender.run("ws");
    expect(prepare).not.toHaveBeenCalled();

    test.owner.set("apps/money", row("money-1", "r1", 1, true));
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(prepare).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    expect(test.owner.get("apps/money")?.publicationId).not.toBe("money-1");

    prepare.mockClear();
    test.owner.set("apps/money", row("money-stale", "r1", 2, true));
    prepare.mockRejectedValue(new Error("Collection operation removed."));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(3));

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    test.sender.pulled("ws", false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(prepare).toHaveBeenCalledTimes(3);
  });
});
