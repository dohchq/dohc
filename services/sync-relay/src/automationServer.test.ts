import type { RelayButtonInspection } from "@dohc/workspace-contracts/relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  HttpStepSecretProblemError,
  type ScheduledAutomation,
  type CollectionAutomationsOptions,
  type CollectionAutomationHold,
} from "@dohc/automation-executor/collection-automations";
import type { StoredRun, StoredStep } from "@dohc/automation-executor/automation-run-store";
import { newRun } from "@dohc/automation-executor/collection-automation-run";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import { AUTOMATION_SERVER_MAX_WORKSPACES } from "@dohc/workspace-contracts/relay";
import type { ReachHandover } from "@dohc/automation-executor/reach-verdicts";
import {
  OwnerYDocOutbox,
  VersionedLiveAdapter,
  type AutomationGroupHandover,
  type MomentRecord,
} from "@dohc/workspace-engine-client";
import { AUTOMATION_SWITCHED_OFF_BODY } from "@dohc/automation-executor/automation-failed-notice";
import type { EngineClient } from "@dohc/workspace-engine-client/daemon";
import { OwnerYDocOutboxDrainer } from "@dohc/workspace-engine-client/owner-ydoc-drainer";
import type { startAutomationReplicas, AutomationReplica } from "./automationReplicas";
import {
  startAutomationServer,
  type AutomationServerOptions,
  type ServerExecutor,
} from "./automationServer";
import type { ServerRuns } from "./automationServerRoutes";
import type { RelayDatasetHost } from "./datasetHost";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import {
  addAutomations,
  appendLog,
  claimWorkspace,
  closeTestStorages,
  createShare,
  inspectDatabase,
  json,
  jsonBody,
  moment,
  putBlob,
  request,
  sha256,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

const WORKSPACE = "workspace-trip";
const OWNER = "owner";
const at = (hour: number, minute = 0) => Date.UTC(2026, 8, 27, hour, minute);
const HOURLY: ScheduledAutomation = {
  automationId: "collection:Tasks#hourly",
  collectionPath: "Tasks",
  name: "Hourly",
  trigger: { kind: "schedule", every: "hour", at: ":00", timezone: "UTC" },
  scheduleHash: "hash-hourly",
  enabledSince: null,
};
const PRESSED = "collection:Tasks#pay";
const HELD = {
  collectionPath: "Budget",
  automationId: PRESSED,
  automationName: "Pay",
  definitionHash: "0123456789abcdef",
  step: "0",
  seq: 7,
  collection: "Tasks",
  target: "Invoices",
  action: "change" as const,
  stoppedFor: "Ana",
  fileUnread: false,
};

const groups = (floorMs: number, messageId: string): AutomationGroupHandover => ({
  floorMs,
  automations: [
    {
      automationId: "collection:Tasks#task",
      sinceMs: 1,
      decided: [{ messageId, createdAtMs: floorMs - 1 }],
    },
  ],
});
const reach = (verdict: "stopped" | "held", seq: number): ReachHandover => ({
  version: 2,
  unproven: [],
  unprovenAll: false,
  unprovenFolders: [],
  unprovenPaths: [],
  verdicts: [
    {
      automationId: PRESSED,
      definitionHash: "hash-pay",
      step: "0",
      verdict,
      stoppedFor: verdict === "stopped" ? "ana" : null,
      seq,
    },
  ],
});

let clock = at(8);
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  closeTestStorages();
});
const cleanup: Array<() => Promise<void>> = [];

function fakeExecutor(
  options: CollectionAutomationsOptions,
  marks: Map<string, { automationId: string; scheduleHash: string; throughMs: number }>,
  engine: { answers: boolean } = { answers: true },
  scheduled: ScheduledAutomation[] = [HOURLY],
) {
  let opened = false;
  let marksAsked = 0;
  const claims: Array<{ run: number[]; throughMs: number }> = [];
  const pressed: Array<{ pressId: string; pressedBy: string }> = [];
  const holds: CollectionAutomationHold[] = [];
  const asked: unknown[] = [];
  const executor: ServerExecutor = {
    holds: () => [...holds],
    open: async () => {
      opened = true;
      options.onSchedulesChanged?.();
    },
    dispose: async () => undefined,
    notifyClaimed: () => undefined,
    failuresChanged: vi.fn(),
    datasetsChanged: () => undefined,
    pressDataset: async () => ({ busy: true }),
    handlePulledPaths: () => undefined,
    relayAnswered: () => undefined,
    groupMessagesArrived: async () => undefined,
    hostChanged: () => undefined,
    rosterChanged: vi.fn(),
    releaseGroupSubscriptions: async () => ({
      handover: groups(at(10, 30), "message-on-server"),
      watchedGeneration: 3,
    }),
    reachHandover: async () => reach("held", 9),
    relayedClaim: async () => null,
    inspectRelayedBatch: async (ids) =>
      ids.map(() => ({ kind: "unchecked", reason: "Host unavailable" })),
    reportRefusedSharedUpdates: async () => undefined,
    pressRelayed: async (input, watch) => {
      pressed.push({ pressId: input.pressId, pressedBy: input.pressedBy });
      watch(`claim-${input.pressId}`, null);
      return {
        pressed: { busy: false, claimId: `claim-${input.pressId}`, settled: null },
        field: "Mark paid",
      };
    },
    automationName: () => "Pay",
    schedules: () => (opened ? scheduled : null),
    scheduleMarks: async () => {
      marksAsked += 1;
      return engine.answers ? [...marks.values()] : null;
    },
    claimSchedule: async (input) => {
      claims.push({ run: input.run, throughMs: input.throughMs });
      const mark = {
        automationId: input.automationId,
        scheduleHash: input.scheduleHash,
        throughMs: input.throughMs,
      };
      marks.set(input.automationId, mark);
      return mark;
    },
    runs: async (automationId, before) => {
      asked.push(["runs", automationId, before]);
      return {
        runs: [
          {
            claimId: "claim-1",
            state: "failed",
            error: "boom",
            createdAtMs: 1,
            updatedAtMs: 2,
            trigger: {
              kind: "changed",
              recordId: "record",
              by: "human",
              depth: 0,
              sharedAuthor: null,
            },
            writes: [],
            definitionChanged: false,
            neverStarted: false,
            chainStopped: false,
            undoUnfinished: false,
            undone: false,
          },
        ],
        next: null,
      };
    },
    listedRun: async (automationId, claimId) => {
      asked.push(["get", automationId, claimId]);
      return null;
    },
    hasRun: async (_automationId, claimId) => claimId === "claim-1",
    retry: async (input) => {
      asked.push(["retry", input, await options.mayRetryPress("ana")]);
      return { status: "queued", press: false };
    },
    undo: async (input) => {
      asked.push(["undo", input]);
      return {
        status: "undone",
        reverted: 1,
        removed: 0,
        kept: 0,
        changedSince: 0,
        missing: 0,
        irreversible: 0,
        actions: 0,
        actionsReversed: 0,
        deleted: 0,
        keptChanged: 0,
        gone: 0,
      };
    },
    applySharedChange: async (input) => {
      asked.push(["apply", input]);
      return { status: "applied", recordPath: "Budget/rent.md", field: "Paid", shared: "pending" };
    },
    removePendingRestore: async (id) => {
      asked.push(["releaseRestore", id]);
    },
    undoRunsOf: async (definitions, _trash, again, retentionId) => {
      expect(retentionId).toBe("desktop:restore-test");
      asked.push(["restore", definitions, again]);
      return {
        undone: definitions.length,
        left: 0,
        reverted: 1,
        missing: 0,
        keptFields: [],
        otherKept: 0,
        errorMessage: null,
      };
    },
    confirmReach: async (input) => {
      if (input.seq === 99) {
        throw new HttpStepSecretProblemError(
          "Add the secret HOOK in Settings, then allow this step.",
        );
      }
      asked.push(["allow", input]);
      return input.seq === HELD.seq ? "confirmed" : "changed";
    },
  };
  return { executor, options, holds, claims, pressed, asked, marksAsked: () => marksAsked };
}

