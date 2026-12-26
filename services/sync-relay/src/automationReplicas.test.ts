import { DiscussionActivityHub } from "./discussionActivity";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatsLiveAdapter, type JsonValue, type Request } from "@dohc/workspace-engine-client";
import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import { ChatsLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { phoneWriteIds, publicationStages, type WriteCommand } from "./accountChatWrites";
import {
  authorizeAutomationReplication,
  deriveAutomationReplicaBearer,
} from "./automationReplicaCredential";
import { startAutomationReplicas } from "./automationReplicas";
import { createServiceHostReplication } from "./serviceHostReplication";
import { deriveServiceHostBearer } from "./serviceHostCredential";
import type { SyncRelayStorage } from "./storage";
import {
  AUTOMATION_WORKSPACE_LEAVE_AFTER_MS,
  type CopyReason,
} from "./storage/automationWorkspaces";
import type { PublicationCommand } from "./operationPublication";
import { closeTestStorages, inspectDatabase, storagePath, testStorage } from "./testing";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("@dohc/workspace-engine-client/daemon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@dohc/workspace-engine-client/daemon")>()),
  createEngineClient: spawn,
}));
const stuck = vi.hoisted(() => ({ path: null as string | null, renamed: false, partly: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { join: joinPath } = await import("node:path");
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      const target = String(args[0]);
      if (
        stuck.path !== null &&
        (target === stuck.path || (stuck.renamed && target.startsWith(`${stuck.path}.discarded-`)))
      ) {
        if (stuck.partly) await actual.rm(joinPath(target, "settled"), { force: true });
        throw Object.assign(new Error("the folder is busy"), { code: "EBUSY" });
      }
      return await actual.rm(...args);
    },
  };
});

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  let failure: { error: unknown } | undefined;
  for (const close of cleanup.splice(0).reverse()) {
    try {
      await close();
    } catch (error) {
      failure ??= { error };
    }
  }
  spawn.mockReset();
  try {
    await closeTestStorages();
  } catch (error) {
    failure ??= { error };
  }
  if (failure) throw failure.error;
});

const WORKSPACE = "workspace-trip";
const key = new Uint8Array(32).fill(7),
  namespace = "automation-replica-test";

const automation = (ids: readonly string[]) =>
  new Map(ids.map((id) => [id, ["automation"] as const]));
async function relay() {
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId: WORKSPACE, ownerUserId: "owner", createdAtMs: 1 });
  storage.claimWorkspaceIdentity({
    workspaceId: WORKSPACE,
    replicationEpoch: "epoch-1",
    streamIdentity: "stream-1",
  });
  const raw = inspectDatabase(storagePath(storage));
  const log = (seq: number) =>
    raw
      .prepare(
        "INSERT INTO sync_relay_log (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms) VALUES (?, 'desk', ?, 'moment.append', '{}', 1)",
      )
      .run(WORKSPACE, seq);
  return { storage, raw, log };
}

function acceptedPress(
  raw: ReturnType<typeof inspectDatabase>,
  hostPressId: string,
  acceptedBy: string,
) {
  raw
    .prepare(
      `INSERT INTO sync_relay_automation_presses (host_press_id, workspace_id, share_id, grant_id, grant_generation, press_id, user_id,
       automation_id, collection_path, definition_hash, record_id, state, accepted_by, outcome, error, created_at_ms, updated_at_ms)
     VALUES (?, ?, 'share', 'grant', 1, ?, 'ana', 'collection:Tasks#pay', 'Tasks', '0123456789abcdef', 'r1', 'accepted', ?, NULL, NULL, 1, 1)`,
    )
    .run(hostPressId, WORKSPACE, hostPressId, acceptedBy);
}
const pressState = (raw: ReturnType<typeof inspectDatabase>, hostPressId: string) =>
  raw
    .prepare("SELECT state, outcome FROM sync_relay_automation_presses WHERE host_press_id = ?")
    .get(hostPressId);

describe("the workspaces this server keeps a replica of", () => {
  it("joins once per identity, and a changed identity starts a new incarnation that ends the presses the server took", async () => {
    const { storage, raw } = await relay();
    const first = storage.joinAutomationWorkspace({
      workspaceId: WORKSPACE,
      nowMs: 10,
      reasons: ["automation"],
    })!;
    expect(first).toMatchObject({
      ownerUserId: "owner",
      replicationEpoch: "epoch-1",
      streamIdentity: "stream-1",
      incarnation: 1,
      startedAtMs: 10,
    });
    expect(
      storage.joinAutomationWorkspace({
        workspaceId: WORKSPACE,
        nowMs: 20,
        reasons: ["automation"],
      }),
    ).toEqual(first);

    acceptedPress(raw, "taken-here", "server");
    acceptedPress(raw, "taken-there", "laptop");
    storage.rotateWorkspaceIdentity({
      workspaceId: WORKSPACE,
      ownerUserId: "owner",
      replicationEpoch: "epoch-2",
      streamIdentity: "stream-2",
      rotatedAtMs: 30,
    });
    expect(
      storage.currentAutomationWorkspace(WORKSPACE),
      "the old replica's credential stops",
    ).toBeNull();
    const second = storage.joinAutomationWorkspace({
      workspaceId: WORKSPACE,
      nowMs: 40,
      reasons: ["automation"],
    })!;
    expect(second).toMatchObject({ replicationEpoch: "epoch-2", incarnation: 2, startedAtMs: 40 });
    expect(second.credentialNonce).not.toBe(first.credentialNonce);
    expect(pressState(raw, "taken-here")).toEqual({ state: "settled", outcome: "ended" });
    expect(pressState(raw, "taken-there")).toEqual({ state: "accepted", outcome: null });
    expect(
      storage.joinAutomationWorkspace({
        workspaceId: "unknown",
        nowMs: 1,
        reasons: ["automation"],
      }),
    ).toBeNull();
  });
});

