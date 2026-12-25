import { expect, it, vi } from "vitest";
import type { OrdinarySyncMethodResultMap } from "@dohc/workspace-engine-client/relay-wire";
import type { EngineClient } from "@dohc/workspace-engine-client/daemon";
import { ServiceOrdinaryReplication } from "./serviceOrdinaryReplication.js";

const attachment = () => ({
  relay: { baseUrl: "https://relay.example", bearerToken: "owner-credential" },
  identity: {
    kind: "join" as const,
    replicationEpoch: "actual-epoch",
    streamIdentity: "actual-stream",
  },
  maxPagesPerPull: 2,
});
const page = (nextCursor = 1, hasMore = false) =>
  ({
    status: "complete",
    nextCursor,
    hasMore,
    holdsWork: false,
    pendingCursor: { kind: "relay", token: `issued-${nextCursor}` },
    fetched: 1,
    applied: 1,
    refused: 0,
    skipped: 0,
    conflictsOpened: 0,
    changedPaths: [{ versionId: "main", path: "work.md", operation: "write", contentKind: "text" }],
    refusals: [],
    sharingDeclined: [],
  }) satisfies OrdinarySyncMethodResultMap["sync.applyPull"];
function fixture(config = attachment()) {
  const abort = new AbortController();
  const sendRequest = vi.fn(async (request: Parameters<EngineClient["sendRequest"]>[0]) => {
    const result =
      request.method === "sync.adoptJoinIdentity"
        ? { adopted: true }
        : request.method === "sync.claim"
          ? { claimed: true }
          : request.method === "sync.fetchPull"
            ? { pageToken: "fetched-1" }
            : request.method === "sync.materializePendingCursor"
              ? { materialized: true }
              : request.method === "sync.commitCursor"
                ? { committed: true, sharingDeclined: [] }
                : request.method === "sync.push"
                  ? {
                      status: "complete",
                      pushed: 1,
                      hasMore: false,
                      sharingDeclined: [],
                      ownerAdmissionPending: [],
                    }
                  : page();
    return { result };
  });
  let requestId = 0;
  const assertCurrent = vi.fn();
  const driver = new ServiceOrdinaryReplication(
    {
      client: { sendRequest } as unknown as Pick<EngineClient, "sendRequest">,
      workspace: "actual-open-handle",
      workspaceId: "workspace",
      nextRequestId: () => ++requestId,
      deadlineMs: 1000,
      signal: abort.signal,
      assertCurrent,
    },
    config,
  );
  return {
    driver,
    sendRequest,
    abort,
    assertCurrent,
    methods: () => sendRequest.mock.calls.map(([request]) => request.method),
  };
}

it("reports pending owner admission and retries publication without changing retained work", async () => {
  const f = fixture(),
    original = f.sendRequest.getMockImplementation()!;
  const pending = [
    {
      workspaceId: "workspace",
      originId: "owner",
      originSeq: 2,
      versionId: "main",
      objectId: "object",
      path: "private.md",
    },
  ];
  f.sendRequest.mockImplementation(async (request) =>
    request.method === "sync.push"
      ? ({
          result: {
            status: "complete",
            pushed: 0,
            hasMore: false,
            sharingDeclined: [],
            ownerAdmissionPending: pending,
          },
        } as never)
      : original(request),
  );
  await expect(f.driver.push()).rejects.toThrow(
    "Ordinary publication is waiting for owner admission.",
  );
  expect(pending).toEqual([
    {
      workspaceId: "workspace",
      originId: "owner",
      originSeq: 2,
      versionId: "main",
      objectId: "object",
      path: "private.md",
    },
  ]);
  f.sendRequest.mockImplementation(original);
  expect(await f.driver.push()).toMatchObject({ pushed: 1, hasMore: false });
  expect(f.methods()).toEqual(["sync.adoptJoinIdentity", "sync.push", "sync.push"]);
});

it("commits only after materialization and forwards the issued cursor without synthesis", async () => {
  const f = fixture();
  let finish!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const original = f.sendRequest.getMockImplementation()!;
  f.sendRequest.mockImplementation(async (request) => {
    if (request.method === "sync.materializePendingCursor") {
      entered();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    }
    return original(request);
  });
  const pending = f.driver.pull();
  await started;
  expect(f.methods()).toEqual([
    "sync.adoptJoinIdentity",
    "sync.fetchPull",
    "sync.applyPull",
    "sync.materializePendingCursor",
  ]);
  expect(f.sendRequest.mock.calls[0]![0]).toMatchObject({
    workspace: "actual-open-handle",
    params: {
      workspaceId: "workspace",
      replicationEpoch: "actual-epoch",
      streamIdentity: "actual-stream",
    },
  });
  finish();
  expect(await pending).toMatchObject({ nextCursor: 1, hasMore: false });
  expect(f.sendRequest.mock.calls[3]![0].params).toEqual({
    workspaceId: "workspace",
    pendingCursor: { kind: "relay", token: "issued-1" },
  });
  expect(JSON.stringify(f.sendRequest.mock.calls)).not.toContain("owner-credential");
});

it("fetches again while large files are arriving, without using up a page", async () => {
  const f = fixture(),
    original = f.sendRequest.getMockImplementation()!;
  let stages = 0;
  f.sendRequest.mockImplementation(async (request) =>
    request.method === "sync.fetchPull" && ++stages <= 5
      ? ({ result: { filesArriving: true } } as never)
      : original(request),
  );
  expect(await f.driver.pull()).toMatchObject({ nextCursor: 1, hasMore: false });
  expect(f.methods().filter((method) => method === "sync.fetchPull")).toHaveLength(6);
  expect(f.methods().filter((method) => method === "sync.applyPull")).toHaveLength(1);
});

it("pushes again while a large file is on its way, without using up a page", async () => {
  const f = fixture(),
    original = f.sendRequest.getMockImplementation()!;
  let stages = 0;
  f.sendRequest.mockImplementation(async (request) =>
    request.method === "sync.push" && ++stages % 6 !== 0
      ? ({ result: { fileSending: true } } as never)
      : original(request),
  );
  expect(await f.driver.push()).toMatchObject({ pushed: 1, hasMore: false });
  expect(await f.driver.publish()).toEqual({ pushed: 1, hasMore: false });
  expect(f.methods().filter((method) => method === "sync.push")).toHaveLength(12);
});

it("leaves failed native materialization uncommitted and retries the page", async () => {
  const f = fixture(),
    original = f.sendRequest.getMockImplementation()!;
  let fail = true;
  f.sendRequest.mockImplementation(async (request) => {
    if (request.method === "sync.materializePendingCursor" && fail)
      throw new Error("disk write failed");
    return original(request);
  });
  await expect(f.driver.pull()).rejects.toThrow("disk write failed");
  expect(f.methods()).not.toContain("sync.commitCursor");
  fail = false;
  await f.driver.pull();
  expect(f.methods().filter((method) => method === "sync.commitCursor")).toHaveLength(1);
});

it("does not retry authorization failures or start publication", async () => {
  const f = fixture();
  f.sendRequest.mockRejectedValue(new Error("Relay authorization failed."));
  await expect(f.driver.pull()).rejects.toThrow("authorization failed");
  expect(f.methods()).toEqual(["sync.adoptJoinIdentity"]);
});