type Fake = ReturnType<typeof fakeExecutor>;

async function relay() {
  const storage = await testStorage();
  const h = testHandler(storage, {
    nowMs: () => clock,
    automationServer: { label: "My dohc server" },
  });
  await claimWorkspace(h, OWNER, WORKSPACE);
  const host = async (action: string, body?: Record<string, unknown>) => {
    const response = await h(
      request(OWNER, `/sync/${WORKSPACE}/automation-host${action}`, body ? jsonBody(body) : {}),
    );
    return { status: response.status, body: await json(response) };
  };
  return { storage, h, host };
}

async function server(
  storage: SyncRelayStorage,
  h: Pick<ReturnType<typeof testHandler>, "readOwnerShares">,
  input: {
    datasetHost?: RelayDatasetHost;
    incarnation?: number;
    schedules?: ScheduledAutomation[];
    inspection?: RelayButtonInspection;
    engine?: { answers: boolean };
    client?: EngineClient;
    recordDelivery?: AutomationServerOptions["recordDelivery"];
  } = {},
) {
  const marks = new Map<
    string,
    { automationId: string; scheduleHash: string; throughMs: number }
  >();
  const executors: Fake[] = [];
  const open = new Map<string, AutomationReplica>();
  let pulledHead = 0;
  const sync = vi.fn(async () => {
    pulledHead = storage.automationWorkspaceLogHead(WORKSPACE);
  });
  let hooks: Parameters<typeof startAutomationReplicas>[0] | undefined;
  const errors: Array<[string, unknown]> = [];
  const replicaOf = (): AutomationReplica => ({
    workspaceId: WORKSPACE,
    ownerUserId: OWNER,
    incarnation: input.incarnation ?? 1,
    reasons: ["automation"],
    startedAtMs: at(7),
    root: "unused",
    metadataDir: "unused",
    client: input.client ?? ({} as unknown as EngineClient),
    workspace: "handle",
    signal: new AbortController().signal,
    nextRequestId: () => 1,
    sync,
    step: async () => true,
    withRecordWork: (work) => work(),
    holdsWork: false,
    busy: () => false,
    get pulledHead() {
      return pulledHead;
    },
  });
  const run = await startAutomationServer({
    storage,
    datasetHost: input.datasetHost,
    server: { label: "My dohc server" },
    replicas: {
      root: "unused",
      engineExecutable: "unused",
      relayOrigin: "https://relay.example.test",
      key: new Uint8Array(32),
      namespace: "test",
    },
    readOwnerShares: (ownerUserId, path) => h.readOwnerShares(ownerUserId, path),
    lookupUserDisplayName: (userId) => (userId === OWNER ? "Ice" : "Ana"),
    noticeLimiter: new TokenBucketLimiter(10, 1, 100),
    onError: (context, error) => errors.push([context, error]),
    nowMs: () => clock,
    clock: {
      now: () => clock,
      monotonic: () => clock,
      setTimer: () => null,
      clearTimer: () => undefined,
    },
    startReplicas: async (options) => {
      hooks = options;
      return {
        unavailable: false,
        replica: (id) => open.get(id),
        reconcile: () => undefined,
        deleteWorkspaces: async () => undefined,
        failedSyncs: () => new Map(),
        filling: () => false,
        settled: async () => undefined,
        close: async () => undefined,
      };
    },
    ...(input.recordDelivery ? { recordDelivery: input.recordDelivery } : {}),
    createExecutor: (options) => {
      const fake = fakeExecutor(options, marks, input.engine, input.schedules);
      if (input.inspection)
        fake.executor.inspectRelayedBatch = async (ids) => ids.map(() => input.inspection!);
      executors.push(fake);
      return fake.executor;
    },
  });
  cleanup.push(() => run.close());
  return {
    run,
    errors,
    sync,
    wanted: () => [...hooks!.wanted().keys()],
    async openReplica(): Promise<Fake> {
      open.set(WORKSPACE, replicaOf());
      hooks!.onChanged?.(WORKSPACE);
      await vi.waitFor(() => expect(executors).toHaveLength(1));
      // Most fake replicas keep no History. A test can provide a real client or override these instance reads.
      if (input.client === undefined)
        await executors[0]!.options.withEngine(async (engine) => {
          if (!(engine instanceof VersionedLiveAdapter))
            throw new Error("Expected the replica adapter");
          vi.spyOn(engine, "flushCapture").mockResolvedValue({
            settled: true,
            running: false,
            degraded: false,
            heldFiles: [],
            deferredWrites: [],
          });
          vi.spyOn(engine, "getActiveVersion").mockImplementation((params) => {
            // Existing write tests supply a prototype implementation.
            return vi.isMockFunction(VersionedLiveAdapter.prototype.getActiveVersion)
              ? VersionedLiveAdapter.prototype.getActiveVersion.call(engine, params)
              : Promise.resolve(null);
          });
        });
      return executors[0]!;
    },
  };
}