describe("the automation replica's credential", () => {
  it("replicates only its own workspace, as its owner, while the replica is current", async () => {
    const { storage } = await relay();
    const row = storage.joinAutomationWorkspace({
      workspaceId: WORKSPACE,
      nowMs: 0,
      reasons: ["automation"],
    })!;
    const bearer = deriveAutomationReplicaBearer(row, { key, namespace });
    expect(bearer).toMatch(/^dohc-automation-v1\./u);
    const authorize = (input: {
      workspaceId?: string;
      bearer?: string;
      pathname?: string;
      method?: string;
    }) =>
      authorizeAutomationReplication(storage, {
        key,
        namespace,
        workspaceId: WORKSPACE,
        bearer,
        method: "GET",
        pathname: `/sync/${WORKSPACE}/bootstrap`,
        ...input,
      });
    expect(authorize({})).toBe("owner");
    expect(authorize({ pathname: `/sync/${WORKSPACE}/log`, method: "POST" }), "a push").toBe(
      "owner",
    );
    expect(authorize({ pathname: `/sync/${WORKSPACE}/live-host` }), "not replication").toBeNull();
    expect(authorize({ pathname: "/sync/workspaces" })).toBeNull();
    expect(authorize({ workspaceId: "other", pathname: "/sync/other/bootstrap" })).toBeNull();
    expect(
      authorize({
        bearer: deriveAutomationReplicaBearer(row, { key: new Uint8Array(32).fill(8), namespace }),
      }),
    ).toBeNull();
    expect(
      authorize({
        bearer: deriveAutomationReplicaBearer({ ...row, incarnation: 2 }, { key, namespace }),
      }),
    ).toBeNull();
    const service = deriveServiceHostBearer(row, { key, namespace });
    expect(authorize({ bearer: service })).toBeNull();

    const handler = createServiceHostReplication({
      activity: new DiscussionActivityHub(),
      storage,
      prefix: "dohc-automation-v1.",
      authorize: (input) => authorizeAutomationReplication(storage, { key, namespace, ...input }),
    });
    const get = (path: string, token = bearer) =>
      handler(
        new Request(`https://relay.test${path}`, { headers: { authorization: `Bearer ${token}` } }),
      );
    expect((await get(`/sync/${WORKSPACE}/bootstrap`)).status).toBe(200);
    expect((await get("/sync/workspaces")).status).toBe(404);
    // A push checks the credential again inside its write.
    const push = await handler(
      new Request(`https://relay.test/sync/${WORKSPACE}/log`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          replicationEpoch: "epoch-1",
          streamIdentity: "stream-1",
          originId: "server-replica",
          ops: [
            {
              originSeq: 0,
              opKind: "moment.append",
              recordedAtMs: 10,
              payload: { operation: "write" },
            },
          ],
        }),
      }),
    );
    expect(push.status, await push.clone().text()).toBe(200);
    expect(await push.json()).toMatchObject({ inserted: 1 });
    let originSeq = 1;
    for (const author of [
      { kind: "human", humanId: "recipient", humanName: "Recipient" },
      { kind: "link", publicPrincipalId: "public-link", label: "Link editor" },
      { kind: "unattributed", humanId: "recipient" },
    ]) {
      const refused = await handler(
        new Request(`https://relay.test/sync/${WORKSPACE}/log`, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify({
            replicationEpoch: "epoch-1",
            streamIdentity: "stream-1",
            originId: "server-replica",
            ops: [
              {
                originSeq,
                opKind: "moment.append",
                recordedAtMs: 10,
                payload: { momentId: `moment-ydoc-${"a".repeat(64)}`, authors: [author] },
              },
            ],
          }),
        }),
      );
      expect(refused.status).toBe(200);
      expect(await refused.json()).toMatchObject({
        accepted: 1,
        inserted: 1,
        settlementRefusals: [
          { originSeq, settlementId: "unavailable", reason: "authorship-mismatch" },
        ],
      });
      const stored = storage.fetchLogCoordinate({
        workspaceId: WORKSPACE,
        originId: "server-replica",
        originSeq,
      })!;
      expect(stored.settlementAdmission).toMatchObject({ status: "refused" });
      expect(stored.admittedAuthorSnapshot).toBeUndefined();
      expect(JSON.parse(stored.payloadJson).authors).toBeUndefined();
      originSeq++;
    }
    const later = await handler(
      new Request(`https://relay.test/sync/${WORKSPACE}/log`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          replicationEpoch: "epoch-1",
          streamIdentity: "stream-1",
          originId: "server-replica",
          ops: [
            {
              originSeq,
              opKind: "moment.append",
              recordedAtMs: 11,
              payload: { operation: "write" },
            },
          ],
        }),
      }),
    );
    expect(later.status).toBe(200);
    expect(await later.json()).toMatchObject({
      accepted: 1,
      inserted: 1,
      currentMaxOriginSeq: originSeq,
    });
    storage.unwantAutomationWorkspace({ workspaceId: WORKSPACE, nowMs: 0 });
    expect(authorize({}), "a read").toBe("owner");
    expect(authorize({ pathname: `/sync/${WORKSPACE}/log`, method: "POST" }), "a push").toBeNull();
    expect(
      authorize({ pathname: `/sync/${WORKSPACE}/blobs/${"a".repeat(64)}`, method: "PUT" }),
      "a blob",
    ).toBeNull();
    storage.unwantAutomationWorkspace({
      workspaceId: WORKSPACE,
      nowMs: AUTOMATION_WORKSPACE_LEAVE_AFTER_MS,
    });
    expect((await get(`/sync/${WORKSPACE}/bootstrap`)).status, "left").toBe(404);
  });
});

