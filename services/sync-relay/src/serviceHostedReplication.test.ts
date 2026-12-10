import { describe, expect, it, vi } from "vitest";
import { EngineRequestError, type EngineClient } from "@dohc/workspace-engine-client/daemon";
import {
  hostedWindowCovers,
  type HostedSyncMethodResultMap,
} from "@dohc/workspace-engine-client/relay-wire";
import {
  parseServiceHostedReplicationConfig,
  ServiceHostedReplication,
  type ServiceHostedPullPage,
} from "./serviceHostedReplication.js";
import { ServerLogError } from "./serverLogWords.js";

const attachment = (maxPagesPerPull = 3) => ({
  relay: { baseUrl: "https://relay.example", bearerToken: "service-credential" },
  identity: { replicationEpoch: "actual-epoch", streamIdentity: "actual-stream" },
  maxPagesPerPull,
});
let issued = 0;
const pass = (patch: Partial<HostedSyncMethodResultMap["sync.pullHosted"]> = {}) => ({
  fetched: 1,
  applied: 1,
  refused: 0,
  skipped: 0,
  conflictsOpened: 0,
  hasMore: false,
  pendingCursor: { kind: "hosted" as const, token: `issued-${++issued}` },
  changedPaths: [
    {
      versionId: "main",
      path: "docs/a.md",
      operation: "write" as const,
      contentKind: "text" as const,
    },
  ],
  changedPathsOmitted: 0,
  refusals: [],
  refusalsOmitted: 0,
  sharingDeclined: [],
  sharingDeclinedOmitted: 0,
  held: [],
  heldThrough: null,
  newlyHeld: [],
  newlyHeldOmitted: 0,
  departed: [],
  departedThrough: null,
  ...patch,
});
const commit = (patch: Partial<HostedSyncMethodResultMap["sync.commitCursor"]> = {}) => ({
  committed: true,
  hasMore: false,
  retirement: null,
  departed: [],
  departedThrough: null,
  sharingDeclined: [],
  ...patch,
});
const says = (page: ServiceHostedPullPage, objectId: string) =>
  hostedWindowCovers(page.departed.window, objectId)
    ? page.departed.listed.includes(objectId)
    : undefined;
const diverged = () =>
  new EngineRequestError(1, {
    code: "INVALID_PARAMS",
    message: "relay-origin-diverged",
    retry: "no",
  });

function fixture(config = attachment()) {
  const abort = new AbortController();
  const answers: Record<string, () => unknown> = {
    "sync.createHostedReplica": () => ({ hosted: true }),
    "sync.pullHosted": () => pass(),
    "sync.materializePendingCursor": () => ({ materialized: true }),
    "sync.commitCursor": () => commit(),
    "sync.push": () => ({
      status: "complete",
      pushed: 1,
      hasMore: false,
      sharingDeclined: [],
      ownerAdmissionPending: [],
    }),
  };
  const sendRequest = vi.fn(async (request: Parameters<EngineClient["sendRequest"]>[0]) => ({
    result: await answers[request.method]!(),
  }));
  let requestId = 0;
  const driver = new ServiceHostedReplication(
    {
      client: { sendRequest } as unknown as Pick<EngineClient, "sendRequest">,
      workspace: "actual-open-handle",
      workspaceId: "workspace",
      nextRequestId: () => ++requestId,
      deadlineMs: 1000,
      signal: abort.signal,
      assertCurrent: () => {},
    },
    config,
  );
  return {
    driver,
    sendRequest,
    answers,
    abort,
    methods: () => sendRequest.mock.calls.map(([request]) => request.method),
  };
}