const notices = (storage: SyncRelayStorage, userId: string) =>
  storage.readNoticeChanges({ recipientUserId: userId, cursor: null, limit: 50, nowMs: clock })
    .notices;

function payAutomation() {
  const parsed = parseAutomationsFile(
    "version: 1\nautomations:\n  - id: pay\n    name: Pay\n    when: record-added\n    do: [{set: {Status: Paid}}]\n",
  );
  if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid")
    throw new Error("invalid fixture");
  return parsed.entries[0].automation;
}
const setStatus = (n: number): StoredStep["effects"][number] => ({
  kind: "set",
  target: { recordId: `record-${n}`, collectionPath: "Tasks", path: `Tasks/${n}.md` },
  fields: [{ field: "Status", before: "Open", after: "Paid" }],
});
const payRunRecord = (claimId: string): StoredRun => ({
  ...newRun({ automationId: PRESSED, claimId }, payAutomation(), `seed-${claimId}`, clock),
  collections: [{ collectionId: "Tasks", path: "Tasks" }],
});

describe("a server that runs a workspace's automations", () => {
  it("sends a notice about an included list through the canvas share that reads it", async () => {
    const { storage, h } = await relay();
    const shareId = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: "ben",
      paths: ["Plan"],
      access: "view",
    });
    const asked: unknown[] = [];
    const s = await server(storage, h, {
      datasetHost: {
        observeAutomationClaims: () => () => undefined,
        automations: {
          wantedWorkspaces: () => [],
          metadata: () => "",
          noticeShare: (...input: unknown[]) => {
            asked.push(input);
            return shareId;
          },
        },
      } as unknown as RelayDatasetHost,
    });
    const { options } = await s.openReplica();
    // Without this the executor never counts operations as reading a list.
    expect(options.serverSends).toBe(true);
    const list = { datasetId: "stock", tables: [{ tableId: "items", fields: [] }] };
    await options.postNotice(
      {
        noticeId: "automation-notify:1",
        kind: "automation-notify",
        title: "Tell Ben",
        body: "Ink came in",
        target: {
          path: "Library/Stock",
          record: "a",
          automation: "collection:stock#tell",
          run: "run-1",
        },
        recipientUserId: "ben",
      },
      new AbortController().signal,
      list as unknown as Parameters<typeof options.postNotice>[2],
    );
    expect(asked).toEqual([[WORKSPACE, "ben", list]]);
    expect(notices(storage, "ben")).toMatchObject([
      { kind: "automation-notify", body: "Ink came in", recipientShareId: shareId },
    ]);
  });

  it("notifies the owner, last editor and triggering person of a breaker with current permission checks", async () => {
    const { storage, h } = await relay();
    await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: "starter",
      paths: ["Tasks"],
      access: "edit",
    });
    await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: "editor",
      paths: ["Tasks"],
      access: "edit",
    });
    const s = await server(storage, h);
    const fake = await s.openReplica();
    const before =
      "version: 1\nautomations:\n  - id: hourly\n    name: Old name\n    when: {field-changed: Status}\n    do: [{set: {X: 1}}]\n";
    const after = before.replace("Old name", "Hourly");
    const moment: MomentRecord = {
      momentOrder: 1,
      momentId: "edited",
      versionId: "main",
      objectId: "object",
      path: "Tasks/automations.yaml",
      recordedAtMs: clock,
      operation: "write",
      afterContentKind: "text",
      afterBlobSha256: "after",
      afterBinarySha256: null,
      beforePresent: true,
      beforeContentKind: "text",
      beforeBlobSha256: "before",
      beforeBinarySha256: null,
      beforeLatestMomentId: null,
      metadataOrigin: "api",
      authors: [{ kind: "named", userId: "editor", grantId: "grant-editor", grantGeneration: 1 }],
      syncRecordOnly: false,
      afterText: after,
      afterByteLength: after.length,
      afterInbandLimitBytes: null,
      beforeText: before,
      beforeByteLength: before.length,
      beforeInbandLimitBytes: null,
    };
    await fake.options.withEngine(async (engine) => {
      if (!(engine instanceof VersionedLiveAdapter))
        throw new Error("Expected the replica adapter");
      vi.spyOn(engine, "getActiveVersion").mockResolvedValue({
        id: "main",
        workspaceId: WORKSPACE,
        kind: "main",
        name: "Main",
        createdAtMs: 0,
      });
      vi.spyOn(engine, "readTextFile").mockResolvedValue({
        versionId: "main",
        path: "Tasks/automations.yaml",
        objectId: "object",
        contentKind: "text",
        text: after,
        blobSha256: "after",
        workspaceId: WORKSPACE,
        sha256: "after",
        byteLength: after.length,
        updatedAtMs: clock,
        latestMomentId: "edited",
        metadataOrigin: "api",
      });
      vi.spyOn(engine, "readHistoryPage").mockResolvedValue({
        activeVersion: {
          id: "main",
          workspaceId: WORKSPACE,
          kind: "main",
          name: "Main",
          createdAtMs: 0,
        },
        moments: [{ ...moment, beforePath: moment.beforePath ?? null }],
        protectedMoments: [],
        versionMarkers: [],
        latestMomentOrder: 1,
        nextCursor: null,
        startCursor: {
          format: 1,
          engineUuid: "test",
          workspaceId: WORKSPACE,
          versionId: "main",
          objectId: "object",
          operationId: null,
          pathPrefix: null,
          textFence: 1,
          protectedFence: -1,
          markerFence: -1,
          text: null,
          protected: null,
          marker: null,
        },
      });
      vi.spyOn(engine, "getMoment").mockResolvedValue(moment);
    });
    const failure = {
      automationId: HOURLY.automationId,
      claimId: "third-timeout",
      generation: 3,
      datasetInstance: null,
      neverStarted: false,
      chainStopped: false,
      error: "private-step-token".repeat(2_000),
      updatedAtMs: clock,
      switchedOff: { reason: "consecutive-timeouts" as const, collectionPath: "Tasks" },
    };
    await fake.options.reportFailure({
      failure,
      name: "Hourly",
      collectionPath: "Tasks",
      startedBy: "starter",
      replaces: null,
    });
    expect(notices(storage, OWNER)).toHaveLength(1);
    expect(notices(storage, OWNER)[0]!.body.startsWith(AUTOMATION_SWITCHED_OFF_BODY)).toBe(true);
    for (const person of ["starter", "editor"]) {
      expect(notices(storage, person)).toHaveLength(1);
      expect(notices(storage, person)[0]).toMatchObject({
        body: AUTOMATION_SWITCHED_OFF_BODY,
        target: {
          recovery: "automation-controls",
          path: "Tasks/automations.yaml",
          automation: HOURLY.automationId,
        },
      });
      expect(notices(storage, person)[0]!.target).not.toHaveProperty("run");
    }
    expect(notices(storage, "outsider")).toHaveLength(0);
    // The last editor now lacks access to Tasks. A later failure must not disclose even its safe copy to them.
    await fake.options.withEngine(async (engine) => {
      if (!(engine instanceof VersionedLiveAdapter))
        throw new Error("Expected the replica adapter");
      vi.spyOn(engine, "getMoment").mockResolvedValue({
        ...moment,
        authors: [{ kind: "named", userId: "outsider", grantId: "lost", grantGeneration: 1 }],
      });
    });
    await fake.options.reportFailure({
      failure: { ...failure, generation: 4 },
      name: "Hourly",
      collectionPath: "Tasks",
      startedBy: "starter",
      replaces: failure,
    });
    expect(notices(storage, "outsider")).toHaveLength(0);
    expect(
      s.errors.some(
        ([context]) => context === `report an automation failure in workspace "${WORKSPACE}"`,
      ),
    ).toBe(true);
    expect(s.errors.some(([context]) => context.includes("Hourly"))).toBe(false);
  });

  it("runs a press from a share view as the person who pressed, and tells them when it fails", async () => {
    clock = at(8);
    const { storage, h, host } = await relay();
    await host("/check-in", { installId: "laptop", label: "Laptop", claim: true });
    const shareId = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: "ana",
      paths: ["Tasks"],
      access: "edit",
    });
    const s = await server(storage, h);
    const fake = await s.openReplica();

    const pressed = await h(
      request(
        "ana",
        `/sync/shares/${shareId}/automation-presses`,
        jsonBody({
          pressId: "press-1",
          automationId: PRESSED,
          collectionPath: "Tasks",
          definitionHash: "0123456789abcdef",
          recordId: "rec-12",
          confirmed: [],
        }),
      ),
    );
    expect(pressed.status).toBe(200);
    await vi.waitFor(() =>
      expect(fake.pressed).toEqual([{ pressId: expect.any(String), pressedBy: "ana" }]),
    );
    const [{ pressId }] = fake.pressed;

    fake.options.onPressSettled({
      claimId: `claim-${pressId}`,
      outcome: "failed",
      error: "Tasks/one.md is not a record.",
    });
    const failure = {
      automationId: PRESSED,
      claimId: `claim-${pressId}`,
      generation: 1,
      datasetInstance: null,
      neverStarted: false,
      chainStopped: false,
      error: "Tasks/one.md is not a record.",
      updatedAtMs: clock,
    };
    await fake.options.reportFailure({
      failure,
      name: "Mark paid",
      collectionPath: "Tasks",
      startedBy: "ana",
      replaces: null,
    });
    await vi.waitFor(() => expect(notices(storage, "ana")).toHaveLength(1));
    expect(notices(storage, "ana")[0]!.noticeId).not.toContain("automation-press:");
    expect(
      inspectDatabase(storagePath(storage))
        .prepare("SELECT user_id, state, outcome FROM sync_relay_automation_presses")
        .all(),
    ).toEqual([{ user_id: "ana", state: "settled", outcome: "failed" }]);
    await fake.options.withdrawFailure(failure);
    expect(notices(storage, "ana").filter((notice) => notice.dismissedAtMs === null)).toEqual([]);
  });
});