describe("the automation replicas", () => {
  type Sent = { method: string; params: Record<string, unknown>; workspace?: string };

  function fakeEngine() {
    const sent: Sent[] = [];
    let failPush: boolean | Error = false;
    let failingWorkspace: string | undefined;
    // What the engine answers for the phone's writes' receipts, by stage key. A key it doesn't hold is absent.
    let receipts: Map<string, unknown> | Error | (() => Promise<Map<string, unknown>>) = new Map();
    // Handles opened without a relay, as a read of a closed copy's folder opens them, and how many of their closes fail next.
    const folderHandles: string[] = [];
    let failFolderCloses = 0;
    const chats = new ChatsLoopbackEngine();
    // Where the copy's folder holds each file, by object, and where a pull puts them next.
    const filePaths = new Map<string, string>();
    let pulledPaths: Map<string, string> | null = null;
    // Pull pages the relay holds for the copy beyond the one every pull answers, and the cursor each page moves to.
    let holdsWork = false;
    let appliedByPull = 0;
    let pullPages = 0;
    let pullCursor = 0;
    let pullGate: { reached(): void; open: Promise<void> } | null = null;
    const engines: Array<{
      exit(): void;
      close: ReturnType<typeof vi.fn>;
      waitForExit: ReturnType<typeof vi.fn>;
    }> = [];
    spawn.mockImplementation(
      async (spawned: {
        env?: Record<string, string>;
        onExit?: () => void;
        authToken?: string;
      }) => {
        expect(
          spawned.env?.DOHC_ENGINE_LIVE_HOST_CONFIG,
          "a plain engine, not the live host's",
        ).toBeUndefined();
        const configPath = spawned.env?.DOHC_ENGINE_OWNER_HOST_CONFIG;
        expect(configPath).toBeTypeOf("string");
        expect(JSON.parse(readFileSync(configPath!, "utf8"))).toHaveProperty(
          "ingress.aggregateBytes",
        );
        let handles = 0;
        const engine = {
          sendRequest: vi.fn(async (request: Sent) => {
            sent.push(request);
            if (
              request.method === "sync.push" &&
              failPush &&
              (!failingWorkspace || request.workspace === failingWorkspace)
            ) {
              throw failPush instanceof Error ? failPush : new Error("replica cannot push");
            }
            switch (request.method) {
              case "workspace.open": {
                const handle = `handle-${++handles}`;
                if (request.params.relay === undefined) folderHandles.push(handle);
                return { result: { workspace: handle } };
              }
              case "workspace.close":
                if (failFolderCloses > 0 && folderHandles.includes(request.workspace ?? "")) {
                  failFolderCloses -= 1;
                  throw new Error("the engine didn't answer the close");
                }
                return { result: {} };
              case "sync.adoptJoinIdentity":
                return { result: { adopted: true } };
              case "versions.ensureMain":
                return { result: { id: "main" } };
              case "sync.ordinary.publicationState": {
                if (receipts instanceof Error) throw receipts;
                const held = typeof receipts === "function" ? await receipts() : receipts;
                return {
                  result: {
                    stages: (request.params.stageKeys as string[]).map(
                      (stageKey) => held.get(stageKey) ?? { stageKey, state: "absent" },
                    ),
                  },
                };
              }
              case "sync.push":
                return {
                  result: {
                    status: "complete",
                    pushed: 0,
                    hasMore: false,
                    sharingDeclined: [],
                    ownerAdmissionPending: [],
                  },
                };
              case "sync.materializePendingCursor":
                return { result: { materialized: true } };
              case "sync.commitCursor":
                return { result: { committed: true, sharingDeclined: [] } };
              case "sync.fetchPull":
                if (pullGate !== null) {
                  pullGate.reached();
                  await pullGate.open;
                }
                return { result: { pageToken: "fetched" } };
              // The file adapter's requester checks that the answer names its request.
              case "files.resolve":
                return {
                  id: (request as Sent & { id: number }).id,
                  result: {
                    versionId: "main",
                    results: (request.params.targets as Array<{ objectId?: string }>).map(
                      (target) => {
                        const path =
                          target.objectId === undefined
                            ? undefined
                            : filePaths.get(target.objectId);
                        return path === undefined
                          ? { status: "absent" }
                          : { status: "found", objectId: target.objectId, path };
                      },
                    ),
                  },
                };
              case "sync.applyPull":
                for (const [objectId, path] of pulledPaths ?? []) filePaths.set(objectId, path);
                pulledPaths = null;
                if (pullPages > 0) pullPages -= 1;
                return {
                  result: {
                    status: "complete",
                    nextCursor: ++pullCursor,
                    pendingCursor: { kind: "relay", token: "t" },
                    hasMore: pullPages > 0,
                    holdsWork,
                    fetched: 0,
                    applied: appliedByPull,
                    refused: 0,
                    skipped: 0,
                    conflictsOpened: 0,
                    refusals: [],
                    sharingDeclined: [],
                    changedPaths: [
                      {
                        versionId: "main",
                        path: "Tasks/automations.yaml",
                        operation: "write",
                        contentKind: "text",
                      },
                    ],
                  },
                };
              default:
                if (request.method.startsWith("chats."))
                  return await chats.sendRequest(request as unknown as Request);
                throw new Error(`unexpected ${request.method}`);
            }
          }),
          close: vi.fn(),
          waitForExit: vi.fn(async () => undefined),
          // As the real client keeps it, so a test can tell whether it reaches a log.
          connectOptions: { authToken: spawned.authToken },
        };
        engines.push({
          exit: () => spawned.onExit?.(),
          close: engine.close,
          waitForExit: engine.waitForExit,
        });
        return engine;
      },
    );
    return {
      sent,
      engines,
      failPush: (value: boolean | Error, workspace?: string) => {
        failPush = value;
        failingWorkspace = workspace;
      },
      receipts: (value: Map<string, unknown> | Error | (() => Promise<Map<string, unknown>>)) => {
        receipts = value;
      },
      folderHandles,
      applyByPull: (count: number) => {
        appliedByPull = count;
      },
      holdWork: (value: boolean) => {
        holdsWork = value;
      },
      failFolderCloses: (count: number) => {
        failFolderCloses = count;
      },
      chats,
      filePaths,
      movedOnRelay: (paths: Map<string, string>) => {
        pulledPaths = paths;
      },
      /** The relay holds this many more pull pages for the copy than one pull answers. */
      backlog: (pages: number) => {
        pullPages = pages;
      },
      holdPulls: () => {
        let reached!: () => void, release!: () => void;
        const waiting = new Promise<void>((resolve) => {
          reached = resolve;
        });
        pullGate = {
          reached,
          open: new Promise<void>((resolve) => {
            release = resolve;
          }),
        };
        return {
          reached: waiting,
          release: () => {
            pullGate = null;
            release();
          },
        };
      },
      methods: () => sent.map((request) => request.method),
    };
  }

  // Fake time does not wait for a pass's file work, so a test waits for the pass's end.
  function passEnds() {
    const waiting: Array<() => void> = [];
    return {
      onReconciled: () => {
        for (const resolve of waiting.splice(0)) resolve();
      },
      next: () => new Promise<void>((resolve) => waiting.push(resolve)),
    };
  }

  function unexpectedErrors() {
    const errors: unknown[] = [];
    cleanup.push(async () => {
      expect(errors).toEqual([]);
    });
    return (error: unknown) => {
      errors.push(error);
    };
  }

  const folders = (root: string) =>
    readdirSync(root).filter((entry) => /^[0-9a-f]{64}$/u.test(entry));

  function phoneWrite(storage: SyncRelayStorage, id: string) {
    const command: PublicationCommand = {
      stages: [
        {
          key: `${id}:send`,
          role: "post",
          records: [{ kind: "chat.message.append", fields: { messageId: id } }],
        },
      ],
    };
    const claim = storage.recordAccountOperation({
      accountId: "owner",
      operationId: id,
      binding: { workspaceId: WORKSPACE, operation: "send", args: { id } },
      incarnation: 1,
      replicationEpoch: "epoch-1",
      streamIdentity: "stream-1",
      command,
      writesMessage: true,
      nowMs: 0,
    });
    if (claim.kind !== "recorded") throw new Error(`expected a new record, got ${claim.kind}`);
  }
  const receipt = (
    id: string,
    originSeq: number,
    state: "pushed" | "pending" = "pushed",
  ): [string, unknown] => [
    `${id}:send`,
    {
      stageKey: `${id}:send`,
      state: "present",
      outcome: "written",
      threadId: "thread",
      coordinates: [{ originId: "copy", originSeq, state }],
    },
  ];
  const outcome = (raw: ReturnType<typeof inspectDatabase>, id: string) => {
    const row = raw
      .prepare(
        "SELECT stage, message_state, result_json FROM sync_relay_account_operations WHERE operation_id = ?",
      )
      .get(id);
    return [
      row?.stage,
      row?.message_state,
      row?.result_json == null ? null : JSON.parse(String(row?.result_json)),
    ];
  };
  const count = (engine: ReturnType<typeof fakeEngine>, method: string) =>
    engine.methods().filter((sent) => sent === method).length;
  /**
   * Copies whose passes run only as the test moves fake time. `pass` asks
   * for one, as a write or an owner's action does, moves time past the
   * delay a pass waits, and resolves once that pass ended. Nothing else
   * moves time, so no retry or deadline fires unless a test advances to it.
   */
  async function stepped(
    storage: SyncRelayStorage,
    wanted: () => ReadonlyMap<string, readonly CopyReason[]>,
    options: {
      clock?: { ms: number };
      root?: string;
      onError?: (error: unknown, workspaceId?: string) => void;
      holdOnly?: (workspaceId: string) => boolean;
      onFilled?: (workspaceId: string) => void;
    } = {},
  ) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanup.push(async () => {
      vi.useRealTimers();
    });
    const root = options.root ?? (await mkdtemp(join(tmpdir(), "automation-replicas-")));
    const clock = options.clock ?? { ms: 0 };
    const passes = passEnds();
    let ended = 0;
    const first = passes.next();
    const report: (error: unknown, workspaceId?: string) => void =
      options.onError ?? unexpectedErrors();
    const running = await startAutomationReplicas({
      storage,
      root,
      engineExecutable: process.execPath,
      relayOrigin: "https://relay.example",
      key,
      namespace,
      wanted,
      ...(options.holdOnly ? { holdOnly: options.holdOnly } : {}),
      ...(options.onFilled ? { onFilled: options.onFilled } : {}),
      nowMs: () => clock.ms,
      onReconciled: () => {
        ended += 1;
        passes.onReconciled();
      },
      onError: (error, workspaceId) => {
        report(error, workspaceId);
        if (workspaceId === undefined) passes.onReconciled();
      },
    });
    cleanup.push(async () => {
      await running.close();
      await rm(root, { recursive: true, force: true });
    });
    await vi.advanceTimersByTimeAsync(0);
    await first;
    // `waitMs` is how long the pass waits: 100 ms once asked for, or a failed pass's delay.
    const pass = async (workspaceId?: string, waitMs = 100) => {
      const ended = passes.next();
      running.reconcile(workspaceId);
      await vi.advanceTimersByTimeAsync(waitMs);
      await ended;
    };
    return { running, root, pass, passes: () => ended };
  }

  // A copy that retired with an unsent write: settlement read its folder and refused the write, and the
  // read's close failed, so the folder stayed. The sentinel shows whether a later copy reuses that folder.
  async function refusedBehindFailedClose(
    storage: SyncRelayStorage,
    raw: ReturnType<typeof inspectDatabase>,
    engine: ReturnType<typeof fakeEngine>,
  ) {
    let wanted = new Map<string, readonly CopyReason[]>([[WORKSPACE, ["account"]]]);
    const errors: unknown[] = [];
    const copy = await stepped(storage, () => wanted, { onError: (error) => errors.push(error) });
    const home = join(copy.running.replica(WORKSPACE)!.root, "..");
    const sentinel = join(home, "workspace", "sentinel");
    await writeFile(sentinel, "");
    phoneWrite(storage, "unsent");
    engine.receipts(new Map([receipt("unsent", 1, "pending")]));
    storage.setShowOnPhone({ userId: "owner", workspaceId: WORKSPACE, showOnPhone: false });
    wanted = new Map();
    engine.failFolderCloses(1);
    await copy.pass();
    expect(outcome(raw, "unsent")).toEqual([
      "refused",
      "pending",
      { threadId: "thread", reason: "Couldn't send" },
    ]);
    expect(existsSync(sentinel), "the folder stays while its read's handle is open").toBe(true);
    expect(existsSync(join(home, "settled")), "marked settled").toBe(true);
    expect(errors).toHaveLength(1);
    return {
      ...copy,
      home,
      sentinel,
      wantAgain: () => {
        wanted = new Map([[WORKSPACE, ["account"]]]);
      },
    };
  }
  function freshCopy(
    running: { replica(workspaceId: string): unknown },
    raw: ReturnType<typeof inspectDatabase>,
    sentinel: string,
  ) {
    expect(running.replica(WORKSPACE), "the visit has a copy").toBeDefined();
    expect(existsSync(sentinel), "not the settled folder").toBe(false);
    expect(outcome(raw, "unsent")[0], "the refused write stays refused").toBe("refused");
  }

  it("never reopens a settled folder whose removal failed partway, and removes what it left later", async () => {
    const { storage, raw } = await relay();
    const engine = fakeEngine();
    const { running, pass, home, sentinel, wantAgain } = await refusedBehindFailedClose(
      storage,
      raw,
      engine,
    );
    const folder = join(home, "..");
    const relayOpens = () =>
      engine.sent.filter(
        (request) => request.method === "workspace.open" && request.params.relay !== undefined,
      ).length;
    const opens = relayOpens();
    stuck.path = home;
    stuck.renamed = true;
    stuck.partly = true;
    cleanup.push(async () => {
      stuck.path = null;
      stuck.renamed = false;
      stuck.partly = false;
    });
    wantAgain();
    await pass(WORKSPACE);
    expect(relayOpens(), "nothing opened for sync").toBe(opens);
    expect(running.replica(WORKSPACE)).toBeUndefined();
    expect(existsSync(home), "the settled folder is no incarnation's any more").toBe(false);
    const [leftover] = readdirSync(folder).filter((entry) => entry.startsWith("1.discarded-"));
    expect(leftover, "what the failed removal left").toBeDefined();
    expect(existsSync(join(folder, leftover!, "settled")), "its marker went first").toBe(false);
    expect(existsSync(join(folder, leftover!, "workspace", "sentinel"))).toBe(true);

    // A retry whose removal fails again removes the leftover in place: renaming it again would lengthen its name each time.
    await pass(WORKSPACE);
    expect(
      readdirSync(folder).filter((entry) => entry.includes(".discarded-")),
      "the leftover kept its name",
    ).toEqual([leftover]);

    stuck.path = null;
    await pass(WORKSPACE);
    freshCopy(running, raw, sentinel);
    expect(relayOpens()).toBe(opens + 1);
    expect(readdirSync(folder), "only the fresh incarnation").toEqual(["1"]);
  });

  it("still fills after the engine is busy and the copy opens again, and stops saying so when it keeps failing", async () => {
    const { storage, log } = await relay();
    // One write at the relay, so a copy that caught up has pulled something.
    log(1);
    const engine = fakeEngine();
    const busy = new EngineRequestError(1, {
      code: "OVERLOADED",
      message: "engine-store-busy",
      retry: "afterBackoff",
    });
    engine.failPush(busy);
    const { running, pass } = await stepped(storage, () => automation([WORKSPACE]), {
      onError: () => {},
    });
    for (let tries = 0; tries < 8; tries++) await pass(WORKSPACE);
    expect(running.replica(WORKSPACE), "closed each time").toBeUndefined();
    expect(count(engine, "workspace.open")).toBeGreaterThan(8);
    expect(running.filling(WORKSPACE), "a busy engine is only slow").toBe(true);
    engine.failPush(true);
    for (let tries = 0; tries < 4; tries++) await pass(WORKSPACE);
    expect(running.filling(WORKSPACE)).toBe(true);
    await pass(WORKSPACE);
    expect(running.filling(WORKSPACE), "it keeps failing").toBe(false);
    engine.failPush(false);
    await pass(WORKSPACE);
    expect(running.replica(WORKSPACE)?.pulledHead).toBeGreaterThan(0);
    expect(running.filling(WORKSPACE), "filled").toBe(false);
  });

  it("does not call an empty home that caught up filling", async () => {
    const { storage } = await relay();
    fakeEngine();
    const { running } = await stepped(storage, () => automation([WORKSPACE]));
    expect(running.replica(WORKSPACE)?.pulledHead).toBe(0);
    expect(running.filling(WORKSPACE)).toBe(false);
  });

  it("says a copy filled as soon as a sync catches it up, not when a pass ends", async () => {
    const { storage } = await relay();
    // One page more than a pass takes.
    fakeEngine().backlog(33);
    const onFilled = vi.fn();
    const { running, passes } = await stepped(storage, () => automation([WORKSPACE]), { onFilled });
    expect(running.filling(WORKSPACE)).toBe(true);
    expect(onFilled).not.toHaveBeenCalled();
    const ended = passes();
    await running.replica(WORKSPACE)!.sync();
    expect(onFilled.mock.calls).toEqual([[WORKSPACE]]);
    expect(running.filling(WORKSPACE)).toBe(false);
    expect(passes()).toBe(ended);
  });

  it("does not call a home filling when the server keeps failing to join it", async () => {
    const { storage } = await relay();
    fakeEngine();
    vi.spyOn(storage, "joinAutomationWorkspace").mockImplementation(() => {
      throw new Error("the disk is full");
    });
    const { running, pass } = await stepped(storage, () => automation([WORKSPACE]), {
      onError: () => {},
    });
    for (let tries = 0; tries < 5; tries++) await pass(WORKSPACE);
    expect(running.filling(WORKSPACE)).toBe(false);
  });

  it("forgets old failures, so a later fill is not taken for one that keeps failing", async () => {
    const { storage, log } = await relay();
    log(1);
    const engine = fakeEngine();
    engine.failPush(true);
    const { running, pass } = await stepped(storage, () => automation([WORKSPACE]), {
      onError: () => {},
    });
    for (let tries = 0; tries < 5; tries++) await pass(WORKSPACE);
    expect(running.filling(WORKSPACE)).toBe(false);
    const now = performance.now.bind(performance);
    const later = vi.spyOn(performance, "now").mockImplementation(() => now() + 3 * 60_000);
    cleanup.push(async () => later.mockRestore());
    expect(running.filling(WORKSPACE)).toBe(true);
    await pass(WORKSPACE);
    expect(running.filling(WORKSPACE), "one new failure").toBe(true);
  });

  it("fills in the pass after one whose engine did not start", async () => {
    const { storage, log } = await relay();
    log(1);
    const gate = fakeEngine().holdPulls();
    spawn.mockRejectedValueOnce(new Error("the engine started too late"));
    const { running } = await stepped(storage, () => automation([WORKSPACE]), {
      onError: () => {},
    });
    expect(running.filling(WORKSPACE)).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await gate.reached;
    expect(running.filling(WORKSPACE)).toBe(true);
    gate.release();
  });

  it("fills during the first pass after the server starts, and not without an engine", async () => {
    const { storage, log } = await relay();
    log(1);
    const start = async () => {
      const root = await mkdtemp(join(tmpdir(), "automation-replicas-"));
      const running = await startAutomationReplicas({
        storage,
        root,
        engineExecutable: process.execPath,
        relayOrigin: "https://relay.example",
        key,
        namespace,
        wanted: () => automation([WORKSPACE]),
        onError: () => {},
      });
      cleanup.push(async () => {
        await running.close();
        await rm(root, { recursive: true, force: true });
      });
      return running;
    };
    const gate = fakeEngine().holdPulls();
    const running = await start();
    await gate.reached;
    expect(running.unavailable, "no pass has ended yet").toBe(true);
    expect(running.filling(WORKSPACE)).toBe(true);
    gate.release();
    await vi.waitFor(() => expect(running.filling(WORKSPACE)).toBe(false));
    expect(running.replica(WORKSPACE)).toBeDefined();
    spawn.mockRejectedValue(new Error("the engine won't start"));
    const broken = await start();
    await vi.waitFor(() => expect(broken.filling(WORKSPACE)).toBe(false));
  });

  it("holds work until a pull says it applied everything", async () => {
    const { storage } = await relay();
    const engine = fakeEngine();
    engine.holdWork(true);
    const { running } = await stepped(storage, () => automation([WORKSPACE]));
    const copy = running.replica(WORKSPACE)!;
    expect(copy.holdsWork).toBe(true);
    engine.holdWork(false);
    expect(copy.holdsWork).toBe(true);
    await copy.sync();
    expect(copy.holdsWork).toBe(false);
  });

  it("pushes what applying a pull made the copy save, before the sync ends", async () => {
    const { storage } = await relay();
    const engine = fakeEngine();
    const { running } = await stepped(storage, () => automation([WORKSPACE]));
    const copy = running.replica(WORKSPACE)!;
    const steps = async (applied: number) => {
      const from = engine.methods().length;
      engine.applyByPull(applied);
      await copy.sync();
      return engine
        .methods()
        .slice(from)
        .filter((method) => ["sync.push", "sync.applyPull"].includes(method));
    };
    expect(await steps(1)).toEqual(["sync.push", "sync.applyPull", "sync.push"]);
    expect(await steps(0)).toEqual(["sync.push", "sync.applyPull"]);
  });

  it("refuses the phone's writes in a copy whose folder was lost, and replays none of them in its new folder", async () => {
    const { storage, raw } = await relay();
    const engine = fakeEngine();
    const {
      running: first,
      root,
      pass,
    } = await stepped(storage, () => automation([WORKSPACE]), { clock: { ms: 1 } });
    phoneWrite(storage, "lost");
    await pass();
    await first.close();
    await rm(join(root, folders(root)[0]!), { recursive: true, force: true });
    const reads = count(engine, "sync.ordinary.publicationState");
    const { running: restarted } = await stepped(storage, () => automation([WORKSPACE]), {
      root,
      clock: { ms: 2 },
    });
    expect(outcome(raw, "lost")).toEqual([
      "refused",
      "pending",
      { threadId: null, reason: "Couldn't send" },
    ]);
    expect(
      count(engine, "sync.ordinary.publicationState"),
      "no folder, so no receipt to read",
    ).toBe(reads);
    expect(restarted.replica(WORKSPACE)).toMatchObject({ incarnation: 1 });
  });

  it("replays a phone write's stage that never committed from its stored command when the server restarts, before the copy pushes", async () => {
    const { storage } = await relay();
    const engine = fakeEngine();
    const wanted = () => new Map<string, readonly CopyReason[]>([[WORKSPACE, ["account"]]]);
    const first = await stepped(storage, wanted);
    const opened = first.running.replica(WORKSPACE)!;
    const chats = new ChatsLiveAdapter(engine.chats, opened.workspace, { workspaceId: WORKSPACE });
    const group = await chats.createChannel({
      workspaceId: WORKSPACE,
      name: "Planning",
      type: "both",
    });
    const ids = phoneWriteIds("owner", WORKSPACE, "unsent");
    const author = { accountId: "owner", displayName: "Owner", actorKey: null };
    const write: WriteCommand = {
      kind: "start",
      lane: "chat",
      channelId: group.channelId,
      threadId: ids.threadId,
      messageId: ids.messageId("post"),
      body: "Lunch?",
    };
    const claim = storage.recordAccountOperation({
      accountId: "owner",
      operationId: "unsent",
      binding: { workspaceId: WORKSPACE, operation: "send", args: { operationId: "unsent" } },
      incarnation: opened.incarnation,
      replicationEpoch: "epoch-1",
      streamIdentity: "stream-1",
      writesMessage: true,
      nowMs: 0,
      command: JSON.parse(
        JSON.stringify({ stages: publicationStages(write, author, ids.key), write, author }),
      ) as JsonValue,
    });
    expect(claim.kind).toBe("recorded");
    await first.running.close();

    const before = engine.sent.length;
    const restarted = await stepped(storage, wanted, { root: first.root });
    expect(restarted.running.replica(WORKSPACE)).toMatchObject({
      incarnation: opened.incarnation,
      workspace: opened.workspace,
    });
    const after = engine.sent.slice(before);
    const started = after.find((request) => request.method === "chats.threads.start");
    expect(started, "the stored command's stage").toMatchObject({
      workspace: opened.workspace,
      idempotencyKey: ids.key("post"),
      params: {
        channelId: group.channelId,
        lane: "chat",
        messageId: ids.messageId("post"),
        body: "Lunch?",
        authorKind: "human",
        authorDisplayName: "Owner",
        authorUserId: "owner",
        stageReceipt: true,
      },
    });
    const methods = after.map((request) => request.method);
    const replayedAt = methods.indexOf("chats.threads.start");
    expect(methods.indexOf("sync.applyPull"), "replayed once the copy pulled").toBeLessThan(
      replayedAt,
    );
    expect(methods.lastIndexOf("sync.push"), "and pushed after").toBeGreaterThan(replayedAt);
  });

  it("doesn't replay a phone write into a thread whose file the relay made secret while the copy was stopped, and settles it as unsent", async () => {
    const { storage, raw } = await relay();
    const engine = fakeEngine();
    let wanted = new Map<string, readonly CopyReason[]>([[WORKSPACE, ["account"]]]);
    const first = await stepped(storage, () => wanted);
    const opened = first.running.replica(WORKSPACE)!;
    const chats = new ChatsLiveAdapter(engine.chats, opened.workspace, { workspaceId: WORKSPACE });
    engine.filePaths.set("object-plan", "docs/plan.md");
    const onPage = await chats.createThread({
      workspaceId: WORKSPACE,
      title: "Plan",
      linkedFile: { objectId: "object-plan", pathHint: "docs/plan.md" },
    });
    const ids = phoneWriteIds("owner", WORKSPACE, "unsent");
    const author = { accountId: "owner", displayName: "Owner", actorKey: null };
    const write: WriteCommand = {
      kind: "reply",
      threadId: onPage.id,
      messageId: ids.messageId("reply"),
      body: "Ship it",
    };
    const claim = storage.recordAccountOperation({
      accountId: "owner",
      operationId: "unsent",
      binding: { workspaceId: WORKSPACE, operation: "reply", args: { operationId: "unsent" } },
      incarnation: opened.incarnation,
      replicationEpoch: "epoch-1",
      streamIdentity: "stream-1",
      writesMessage: true,
      nowMs: 0,
      command: JSON.parse(
        JSON.stringify({ stages: publicationStages(write, author, ids.key), write, author }),
      ) as JsonValue,
    });
    expect(claim.kind).toBe("recorded");
    await first.running.close();

    raw
      .prepare(`INSERT INTO sync_relay_object_moments (workspace_id, object_id, relay_seq, moment_id, version_id, path, recorded_at_ms)
      VALUES (?, 'object-plan', 1, 'moment-1', 'main', '.env', 1)`)
      .run(WORKSPACE);
    engine.movedOnRelay(new Map([["object-plan", ".env"]]));
    const before = engine.sent.length;
    const restarted = await stepped(storage, () => wanted, { root: first.root });
    expect(
      engine.sent.slice(before).map((request) => request.method),
      "nothing replays into a hidden thread",
    ).not.toContain("chats.messages.send");
    expect(outcome(raw, "unsent")[0], "the write stays unsent").not.toBe("refused");

    storage.setShowOnPhone({ userId: "owner", workspaceId: WORKSPACE, showOnPhone: false });
    wanted = new Map();
    await restarted.pass();
    expect(outcome(raw, "unsent")).toEqual([
      "refused",
      "pending",
      { threadId: null, reason: "Couldn't send" },
    ]);
    expect(engine.sent.map((request) => request.method)).not.toContain("chats.messages.send");
  });
});