describe("hosted attachment", () => {
  it.each([
    { relay: { baseUrl: "http://relay.example", bearerToken: "secret-bearer" } },
    { relay: { baseUrl: "https://relay.example", bearerToken: "secret-bearer\n" } },
    { identity: { replicationEpoch: "actual-epoch" } },
    {
      identity: { kind: "join", replicationEpoch: "actual-epoch", streamIdentity: "actual-stream" },
    },
    { identity: { replicationEpoch: "", streamIdentity: "actual-stream" } },
    { maxPagesPerPull: 0 },
  ])("rejects malformed configuration without echoing credentials: %j", (patch) => {
    expect(() => parseServiceHostedReplicationConfig({ ...attachment(), ...patch })).toThrow();
    try {
      parseServiceHostedReplicationConfig({ ...attachment(), ...patch });
    } catch (error) {
      expect(String(error)).not.toContain("secret-bearer");
    }
  });
});

it("creates the hosted replica once under its identity, then commits each pass only after materializing it", async () => {
  const f = fixture();
  expect(await f.driver.pull()).toMatchObject({
    hasMore: false,
    pages: [{ committed: true, changedPaths: ["docs/a.md"] }],
  });
  await f.driver.pull();
  expect(f.methods()).toEqual([
    "sync.createHostedReplica",
    "sync.pullHosted",
    "sync.materializePendingCursor",
    "sync.commitCursor",
    "sync.pullHosted",
    "sync.materializePendingCursor",
    "sync.commitCursor",
  ]);
  const [create, , materialize, committed] = f.sendRequest.mock.calls.map(([request]) => request);
  expect(create).toMatchObject({
    workspace: "actual-open-handle",
    params: {
      workspaceId: "workspace",
      replicationEpoch: "actual-epoch",
      streamIdentity: "actual-stream",
    },
  });
  expect(materialize!.params).toEqual(committed!.params);
  expect(committed!.params).toEqual({
    workspaceId: "workspace",
    pendingCursor: { kind: "hosted", token: expect.stringMatching(/^issued-/) },
  });
  expect(JSON.stringify(f.sendRequest.mock.calls)).not.toContain("service-credential");
});

it("tells the caller of a commit that stands before the retirement after it fails, and retries it on the next pull", async () => {
  const f = fixture(),
    commits = [
      commit({
        retirement: {
          code: "INTERNAL",
          message: "hosted-file-unexpected: docs/a.md holds bytes other than its document's head",
          retry: "no",
        },
      }),
      commit(),
    ];
  f.answers["sync.commitCursor"] = () => commits.shift();
  const heard = vi.fn();
  // It names the engine's code word, never the path, so the server log never shows the file.
  await expect(f.driver.pull(undefined, heard)).rejects.toThrow(
    new ServerLogError(
      "Hosted retirement failed: hosted-file-unexpected (code INTERNAL, method sync.commitCursor)",
    ),
  );
  expect(heard).toHaveBeenCalledWith(expect.objectContaining({ committed: true }));
  expect(await f.driver.pull()).toMatchObject({ hasMore: false });
});

it("keeps each departed document the engine still holds until a reply that read them drops it", async () => {
  const f = fixture();
  expect(f.driver.departedNone).toBe(false);
  const passes = [
    pass({ pendingCursor: null, departed: ["doc-b"] }),
    pass({ departed: ["doc-b"] }),
    pass({ departed: ["doc-b"] }),
    pass(),
  ];
  const failed = {
    code: "INTERNAL",
    message: "hosted-file-unexpected: docs/b.md holds bytes other than its document's head",
    retry: "no",
  };
  const commits = [
    commit({ hasMore: true, retirement: failed, departed: ["doc-b"] }),
    commit({ hasMore: true, departed: null }),
    commit(),
  ];
  f.answers["sync.pullHosted"] = () => passes.shift();
  f.answers["sync.commitCursor"] = () => commits.shift();
  const seen: Array<boolean | undefined> = [];
  const record = (page: ServiceHostedPullPage) => seen.push(says(page, "doc-b"));
  await expect(f.driver.pull(undefined, record)).rejects.toThrow(
    "Hosted retirement failed: hosted-file-unexpected (code INTERNAL, method sync.commitCursor)",
  );
  await f.driver.pull(undefined, record);
  expect(seen).toEqual([true, true, true, false]);
  expect(f.driver.departedNone).toBe(true);
});