const UNDELIVERED =
  "The record has updates the server has not sent, because no outbox holds them or the shared file set them aside. Until they are sent, the server confirms no run's changes as sent.";

describe("the places a server has for workspaces with automations", () => {
  const IDENTITY = { replicationEpoch: "epoch-1", streamIdentity: "stream-1" };
  const LAPTOP = { installId: "laptop", label: "Laptop", claim: true };
  const names = (name: string, count = AUTOMATION_SERVER_MAX_WORKSPACES) =>
    Array.from({ length: count }, (_, n) => `${name}-${n}`);

  /** Workspaces hosted here, each with the copy a place gave it. */
  async function hostedHere(
    { storage, h }: Awaited<ReturnType<typeof relay>>,
    workspaceIds: string[],
    automate: boolean,
  ) {
    for (const workspaceId of workspaceIds) {
      await claimWorkspace(h, OWNER, workspaceId);
      if (automate) await addAutomations(h, OWNER, workspaceId);
      storage.claimWorkspaceIdentity({ workspaceId, ...IDENTITY });
      storage.chooseAutomationHost({
        workspaceId,
        ownerUserId: OWNER,
        installId: "server",
        generation: 0,
        server: { label: "My dohc server" },
        nowMs: clock,
      });
      storage.joinAutomationWorkspace({ workspaceId, nowMs: 0, reasons: ["automation"] });
    }
  }

  function addWebhook(storage: SyncRelayStorage, workspaceId: string) {
    const created = storage.incomingWebhooks.create({
      workspaceId,
      ownerUserId: OWNER,
      webhookId: "webhook-1",
      name: "Receipts",
      collectionPath: "Incoming",
      form: null,
      signing: null,
      eventTypes: null,
      dataset: null,
      tokenHash: "a".repeat(64),
      nowMs: clock,
      automationServer: { label: "My dohc server" },
    });
    expect(created.ok).toBe(true);
  }

  // The relay notes a workspace's first automations by its own clock.
  beforeEach(() => void vi.spyOn(Date, "now").mockImplementation(() => clock));
  afterEach(() => void vi.restoreAllMocks());

  it("lets a phone in when the workspaces it hosts have no automations", async () => {
    clock = at(8);
    const r = await relay();
    await hostedHere(r, names("plain", 100), false);
    r.storage.claimWorkspaceIdentity({ workspaceId: WORKSPACE, ...IDENTITY });
    const s = await server(r.storage, r.h);
    expect(s.wanted(), "it keeps no copy for them").toEqual([]);
    addWebhook(r.storage, "plain-0");
    expect(s.wanted(), "a webhook alone keeps one").toEqual(["plain-0"]);
    await s.openReplica();
    const visit = { reason: "account", userId: OWNER, caller: "phone", phone: true } as const;
    expect(
      await s.run.copies.withServerCopy(
        OWNER,
        WORKSPACE,
        { ...visit, signal: new AbortController().signal },
        async () => "read",
      ),
    ).toBe("read");
  });

  it.each(["the owner, who then closes the laptop", "an editor, while the owner is away"])(
    "runs a workspace's first automations with no check-in after they come from %s",
    async (from) => {
      clock = at(8, 50);
      const { storage, h, host } = await relay();
      const schema = "name: Tasks\nfields: {}\n";
      await putBlob(h, OWNER, WORKSPACE, schema);
      await appendLog(h, OWNER, WORKSPACE, [
        moment("Tasks/collection.yaml", schema, {
          originSeq: 0,
          momentId: "schema",
          objectId: "schema",
        }),
      ]);
      expect((await host("/check-in", LAPTOP)).body.host).toMatchObject({ installId: "server" });
      const s = await server(storage, h);
      expect(s.wanted()).toEqual([]);

      if (from.startsWith("the owner")) await addAutomations(h, OWNER, WORKSPACE);
      else {
        const share = await createShare(h, OWNER, WORKSPACE, {
          recipientUserId: "ana",
          paths: ["Tasks"],
          access: "edit",
        });
        const text = "version: 1\nautomations: []\n";
        const upload = { method: "PUT", body: text };
        const blob = await h(request("ana", `/sync/shares/${share}/blobs/${sha256(text)}`, upload));
        expect(blob.status, await blob.clone().text()).toBe(200);
        const change = {
          basedOnPath: null,
          basedOnBlobSha256: null,
          operation: "write",
          afterPath: "Tasks/automations.yaml",
          afterBlobSha256: sha256(text),
          afterContentKind: "text",
          afterByteLength: text.length,
          recordedAtMs: 1,
        };
        const write = jsonBody({ submitId: "submit-1", changes: [change] });
        const wrote = await h(request("ana", `/sync/shares/${share}/collection-writes`, write));
        expect(wrote.status, await wrote.clone().text()).toBe(200);
      }
      expect(s.wanted()).toEqual([WORKSPACE]);
      const fake = await s.openReplica();
      await vi.waitFor(() => expect(fake.claims).toEqual([{ run: [], throughMs: at(8, 50) }]));
      clock = at(9, 1);
      fake.options.onSchedulesChanged?.();
      await vi.waitFor(() => expect(fake.claims.flatMap((claim) => claim.run)).toEqual([at(9)]));
    },
  );

  it("makes workspaces that add automations wait, and tells each owner, while others hold every place", async () => {
    clock = at(8);
    const r = await relay();
    // First by name, so only the places the others hold keep them out.
    await hostedHere(r, ["a-plain", "b-plain", "webhook"], false);
    for (const workspaceId of ["a-plain", "b-plain", "webhook"])
      r.storage.unwantAutomationWorkspace({ workspaceId, nowMs: clock });
    const running = names("running", AUTOMATION_SERVER_MAX_WORKSPACES - 1);
    await hostedHere(r, running, true);
    const s = await server(r.storage, r.h);
    expect(new Set(s.wanted())).toEqual(new Set(running));
    const told = () => notices(r.storage, OWNER).map((notice) => notice.workspaceId);
    expect(told()).toEqual([]);

    // The server accepted the webhook, so the last place is its workspace's.
    addWebhook(r.storage, "webhook");
    running.push("webhook");
    await addAutomations(r.h, OWNER, "a-plain", IDENTITY);
    await addAutomations(r.h, OWNER, "b-plain", IDENTITY);
    vi.spyOn(r.storage, "postNotice").mockImplementationOnce(() => {
      throw new Error("The notice did not save.");
    });
    expect(new Set(s.wanted())).toEqual(new Set(running));
    await vi.waitFor(() => expect(told(), "one failure stops no other").toEqual(["b-plain"]));
    expect(s.errors).toHaveLength(1);
    s.wanted();
    await vi.waitFor(() => expect(told().toSorted()).toEqual(["a-plain", "b-plain"]));
    expect(notices(r.storage, OWNER)[0]).toMatchObject({
      title: "This workspace's automations are waiting",
      body: expect.stringContaining("or choose one of your computers to run them"),
    });

    const toLaptop = (workspaceId: string) => {
      const on = { workspaceId, ownerUserId: OWNER, nowMs: clock };
      const label = { server: { label: "My dohc server" } };
      r.storage.checkInAutomationComputer({ ...on, ...label, ...LAPTOP });
      r.storage.chooseAutomationHost({ ...on, ...label, installId: "laptop", generation: 1 });
      expect(new Set(s.wanted())).toEqual(new Set(running));
      return r.storage.automationHostRecord(workspaceId);
    };
    // The copy kept from before is closed and gets no place to open, so it could never hand over.
    const started = { installId: "laptop", handoverFrom: null, releasedThroughMs: clock };
    expect(toLaptop("b-plain")).toMatchObject(started);
    expect(toLaptop("running-1"), "one with a place opens").toMatchObject({
      handoverFrom: "server",
    });

    r.storage.joinAutomationWorkspace({ workspaceId: "a-plain", nowMs: 0, reasons: ["account"] });
    expect(new Set(s.wanted()), "a phone's visit takes no place").toEqual(new Set(running));
    inspectDatabase(storagePath(r.storage)).exec(
      "DELETE FROM sync_relay_automation_hosts WHERE workspace_id = 'running-0'",
    );
    expect(new Set(s.wanted())).toEqual(new Set(["a-plain", ...running.slice(1)]));
  });

  it("hands over from a copy that is still open, though it has no place", async () => {
    clock = at(8);
    const { storage, h, host } = await relay();
    await host("/check-in", LAPTOP);
    const s = await server(storage, h);
    await s.openReplica();
    await host("/choose", { installId: "laptop", generation: 1 });
    s.wanted();
    await vi.waitFor(() =>
      expect(storage.automationHostRecord(WORKSPACE)).toMatchObject({ handoverFrom: null }),
    );
    const kept = { workspaceId: WORKSPACE, ownerUserId: OWNER, generation: 3 };
    expect(storage.readAutomationGroupHandover(kept).groups).toEqual(
      groups(at(10, 30), "message-on-server"),
    );
  });

  describe("after a computer released a workspace to it", () => {
    /** The laptop ran the workspace, and releases it to the server through this time. */
    async function released(throughMs: number, write?: { asked: boolean; recordedAtMs: number }) {
      const r = await relay();
      const add = async (asked: boolean) => {
        if (write?.asked === asked)
          await addAutomations(r.h, OWNER, WORKSPACE, {}, write.recordedAtMs);
      };
      await r.host("/check-in", { ...LAPTOP, claim: false });
      await r.host("/choose", { installId: "laptop", generation: 0 });
      await add(false);
      await r.host("/choose", { installId: "server", generation: 1 });
      await add(true);
      const handover = { groups: groups(at(8), "m"), groupsWatched: 0, reach: reach("held", 1) };
      const release = { installId: "laptop", generation: 2, releasedThroughMs: throughMs };
      expect((await r.host("/release", { ...release, ...handover })).status).toBe(200);
      return r;
    }
    const ran = (fake: Fake) => fake.claims.flatMap((claim) => claim.run);

    it.each([false, true])(
      "runs the next due time when automations came before the release, by a clock ahead (handing over: %s)",
      async (asked) => {
        clock = at(9);
        const { storage, h } = await released(at(8, 59), { asked, recordedAtMs: at(9, 2) });
        // Not the workspace's first, so they start nothing over.
        const text = "version: 1\nautomations: []\n";
        await appendLog(h, OWNER, WORKSPACE, [
          moment("Notes/automations.yaml", text, { originSeq: 0 }),
        ]);
        clock = at(9, 1);
        const fake = await (await server(storage, h)).openReplica();
        await vi.waitFor(() => expect(ran(fake)).toEqual([at(9)]));
      },
    );

    it("runs no due time from before the workspace's first automations", async () => {
      clock = at(8);
      const { storage, h } = await released(at(8));
      clock = at(11, 2);
      await addAutomations(h, OWNER, WORKSPACE);
      clock = at(11, 3);
      const fake = await (await server(storage, h)).openReplica();
      await vi.waitFor(() => expect(fake.claims).toEqual([{ run: [], throughMs: at(11, 2) }]));
      expect(notices(storage, OWNER)).toEqual([]);
    });

    it.each(["had not opened", "was lost"])(
      "reports what the first automations missed while its copy %s, though a webhook came first",
      async (copy) => {
        clock = at(8);
        const { storage, h } = await released(at(8));
        storage.claimWorkspaceIdentity({ workspaceId: WORKSPACE, ...IDENTITY });
        addWebhook(storage, WORKSPACE);
        const join = { workspaceId: WORKSPACE, nowMs: clock, reasons: ["automation"] } as const;
        storage.joinAutomationWorkspace(join);
        clock = at(8, 50);
        await addAutomations(h, OWNER, WORKSPACE, IDENTITY);
        if (copy === "was lost") {
          const first = await server(storage, h);
          await first.openReplica();
          await first.run.close();
          const lost = { workspaceId: WORKSPACE, incarnation: 1, nowMs: clock };
          expect(storage.replaceLostAutomationReplica(lost)).toMatchObject({ incarnation: 2 });
        }

        clock = at(11, 30);
        const incarnation = copy === "was lost" ? 2 : 1;
        const fake = await (await server(storage, h, { incarnation })).openReplica();
        await vi.waitFor(() => expect(fake.claims.at(-1)?.throughMs).toBe(at(11, 30)));
        expect(ran(fake)).toEqual([]);
        expect(notices(storage, OWNER)).toMatchObject([{ title: "Hourly skipped 3 times" }]);
      },
    );
  });
});

