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
  datasetCapabilities?: AppPublicationCandidate["capabilities"];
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

const list = (n: number, revision = "a", operations = 1) => ({
  kind: "dataset" as const,
  datasetId: `list-${n}`,
  name: `List ${n}`,
  revision: revision.charCodeAt(0) - 96,
  revisionSha256: revision.repeat(64),
  operationIds: Array.from({ length: operations }, (_, index) => `op-${index}`),
  operations: Array.from({ length: operations }, (_, index) => ({
    operationId: `op-${index}`,
    name: `read${index}`,
    access: "owner" as const,
    readOnly: true,
  })),
});
const approvalOf = (appRoot: string, sourceRevision: string, extra: object = {}) => ({
  publicationId: `${appRoot}@${sourceRevision}`,
  candidate: prepared(appRoot, sourceRevision, extra).candidate,
});

function harness(input: {
  files: string[];
  revisions: Record<string, string>;
  delayMs?: number;
  /** The server another computer of the same account also sends to. */
  server?: { owner: Map<string, Row>; pending: Map<string, Row> };
}) {
  const { owner, pending } = input.server ?? {
    owner: new Map<string, Row>(),
    pending: new Map<string, Row>(),
  };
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
    othersWrite: false,
    /** This computer's approvals. An app left out is approved at its present source, reaching nothing. */
    approvals: {} as Record<string, ReturnType<typeof approvalOf> | null>,
    /** What each app's source asks for. */
    asks: {} as Record<string, object>,
    keptRules: false,
    rulesUnread: false,
    /** The lists each app's saved source names now. */
    names: {} as Record<string, string[]>,
    onPublish: undefined as (() => void) | undefined,
    /** Runs while a request waits to be admitted. */
    onAdmit: undefined as (() => void) | undefined,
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
    const sent = {
      ...row(`p${next++}`, published.sourceRevision),
      datasetCapabilities: published.capabilities,
    };
    state.onPublish?.();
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
    return {
      sourceRevision: state.revisions[source.appRoot]!,
      sourcePaths: [],
      datasets: (state.names[source.appRoot] ?? ["list-1"]).map(
        (datasetId) => ({ datasetId }) as never,
      ),
    };
  });
  prepare.mockImplementation(async (selection) =>
    prepared(selection.appRoot, state.revisions[selection.appRoot]!, state.asks[selection.appRoot]),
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
    admitted: async () => {
      state.onAdmit?.();
      return state.enabled && state.onMain;
    },
    approval: async (_workspace, appRoot) =>
      appRoot in state.approvals
        ? state.approvals[appRoot]!
        : approvalOf(appRoot, state.revisions[appRoot]!),
    soleAuthor: async () => !state.othersWrite,
    keptRules: async (_workspace, held, next) => ({
      unread: state.rulesUnread ? ["List 1"] : [],
      kept: new Set(
        state.keptRules
          ? next.capabilities.flatMap((cap, index) =>
              cap.kind === "dataset"
                ? [
                    `${cap.datasetId}:${(held.capabilities[index] as typeof cap).revisionSha256}:${cap.revisionSha256}`,
                  ]
                : [],
            )
          : [],
      ),
    }),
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
    test.state.othersWrite = true;
    test.state.approvals["apps/trip"] = approvalOf("apps/trip", "r0");
    await test.sender.run("ws");
    expect(prepare).not.toHaveBeenCalled();
    expect(test.posts).toEqual([]);
    expect(test.sender.notSent("ws")).toEqual([
      { appRoot: "apps/trip", reason: expect.stringContaining("Someone else can edit this app.") },
    ]);

    // Approving it changes no file, so the next pass must ask again.
    test.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1");
    await test.sender.run("ws");
    expect(test.posts).toHaveLength(1);
    expect(test.sender.notSent("ws")).toEqual([]);

    // A later change by someone else waits too, and the phones keep the approved one.
    test.state.revisions["apps/trip"] = "r2";
    await test.sender.run("ws");
    expect(test.posts).toHaveLength(1);
    expect(test.sender.notSent("ws")).toHaveLength(1);
  });

  it("sends an app that reads the work summary without it, which stays on this computer", async () => {
    const test = harness({ files: html("apps/island"), revisions: { "apps/island": "r1" } });
    prepare.mockResolvedValueOnce(prepared("apps/island", "r1", { workSummary: true }));
    test.state.approvals["apps/island"] = approvalOf("apps/island", "r1", { workSummary: true });
    await test.sender.run("ws");
    expect(test.posts.map((post) => post.path)).toEqual(["/sync/ws/app-publications"]);
    expect(test.posts[0]!.body.candidate).toEqual({
      appRoot: "apps/island",
      sourceRevision: "r1",
      capabilities: [],
    });
    expect(test.sender.notSent("ws")).toEqual([]);
  });

  it("sends nothing an owner never approved here, and says so without calling it a failure", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.state.approvals["apps/trip"] = null;
    await test.sender.run("ws");
    expect(prepare).not.toHaveBeenCalled();
    expect(test.posts).toEqual([]);
    expect(test.sender.notSent("ws")).toEqual([
      { appRoot: "apps/trip", unapproved: true, reason: expect.stringContaining("Allow it here") },
    ]);
  });

  it("sends updates within the approval by themselves, and holds back one that asks for more", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    const approve = (revision: string, extra: object) => {
      test.state.approvals["apps/trip"] = approvalOf("apps/trip", revision, extra);
    };
    const save = async (revision: string, extra: object) => {
      test.state.revisions["apps/trip"] = revision;
      test.state.asks["apps/trip"] = extra;
      await test.sender.run("ws");
      return test.owner.get("apps/trip")?.sourceRevision;
    };
    approve("r1", { capabilities: [list(1)] });
    expect(await save("r1", { capabilities: [list(1)] })).toBe("r1");
    expect(await save("r2", { capabilities: [list(1)] })).toBe("r2");
    const uploads = test.upload.mock.calls.length;
    for (const more of [[list(1), list(2)], [list(1, "a", 2)]])
      expect(await save(`r3-${more.length}`, { capabilities: more })).toBe("r2");
    expect(test.upload).toHaveBeenCalledTimes(uploads);
    expect(test.sender.notSent("ws")).toEqual([
      { appRoot: "apps/trip", reason: expect.stringContaining('run "read1" in List 1') },
    ]);
    // It isn't built again until something it depends on changes.
    prepare.mockClear();
    await test.sender.run("ws");
    expect(prepare).not.toHaveBeenCalled();
    approve("r3-1", { capabilities: [list(1, "a", 2)] });
    await test.sender.run("ws");
    expect(test.owner.get("apps/trip")?.sourceRevision).toBe("r3-1");
    expect(test.sender.notSent("ws")).toEqual([]);
    expect(await save("r4", { capabilities: [] })).toBe("r4");
  });

  it("sends nothing once the approval ended while the app was built and uploaded", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.upload.mockImplementationOnce(async () => {
      test.state.approvals["apps/trip"] = null;
    });
    await test.sender.run("ws");
    expect(test.upload).toHaveBeenCalledOnce();
    expect(test.posts).toEqual([]);
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toMatchObject([{ appRoot: "apps/trip", unapproved: true }]);
  });

  it("sends the same source again once its owner approved it for a list's new rules", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    const allow = (publicationId: string, revision: string) => {
      test.state.approvals["apps/trip"] = {
        ...approvalOf("apps/trip", "r1", { capabilities: [list(1, revision)] }),
        publicationId,
      };
    };
    allow("first", "a");
    test.state.asks["apps/trip"] = { capabilities: [list(1, "a")] };
    await test.sender.run("ws");
    expect(test.owner.get("apps/trip")).toMatchObject({ publicationId: "p1" });

    // The list gained a field. The phone keeps what was approved until its owner approves the new rules.
    test.state.asks["apps/trip"] = { capabilities: [list(1, "b")] };
    test.sender.datasetsChanged("ws");
    await test.sender.run("ws");
    expect(test.owner.get("apps/trip")).toMatchObject({ publicationId: "p1" });
    allow("second", "b");
    await test.sender.run("ws");
    expect(test.owner.get("apps/trip")).toMatchObject({
      publicationId: "p2",
      datasetCapabilities: [{ revisionSha256: "b".repeat(64) }],
    });
    prepare.mockClear();
    await test.sender.run("ws");
    expect(prepare).not.toHaveBeenCalled();

    // A computer whose owner approved only the older rules leaves the newer version alone, with nothing to report.
    const other = harness({
      files: html("apps/trip"),
      revisions: { "apps/trip": "r1" },
      server: test,
    });
    other.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1", {
      capabilities: [list(1, "a")],
    });
    other.state.asks["apps/trip"] = { capabilities: [list(1, "b")] };
    await other.sender.run("ws");
    expect(prepare).not.toHaveBeenCalled();
    expect(other.sender.notSent("ws")).toEqual([]);
  });

  it("leaves an app unfinished when its approval ends between sending and finishing it", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    const allowed = { capabilities: [list(1)] };
    test.state.asks["apps/trip"] = allowed;
    test.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1", allowed);
    test.state.onPublish = () => {
      test.state.approvals["apps/trip"] = null;
    };
    await test.sender.run("ws");
    expect(test.posts.map(({ path }) => path)).toEqual(["/sync/ws/app-publications"]);
    expect(test.owner.size).toBe(0);
  });

  it.each(["the app", "the step that finishes it"])(
    "sends nothing more when its approval ends as the request for %s is admitted",
    async (step) => {
      const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
      const allowed = { capabilities: [list(1)] };
      test.state.asks["apps/trip"] = allowed;
      test.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1", allowed);
      const end = () => {
        test.state.approvals["apps/trip"] = null;
      };
      // The last check before a request comes after its admission, however that one went.
      const endOnNextAdmission = () => {
        test.state.onAdmit = () => {
          test.state.onAdmit = undefined;
          end();
        };
      };
      if (step === "the app") test.upload.mockImplementationOnce(async () => endOnNextAdmission());
      else test.state.onPublish = endOnNextAdmission;
      await test.sender.run("ws");
      expect(test.posts.map(({ path }) => path)).toEqual(
        step === "the app" ? [] : ["/sync/ws/app-publications"],
      );
      expect(test.owner.size).toBe(0);
    },
  );

  it("doesn't say the phone keeps a version when it never got one", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    const allowed = { capabilities: [list(1)] };
    test.state.asks["apps/trip"] = allowed;
    test.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1", allowed);
    test.state.onPublish = () => {
      test.state.approvals["apps/trip"] = null;
    };
    await test.sender.run("ws");
    expect(test.pending.size).toBe(1);
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([
      {
        appRoot: "apps/trip",
        reason: "Allow it here first, and dohc sends it to your phone.",
        unapproved: true,
      },
    ]);
  });

  it("has nothing to report when the phone has the app on the list that replaced this computer's", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.owner.set("apps/trip", {
      ...row("sent", "r1"),
      datasetCapabilities: [list(2)] as never,
    });
    test.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1", { capabilities: [list(1)] });
    test.state.asks["apps/trip"] = { capabilities: [list(2)] };
    test.state.names["apps/trip"] = ["list-2"];
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([]);
    expect(test.posts).toEqual([]);
    // Once approved here too, there is still nothing to send. A list the phone lacks is sent.
    test.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1", { capabilities: [list(2)] });
    await test.sender.run("ws");
    expect(test.posts).toEqual([]);
    test.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1", { capabilities: [list(3)] });
    test.state.asks["apps/trip"] = { capabilities: [list(3)] };
    test.state.names["apps/trip"] = ["list-3"];
    await test.sender.run("ws");
    expect(test.owner.get("apps/trip")).toMatchObject({
      datasetCapabilities: [{ datasetId: "list-3" }],
    });
  });

  it("says the rules couldn't be read, and tries again on the next pass", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.owner.set("apps/trip", row("sent", "r1", 1, true));
    test.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1", { capabilities: [list(1)] });
    test.state.asks["apps/trip"] = { capabilities: [list(1, "b")] };
    test.state.rulesUnread = true;
    await test.sender.run("ws");
    const [failure] = test.sender.notSent("ws");
    expect(failure!.reason).toContain("couldn't read the rules of List 1");
    expect(failure!.reason).not.toContain("approved");
    test.state.rulesUnread = false;
    test.state.keptRules = true;
    await test.sender.run("ws");
    expect(test.owner.get("apps/trip")).toMatchObject({ publicationId: "p1" });
    expect(test.sender.notSent("ws")).toEqual([]);
  });

  it("says when an app the phone already has stops updating because it isn't approved here", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r2" } });
    test.owner.set("apps/trip", row("sent", "r1"));
    test.state.approvals["apps/trip"] = null;
    await test.sender.run("ws");
    expect(test.sender.notSent("ws")).toEqual([
      { appRoot: "apps/trip", reason: expect.stringContaining("keeps the version it has") },
    ]);
  });

  it("stays within the approval when a list's changed rules refresh a sent app", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.owner.set("apps/trip", row("sent", "r1", 1, true));
    test.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1", { capabilities: [list(1)] });
    test.state.asks["apps/trip"] = { capabilities: [list(1, "b")] };
    await test.sender.run("ws");
    expect(test.posts).toEqual([]);
    expect(test.sender.notSent("ws")[0]!.reason).toContain("use the changed rules of List 1");
    test.state.keptRules = true;
    test.sender.datasetsChanged("ws");
    await test.sender.run("ws");
    expect(test.owner.get("apps/trip")).toMatchObject({ publicationId: "p1" });
  });

  it("compares an app another send left unfinished before it finishes it", async () => {
    const test = harness({ files: html("apps/trip"), revisions: { "apps/trip": "r1" } });
    test.pending.set("apps/trip", row("left", "r1"));
    test.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1");
    test.state.asks["apps/trip"] = { capabilities: [list(1)] };
    await test.sender.run("ws");
    expect(test.posts).toEqual([]);
    expect(test.owner.size).toBe(0);
  });

  it("gives a second computer no way around the first one's approval", async () => {
    const files = html("apps/trip");
    const first = harness({ files, revisions: { "apps/trip": "r1" } });
    const second = harness({ files, revisions: { "apps/trip": "r1" }, server: first });
    second.state.approvals["apps/trip"] = null;
    first.state.approvals["apps/trip"] = approvalOf("apps/trip", "r1", { capabilities: [list(1)] });
    const both = async (revision: string, extra: object) => {
      for (const { state } of [second, first]) {
        state.revisions["apps/trip"] = revision;
        state.asks["apps/trip"] = extra;
      }
      // The mocked build answers for the computer that runs, so each pass sets its own source.
      for (const computer of [second, first]) await computer.sender.run("ws");
      return first.owner.get("apps/trip")?.sourceRevision;
    };
    expect(await both("r1", { capabilities: [list(1)] })).toBe("r1");
    expect(second.posts).toEqual([]);
    // Saved on either computer, the wider source reaches no phone from either one.
    expect(await both("r2", { capabilities: [list(1), list(2)] })).toBe("r1");
    first.state.approvals["apps/trip"] = approvalOf("apps/trip", "r2", {
      capabilities: [list(1), list(2)],
    });
    await first.sender.run("ws");
    await second.sender.run("ws");
    expect(first.owner.get("apps/trip")?.sourceRevision).toBe("r2");
    expect(second.posts).toEqual([]);
    expect(second.sender.notSent("ws")).toEqual([]);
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