it("leaves a pass uncommitted when a reply is lost, and the next pull carries on", async () => {
  for (const lost of ["sync.materializePendingCursor", "sync.commitCursor"]) {
    const f = fixture(),
      original = f.answers[lost]!;
    f.answers[lost] = () => {
      f.answers[lost] = original;
      throw new Error("the engine stopped answering");
    };
    const heard = vi.fn();
    await expect(f.driver.pull(undefined, heard)).rejects.toThrow("stopped answering");
    expect(heard).not.toHaveBeenCalled();
    if (lost === "sync.materializePendingCursor")
      expect(f.methods()).not.toContain("sync.commitCursor");
    expect(await f.driver.pull()).toMatchObject({ hasMore: false, pages: [{ committed: true }] });
  }
});

it("runs nothing after the relay reports a diverged origin", async () => {
  for (const method of ["sync.pullHosted", "sync.push"]) {
    const f = fixture();
    f.answers[method] = () => {
      throw diverged();
    };
    await expect(method === "sync.push" ? f.driver.push() : f.driver.pull()).rejects.toThrow(
      "relay-origin-diverged",
    );
    expect(f.driver.diverged).toBe(true);
    const sent = f.sendRequest.mock.calls.length;
    await expect(f.driver.pull()).rejects.toThrow("origin diverged");
    await expect(f.driver.publish()).rejects.toThrow("origin diverged");
    expect(f.sendRequest.mock.calls).toHaveLength(sent);
  }
});

it("holds each note's History save on its own, keeps publishing the others, and remembers since when each is held", async () => {
  vi.useFakeTimers({ now: 1_000 });
  try {
    const f = fixture(),
      held = (objectId: string) => ({
        workspaceId: "workspace",
        originId: `service-host:host/${objectId}`,
        originSeq: 9,
        versionId: "main",
        objectId,
        path: `docs/${objectId}.md`,
        historyHeld: { limitBytes: 10 },
      });
    const answer =
      (pushed: number, hasMore: boolean, ...objectIds: string[]) =>
      () => ({
        status: "complete",
        pushed,
        hasMore,
        sharingDeclined: [],
        ownerAdmissionPending: objectIds.map(held),
      });
    f.answers["sync.push"] = answer(2, true);
    await f.driver.push();
    expect(f.driver.historyKnown).toBe(false);
    f.answers["sync.push"] = answer(0, false, "a");
    expect(await f.driver.push()).toEqual({ pushed: 0, hasMore: false, sharingDeclined: [] });
    expect(f.driver.pushedAll).toBe(false);
    expect(f.driver.historyKnown).toBe(true);
    expect([...f.driver.historyHeld.values()]).toEqual([
      { objectId: "a", since: 1_000, limitBytes: 10 },
    ]);
    vi.setSystemTime(5_000);
    const pages = [answer(2, true, "a"), answer(1, false, "a")];
    f.answers["sync.push"] = () => pages.shift()!();
    expect(await f.driver.publish()).toEqual({ pushed: 3, hasMore: false });
    expect(f.driver.historyHeld.get("a")?.since).toBe(1_000);
    f.answers["sync.push"] = answer(1, true, "b");
    await f.driver.push();
    expect([...f.driver.historyHeld.keys()].sort()).toEqual(["a", "b"]);
    expect(f.driver.historyHeld.get("b")?.since).toBe(5_000);
    f.answers["sync.push"] = answer(1, false, "b");
    await f.driver.push();
    expect([...f.driver.historyHeld.keys()]).toEqual(["b"]);
    f.answers["sync.push"] = answer(1, false);
    await f.driver.push();
    expect(f.driver.historyHeld.size).toBe(0);
    expect(f.driver.historyKnown).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