describe("a server that pushes its copy of a workspace", () => {
  it("never captures a quarantined draft its owner has not asked to try again, nor confirms a run's changes sent while it waits", async () => {
    clock = at(8);
    const { storage, h } = await relay();
    const binding = {
      workspaceId: WORKSPACE,
      mainVersionId: "main",
      objectId: "record",
      lineageClaimId: "a".repeat(64),
      currentPath: "Tasks/one.md",
      selectorPaths: ["Tasks"],
      restoreFenceGeneration: 0,
    };
    const draft = { binding, pendingBytes: 10, state: "quarantined", outboxId: "outbox" };
    const capture = vi.fn(async () => {
      throw new Error("Device delivery is unavailable.");
    });
    // The engine lists a quarantined draft as pending only while its owner's Try again waits.
    const client = {
      ownerYDocListDrafts: vi.fn(async (_request: unknown, input: { pendingOnly?: boolean }) => ({
        drafts: input.pendingOnly ? [] : [draft],
        next: null,
      })),
    };
    vi.spyOn(storage, "automationRecordBinding").mockReturnValue({ binding });
    const readHead = vi.spyOn(OwnerYDocOutbox.prototype, "readHead").mockResolvedValue({
      outboxId: "outbox",
      binding,
      baseUpdate: Uint8Array.of(0, 0),
      baseUpdateDigest: binding.lineageClaimId,
      state: "quarantined",
      pendingBytes: 10,
      oldestEntryAtMs: 1,
      quarantineReason: "invalid-update",
      observedBinding: null,
      retryDeliveryId: null,
      entry: {
        appendKey: "key",
        sequence: 1,
        deliveryId: "delivery",
        updateDigest: "b".repeat(64),
        update: Uint8Array.of(0, 0),
        byteLength: 2,
        createdAtMs: 1,
      },
    });
    const drained = vi.spyOn(OwnerYDocOutboxDrainer.prototype, "drainOnce");
    const currentBinding = vi.mocked(storage.automationRecordBinding);
    const s = await server(storage, h, {
      client: client as unknown as EngineClient,
      recordDelivery: { namespace: "relay", capture },
    });
    const { options } = await s.openReplica();
    const held = payRunRecord("claim-held");
    options.beforeEffect!(held, setStatus(0));
    const syncs = s.sync.mock.calls.length;
    options.onRunEnded!(held);
    // Closing waits for the sync that began after the run ended, which leaves it on record.
    await vi.waitFor(() => expect(s.sync.mock.calls.length).toBeGreaterThan(syncs));
    await s.run.close();
    expect(storage.endedAutomationServerRuns({ workspaceId: WORKSPACE, incarnation: 1 })).toEqual([
      expect.objectContaining({ claimId: "claim-held" }),
    ]);
    expect(await drained.mock.results[0]!.value).toBe("frozen");
    expect(readHead).toHaveBeenCalledWith("outbox");
    expect(capture).not.toHaveBeenCalled();
    const delivering = s.errors.filter(([context]) =>
      context.startsWith("deliver an automation record"),
    );
    expect(delivering.length).toBeGreaterThan(0);
    // The server log prints the context, so it names the workspace and not the record's path.
    expect(delivering).toEqual(
      delivering.map(() => [
        `deliver an automation record in workspace "${WORKSPACE}"`,
        expect.objectContaining({ message: UNDELIVERED }),
      ]),
    );
    drained.mockRestore();
    readHead.mockRestore();
    currentBinding.mockRestore();
  });
});

describe("the owner's routes to the server's runs", () => {
  async function owned(changesPerOwner = 60) {
    clock = at(8);
    const storage = await testStorage();
    let serverRuns: ServerRuns | undefined;
    const h = testHandler(storage, {
      nowMs: () => clock,
      automationServer: { label: "My dohc server" },
      serverRuns: () => serverRuns,
      automationHostRateLimiter: new TokenBucketLimiter(changesPerOwner, 1, 10),
    });
    await claimWorkspace(h, OWNER, WORKSPACE);
    await addAutomations(h, OWNER, WORKSPACE);
    storage.claimWorkspaceIdentity({
      workspaceId: WORKSPACE,
      replicationEpoch: "epoch-1",
      streamIdentity: "stream-1",
    });
    storage.joinAutomationWorkspace({ workspaceId: WORKSPACE, nowMs: 0, reasons: ["automation"] });
    const s = await server(storage, h);
    serverRuns = s.run.runs;
    const call = async (
      userId: string,
      action: string,
      body?: Record<string, unknown>,
      init: RequestInit = {},
    ) => {
      const response = await h(
        request(userId, `/sync/${WORKSPACE}/automation-server/${action}`, {
          ...(body ? jsonBody(body) : {}),
          ...init,
        }),
      );
      return { status: response.status, body: await json(response) };
    };
    return { storage, h, s, call };
  }

  it("answers the owner from the server's copy: runs, Try again, Undo, Stop and restore, and held steps", async () => {
    const { h, s, call } = await owned();
    // The server runs this workspace's automations.
    await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/automation-host/check-in`,
        jsonBody({ installId: "laptop", label: "Laptop", claim: true }),
      ),
    );
    const fake = await s.openReplica();
    fake.holds.push(HELD);
    s.sync.mockImplementation(async () => {
      fake.asked.push("sync");
    });
    const runs = await call(OWNER, `runs?automationId=${encodeURIComponent(PRESSED)}`);
    expect(runs).toMatchObject({
      status: 200,
      body: { ok: true, runs: [{ claimId: "claim-1", state: "failed" }] },
    });
    expect(
      await call(OWNER, "retry", { automationId: PRESSED, claimId: "claim-1", startOver: false }),
    ).toMatchObject({ status: 200, body: { ok: true, status: "queued" } });
    expect(
      await call(OWNER, "undo", { automationId: PRESSED, claimId: "claim-1", deletes: null }),
    ).toMatchObject({ status: 200, body: { ok: true, status: "undone", reverted: 1 } });
    const change = { automationId: PRESSED, claimId: "claim-1", recordId: "rec-1", field: "Paid" };
    expect(await call(OWNER, "apply", change)).toMatchObject({
      status: 200,
      body: { ok: true, status: "applied", field: "Paid", shared: "pending" },
    });
    expect(await call(OWNER, "apply", { ...change, field: "" })).toMatchObject({ status: 400 });
    expect(await call(OWNER, "apply", { ...change, field: " Paid " })).toMatchObject({
      status: 200,
    });
    const definitions = [
      { collectionPath: "Budget", id: "pay", definitionHash: "0123456789abcdef" },
    ];
    expect(
      await call(OWNER, "restore", { definitions, again: false, retentionId: "restore-test" }),
    ).toMatchObject({ status: 200, body: { ok: true, undone: 1, left: 0, reverted: 1 } });
    expect(await call(OWNER, "holds")).toMatchObject({
      status: 200,
      body: { ok: true, holds: [HELD] },
    });
    const allow = { automationId: PRESSED, definitionHash: HELD.definitionHash, step: "0", seq: 7 };
    expect(await call(OWNER, "allow", allow)).toMatchObject({
      status: 200,
      body: { ok: true, status: "confirmed" },
    });
    expect(await call(OWNER, "allow", { ...allow, seq: 6 })).toMatchObject({
      status: 200,
      body: { status: "changed" },
    });
    // The owner's route is the only one that asks for Try again, so a press
    // may run again. An Undo first brings the copy up to the relay, so it
    // keeps what anyone changed since.
    expect(fake.asked).toEqual([
      ["runs", PRESSED, undefined],
      ["retry", { automationId: PRESSED, claimId: "claim-1", startOver: false }, true],
      "sync",
      ["undo", { automationId: PRESSED, claimId: "claim-1", deletes: null }],
      "sync",
      "sync",
      ["apply", change],
      "sync",
      "sync",
      ["apply", { ...change, field: " Paid " }],
      "sync",
      "sync",
      ["restore", definitions, false],
      "sync",
      ["allow", allow],
      ["allow", { ...allow, seq: 6 }],
    ]);
    expect(await call(OWNER, "allow", { ...allow, seq: 99 })).toMatchObject({
      status: 400,
      body: { ok: false, error: "Add the secret HOOK in Settings, then allow this step." },
    });
    expect(
      await call(OWNER, "restore", { definitions: [], again: false, retentionId: "restore-test" }),
    ).toMatchObject({ status: 200, body: { ok: true, undone: 0, errorMessage: null } });
    expect(fake.asked.at(-1)).toEqual(["releaseRestore", "desktop:restore-test"]);
  });

  it("answers anyone else, a browser cookie, or a workspace with no copy here as if nothing were there", async () => {
    const { storage, h, s, call } = await owned();
    await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: "ana",
      paths: ["Tasks"],
      access: "edit",
    });
    const none = await call(OWNER, "holds");
    expect(none.status).toBe(404);
    const fake = await s.openReplica();
    for (const attempt of [
      await call("ana", "holds"),
      await call("ana", "undo", { automationId: PRESSED, claimId: "claim-1", deletes: null }),
      await call("ana", "apply", {
        automationId: PRESSED,
        claimId: "claim-1",
        recordId: "rec-1",
        field: "Paid",
      }),
      await call(OWNER, "holds", undefined, { headers: { cookie: "session=1" } }),
    ])
      expect(attempt).toEqual(none);
    expect(fake.asked).toEqual([]);
    inspectDatabase(storagePath(storage))
      .prepare(
        "UPDATE sync_relay_workspaces SET owner_user_id = 'someone-else' WHERE workspace_id = ?",
      )
      .run(WORKSPACE);
    expect(
      await call(OWNER, "undo", { automationId: PRESSED, claimId: "claim-1", deletes: null }),
    ).toEqual(none);
    expect(fake.asked).toEqual([]);
  });

  describe("after the server loses its host data", () => {
    const LOST_ERROR =
      "Your server lost its copy of this workspace and may not have sent this run's latest changes. Check the records it changed.";
    const runsOf = (query = "") => `runs?automationId=${encodeURIComponent(PRESSED)}${query}`;

    // Each start opens the server's copy of the workspace from its host
    // data. A higher incarnation is a copy rebuilt from empty host data.
    async function copies() {
      clock = at(8);
      const storage = await testStorage();
      let serverRuns: ServerRuns | undefined;
      const h = testHandler(storage, {
        nowMs: () => clock,
        automationServer: { label: "My dohc server" },
        serverRuns: () => serverRuns,
      });
      await claimWorkspace(h, OWNER, WORKSPACE);
      await addAutomations(h, OWNER, WORKSPACE);
      storage.claimWorkspaceIdentity({
        workspaceId: WORKSPACE,
        replicationEpoch: "epoch-1",
        streamIdentity: "stream-1",
      });
      storage.joinAutomationWorkspace({
        workspaceId: WORKSPACE,
        nowMs: 0,
        reasons: ["automation"],
      });
      // The server runs this workspace's automations.
      await h(
        request(
          OWNER,
          `/sync/${WORKSPACE}/automation-host/check-in`,
          jsonBody({ installId: "laptop", label: "Laptop", claim: true }),
        ),
      );
      const call = async (action: string, body?: Record<string, unknown>) => {
        const response = await h(
          request(
            OWNER,
            `/sync/${WORKSPACE}/automation-server/${action}`,
            body ? jsonBody(body) : {},
          ),
        );
        return { status: response.status, body: await json(response) };
      };
      const start = async (incarnation: number) => {
        const s = await server(storage, h, { incarnation });
        serverRuns = s.run.runs;
        return { ...s, fake: await s.openReplica() };
      };
      return { storage, call, start };
    }

    it("shows the owner which runs' changes the lost copy may not have sent", async () => {
      const { storage, call, start } = await copies();
      const first = await start(1);
      const { beforeEffect, onRunEnded } = first.fake.options;
      const sent = payRunRecord("claim-sent"),
        notified = payRunRecord("claim-notified"),
        unsent = payRunRecord("claim-unsent");
      beforeEffect!(sent, setStatus(0));
      beforeEffect!(notified, {
        kind: "notice",
        name: "Tell",
        notice: {
          noticeId: "n-claim-notified",
          kind: "automation-notify",
          title: "Paid",
          body: "Paid",
          target: { path: "Tasks/a.md", automation: PRESSED, run: "claim-notified" },
          recipientUserId: OWNER,
        },
      });
      clock = at(8, 5);
      beforeEffect!(unsent, setStatus(0));
      onRunEnded!(sent);
      onRunEnded!(notified);
      // The run's end is on record now, and the sync it started confirms it.
      await vi.waitFor(() =>
        expect(
          storage.endedAutomationServerRuns({ workspaceId: WORKSPACE, incarnation: 1 }),
        ).toEqual([]),
      );

      await first.run.close();
      clock = at(9);
      const second = await start(2);
      const lostRun = {
        claimId: "claim-unsent",
        state: "failed",
        createdAtMs: at(8),
        updatedAtMs: at(8, 5),
        writes: [],
        unsentChangesLost: true,
        error: LOST_ERROR,
      };
      await vi.waitFor(() =>
        expect(notices(storage, OWNER)).toEqual([
          expect.objectContaining({
            kind: "automation-failed",
            title: 'Automation "Pay" may have lost changes',
            body: LOST_ERROR,
            target: { automation: PRESSED, run: "claim-unsent", path: "Tasks/automations.yaml" },
          }),
        ]),
      );
      const listed = await call(runsOf());
      expect(listed).toMatchObject({
        status: 200,
        body: { runs: [{ claimId: "claim-1" }, lostRun], next: null },
      });
      expect(listed.body.runs).toHaveLength(2);
      expect(await call(runsOf("&claimId=claim-unsent"))).toMatchObject({
        status: 200,
        body: { run: lostRun },
      });
      expect(
        await call("retry", { automationId: PRESSED, claimId: "claim-unsent", startOver: false }),
      ).toMatchObject({
        status: 200,
        body: {
          status: "refused",
          reason:
            "Your server lost this run's history with its copy of the workspace, so it will not run this again.",
        },
      });

      await second.run.close();
      await start(2);
      expect(await call(runsOf("&claimId=claim-unsent"))).toMatchObject({ body: { run: lostRun } });
      expect(notices(storage, OWNER)).toHaveLength(1);
    });
  });
});
