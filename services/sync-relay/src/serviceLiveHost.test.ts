import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import * as Y from "yjs";
import { openEmptyRelayTestDeployment } from "./testing/emptyRelayDeployment.js";
import { startServiceLiveHost, type ServiceWorkspace } from "./serviceLiveHost.js";
import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import { createNamedFrameChanges } from "./liveHostChanges.js";
import { HeldReadBusyError } from "./liveHostRequests.js";
import { captureOwnerLiveFrameHost } from "./namedLiveFrameHost.js";
import type { LiveHostConnectionCoordinate } from "./storage.js";
import type { StorageContext } from "./storage/context.js";
import { readServiceActivationRetirement } from "./storage/serviceActivationRetirement.js";
import { type ServiceHostRetirementPreparation } from "./storage/serviceHostEnrollment.js";
import { preparedStop } from "./liveTickets.test-helper.js";
import { LiveCommittedDeliveryStore } from "./storage/liveCommittedDelivery.js";
import { initialAcceptedHistoryDigest } from "./liveAcceptedHistory.js";
import { ServiceActivationDriver } from "./serviceActivationDriver.js";
import { startSelfHostedLiveHost } from "./selfHostedLiveHost.js";
import { liveEditors } from "./liveEditors.js";
import { createHeldDocumentRoutes } from "./heldDocumentRoutes.js";
import type { NativeOwnerActivation } from "@dohc/workspace-engine-client/daemon";
import {
  markdownToYDoc,
  yDocToMarkdown,
} from "../../../packages/ydoc-projection/src/import-export.js";
import {
  createLiveMarkdownJournalValidator,
  createLiveMarkdownRegistrationValidator,
} from "../../../packages/ydoc-projection/src/liveDocumentValidation.js";
import {
  releasedLineageBindingDigest,
  type HostedWindow,
  type ReleasedLineageBinding,
} from "@dohc/workspace-engine-client/relay-wire";
import bindingVectors from "../../../packages/workspace-engine-client/src/relay/releasedLineageBindingVectors.json" with { type: "json" };
import { validateOrdinaryActivation } from "./storage/ordinaryActivationValidation.js";
import { policy as validationPolicy } from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, rm: vi.fn(original.rm) };
});
vi.mock("@dohc/workspace-engine-client/daemon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@dohc/workspace-engine-client/daemon")>()),
  createEngineClient: spawn,
}));
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.mocked(rm).mockReset();
  for (const close of cleanup.splice(0).reverse()) await close();
  spawn.mockReset();
});

// `selfHosted` provisions the host ID the self-host supervisor provisions, so the supervisor can run this host.
async function fixture({ selfHosted = false, requestDeadlineMs = 1000 } = {}) {
  const root = await mkdtemp(join(tmpdir(), "service-host-test-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const deploymentConfig = join(root, "deployment.json");
  const deployment = openEmptyRelayTestDeployment({
    configPath: deploymentConfig,
    relayPath: join(root, "relay", "relay.sqlite"),
    continuityDirectory: join(root, "continuity"),
  });
  const hostId = selfHosted ? `self-host-${deployment.history.namespace}` : "service";
  deployment.storage.provisionLiveHostControl({
    mode: "service",
    hostId,
    updatedAtMs: 1,
    guard() {},
  });
  const config = {
    version: 1,
    engineExecutable: process.execPath,
    hostId,
    instanceId: "instance",
    workspaces: [{ root: workspace, workspaceId: "workspace", maxRegistrations: 8 }],
    ingress: {
      aggregateBytes: 200_000_000,
      applicationWorkingReserveBytes: 50_000_000,
      maxUploads: 2,
      uploadDeadlineMs: 1000,
    },
    client: {
      aggregateBytes: 200_000_000,
      maxUploads: 2,
      connectTimeoutMs: 1000,
      requestDeadlineMs,
    },
  };
  const configPath = join(root, "service.json");
  const save = () => writeFile(configPath, JSON.stringify(config));
  await save();
  let closed = false;
  const closeStorage = () => {
    if (!closed) {
      deployment.storage.close();
      closed = true;
    }
  };
  cleanup.push(async () => {
    closeStorage();
    await rm(root, { recursive: true, force: true });
  });
  const passEnds = new Set<() => void>();
  return {
    trustedAccount: (accountId: string) => ({ accountId, name: "Owner name" }),
    ...deployment,
    root,
    config,
    configPath,
    save,
    closeStorage,
    passEnds,
    onPass: () => {
      for (const listener of [...passEnds]) listener();
    },
  };
}
function afterPasses(f: { passEnds: Set<() => void> }, count = 1) {
  let ended = 0;
  return new Promise<void>((resolve) => {
    // The first pass to end may have begun before the call.
    const listener = () => {
      if (++ended > count) {
        f.passEnds.delete(listener);
        resolve();
      }
    };
    f.passEnds.add(listener);
  });
}
function seedRows(db: InstanceType<typeof DatabaseSync>, write: () => void) {
  db.exec("BEGIN");
  try {
    write();
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}
function clientFrom(options: { env: Record<string, string> }) {
  const nativePath = options.env.DOHC_ENGINE_LIVE_HOST_CONFIG!;
  const config = JSON.parse(readFileSync(nativePath, "utf8"));
  const client = {
    sendRequest: vi.fn(async (request?: { method: string }) =>
      request?.method === "sync.createHostedReplica"
        ? { result: { hosted: true } }
        : {
            result: {
              relayNamespace: config.relayNamespace,
              host: config.host,
              workspaces: config.workspaces.map((row: { workspaceId: string }) => ({
                workspaceId: row.workspaceId,
                workspaceHandle: "actual-open-handle",
              })),
            },
          },
    ),
    close: vi.fn(),
    waitForExit: vi.fn(async () => {}),
    onEvent: vi.fn(() => () => {}),
  };
  return { client, config, nativePath };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const hostedPass = (overrides: Record<string, unknown> = {}) => ({
  fetched: 0,
  applied: 0,
  refused: 0,
  skipped: 0,
  conflictsOpened: 0,
  hasMore: false,
  pendingCursor: { kind: "hosted", token: "pending" },
  changedPaths: [],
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
  ...overrides,
});
const hostedCommit = (overrides: Record<string, unknown> = {}) => ({
  committed: true,
  hasMore: false,
  retirement: null,
  departed: [],
  departedThrough: null,
  sharingDeclined: [],
  ...overrides,
});
const pushReply = {
  status: "complete",
  hasMore: false,
  pushed: 0,
  sharingDeclined: [],
  ownerAdmissionPending: [],
};

it("refuses forged engine discovery before opening relay admission", async () => {
  const f = await fixture();
  let captured!: ReturnType<typeof clientFrom>;
  spawn.mockImplementation(async (options) => {
    captured = clientFrom(options);
    captured.client.sendRequest.mockImplementation(async () => ({
      result: { relayNamespace: "foreign", host: captured.config.host, workspaces: [] },
    }));
    return captured.client;
  });
  await expect(startServiceLiveHost(f)).rejects.toThrow("identity mismatch");
  expect(captured.client.close).toHaveBeenCalledTimes(1);
  expect(existsSync(captured.nativePath)).toBe(false);
  expect(f.storage.getLiveHostControl()?.admissionState).toBe("closed");
});

it("closes the daemon immediately when storage loses continuity standing", async () => {
  const f = await fixture();
  let captured!: ReturnType<typeof clientFrom>;
  spawn.mockImplementation(async (options) => {
    captured = clientFrom(options);
    return captured.client;
  });
  const host = await startServiceLiveHost(f);
  f.closeStorage();
  expect(host.invalidated.aborted).toBe(true);
  expect(captured.client.close).toHaveBeenCalledTimes(1);
  await host.close();
  expect(existsSync(captured.nativePath)).toBe(false);
});

async function configureActivation(f: Awaited<ReturnType<typeof fixture>>, limits = {}) {
  Object.assign(f.config.workspaces[0]!, {
    hostedReplication: {
      relay: { baseUrl: "https://relay.example", bearerToken: "service-token" },
      identity: { replicationEpoch: "epoch", streamIdentity: "stream" },
      maxPagesPerPull: 1,
    },
  });
  Object.assign(f.config, {
    adoption: {
      maxBytes: 1_000_000,
      maxEvents: 10,
      ownerOutbox: { maxPendingBytes: 1_000_000, maxPendingAgeMs: 60_000 },
    },
    settlement: { maxApplicationsPerSettlement: 8 },
    sync: {
      policy: {
        maxReadBytes: 1_000_000,
        maxOutputBytes: 1_000_000,
        maxClientVectorBytes: 1000,
        maxHostVectorBytes: 1000,
      },
      workingReserveBytes: 1_000_000,
    },
    activation: {
      targets: [{ workspaceId: "workspace", path: "file.md" }],
      maxCaptureBytes: 1_000_000,
      maxEntriesPerDrain: 10,
      maxBytesPerDrain: 1_000_000,
      maxDocumentsPerPass: 1,
      pollIntervalMs: 60_000,
      idlePollIntervalMs: 1,
      passDeadlineMs: 1000,
      idleUnloadMs: 600_000,
      idleRetryMs: 30_000,
      validation: {
        maxStructVisits: 1000,
        maxValueNodeVisits: 1000,
        maxDecodedPayloadByteVisits: 1000,
        maxStructClientGroupVisits: 1000,
        maxDeleteClientGroupVisits: 1000,
        maxDeleteIntervalVisits: 1000,
        maxIndexOperations: 1000,
      },
      ...limits,
    },
  });
  await f.save();
}

it("joins deadline-expired activation work before removing the native directory", async () => {
  const f = await fixture(),
    entered = deferred<AbortSignal>();
  const settled = deferred<Awaited<ReturnType<ServiceActivationDriver["activate"]>>>();
  await configureActivation(f, { passDeadlineMs: 10 });
  let captured!: ReturnType<typeof clientFrom>;
  const order: string[] = [];
  spawn.mockImplementation(async (options) => {
    captured = clientFrom(options);
    captured.client.waitForExit.mockImplementation(async () => {
      order.push("exit");
    });
    return captured.client;
  });
  const activate = vi
    .spyOn(ServiceActivationDriver.prototype, "activate")
    .mockImplementation((_target, signal) => {
      entered.resolve(signal);
      return settled.promise.then((result) => {
        order.push("settled");
        return result;
      });
    });
  const host = await startServiceLiveHost(f),
    signal = await entered.promise;
  await new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const closed = vi.fn(),
    closes = [host.close().then(closed), host.close().then(closed)];
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(signal.aborted).toBe(true);
    expect(closed).not.toHaveBeenCalled();
    expect(captured.client.close).toHaveBeenCalledTimes(1);
    expect(captured.client.waitForExit).not.toHaveBeenCalled();
    expect(existsSync(captured.nativePath)).toBe(true);
    expect(activate).toHaveBeenCalledTimes(1);
  } finally {
    settled.resolve({ kind: "pending", reason: "finished" });
    await Promise.all(closes);
    activate.mockRestore();
  }
  expect(closed).toHaveBeenCalledTimes(2);
  expect(captured.client.waitForExit).toHaveBeenCalledTimes(1);
  expect(order).toEqual(["settled", "exit"]);
  expect(existsSync(captured.nativePath)).toBe(false);
});

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
type DrainLimits = { maxEntriesPerDrain?: number; maxBytesPerDrain?: number };
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type IdleClock = { nowMs: () => number; schedule: (atMs: number, fire: () => void) => () => void };

// A service owner whose activation completed under an earlier connection, as
// after a restart. The started host resumes it from real relay storage; only
// the engine is mocked. `park` holds the next engine request for one method.
// `maxApplications` is the settlement bound, which pages a retirement's applications. `limits` are the drain budgets.
// `pollIntervalMs` replaces the pause between passes, and `idleClock` the clock idle unloading reads and arms.
// `paced` puts the pauses on its manual clock, with its poll and idle intervals.
async function completedServiceOwner(
  options: {
    empty?: boolean;
    frameChanges?: boolean | ReturnType<typeof createNamedFrameChanges>;
    maxDocumentsPerPass?: number;
    polling?: boolean;
    adopted?: boolean;
    maxApplications?: number;
    limits?: DrainLimits;
    pollIntervalMs?: number;
    selfHosted?: boolean;
    idleClock?: IdleClock;
    paced?: Paced;
    nowMs?: () => number;
    requestDeadlineMs?: number;
  } = {},
) {
  const adopted = options.adopted ?? true;
  const f = await fixture({
      selfHosted: options.selfHosted,
      ...(options.requestDeadlineMs ? { requestDeadlineMs: options.requestDeadlineMs } : {}),
    }),
    raw = new DatabaseSync(join(f.root, "relay", "relay.sqlite"));
  cleanup.push(async () => raw.close());
  const policy = {
    maxStructVisits: 1_000_000,
    maxValueNodeVisits: 5_000_000,
    maxDecodedPayloadByteVisits: 100_000_000,
    maxStructClientGroupVisits: 1_000_000,
    maxDeleteClientGroupVisits: 1_000_000,
    maxDeleteIntervalVisits: 1_000_000,
    maxIndexOperations: 10_000_000,
  };
  const validateBaseline = createLiveMarkdownRegistrationValidator(policy),
    validateJournal = createLiveMarkdownJournalValidator(policy);
  const doc = markdownToYDoc("Original"),
    baselineBytes = Buffer.from(Y.encodeStateAsUpdate(doc));
  doc.getMap("frontmatter").set("title", "Edited");
  const fullState = Buffer.from(Y.encodeStateAsUpdate(doc));
  doc.destroy();
  const document = {
    workspaceId: "workspace",
    mainVersionId: "main" as const,
    objectId: "object",
    lineageClaimId: sha256(baselineBytes),
  };
  const validated = validateJournal({
    document,
    currentPath: "docs/a.md",
    checkpoint: baselineBytes,
    suffix: [],
    candidate: fullState,
  });
  const base = validateBaseline({ document, currentPath: "docs/a.md", checkpoint: baselineBytes });
  if (validated.kind !== "accepted" || base.kind !== "accepted")
    throw new Error("Invalid owner fixture.");
  const capture: NativeOwnerActivation = {
    activationId: `ordinary-activation-${"a".repeat(64)}`,
    sessionId: "native-session",
    baselineBytes,
    fullState,
    source: {
      version: 1,
      relayDatabaseNamespace: f.history.namespace,
      ...document,
      currentPath: "docs/a.md",
      replicationEpoch: "epoch",
      streamIdentity: "stream",
      committedCursor: 3,
      baseOriginId: "origin",
      baseOriginSeq: 1,
      baseRelaySeq: 2,
      sourceMomentId: `moment-ydoc-apply-${sha256(Buffer.from(["workspace", "main", "object", "docs/a.md", "origin", "2"].join("\0")))}`,
      sourceDigest: validated.evidence.projectedMarkdownSha256,
      sourceByteLength: validated.evidence.projectedMarkdownByteLength,
      nativeHeadSequence: 2,
      fullStateDigest: sha256(fullState),
      fullStateByteLength: fullState.length,
    },
  };
  seedRows(raw, () => {
    raw.exec(
      "INSERT INTO sync_relay_workspaces(workspace_id,owner_user_id,created_at_ms,replication_epoch,stream_identity) VALUES ('workspace','owner',0,'epoch','stream')",
    );
    const log = raw.prepare(
      "INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms) VALUES ('workspace','origin',?,?,?,?)",
    );
    log.run(
      0,
      "moment.append",
      JSON.stringify({
        versionId: "main",
        objectId: "object",
        momentId: "original-moment",
        path: "docs/a.md",
        operation: "write",
        payloadAfterPath: "docs/a.md",
        payloadAfterContentKind: "text",
        payloadAfterBlobSha256: base.evidence.projectedMarkdownSha256,
        payloadAfterByteLength: base.evidence.projectedMarkdownByteLength,
      }),
      0,
    );
    log.run(
      1,
      "ydoc.update",
      JSON.stringify({
        versionId: "main",
        objectId: "object",
        path: "docs/a.md",
        contentKind: "richdoc",
        isBaseState: true,
        lineageClaimId: document.lineageClaimId,
        updateBlobSha256: document.lineageClaimId,
      }),
      1,
    );
    log.run(
      2,
      "ydoc.update",
      JSON.stringify({
        versionId: "main",
        objectId: "object",
        path: "docs/a.md",
        contentKind: "richdoc",
        isBaseState: false,
        lineageClaimId: document.lineageClaimId,
        updateBlobSha256: sha256(fullState),
      }),
      2,
    );
    const blob = raw.prepare(
      "INSERT INTO sync_relay_blobs(workspace_id,sha256,byte_length,content) VALUES ('workspace',?,?,?)",
    );
    blob.run(document.lineageClaimId, baselineBytes.length, baselineBytes);
    blob.run(sha256(fullState), fullState.length, fullState);
    raw
      .prepare(
        "INSERT INTO sync_relay_object_moments(workspace_id,object_id,relay_seq,moment_id,version_id,path,blob_sha256,content_kind,byte_length,recorded_at_ms) VALUES ('workspace','object',1,'original-moment','main','docs/a.md',?,'text',?,0)",
      )
      .run(base.evidence.projectedMarkdownSha256, base.evidence.projectedMarkdownByteLength);
    raw
      .prepare(
        "INSERT INTO sync_relay_shares(share_id,workspace_id,granter_user_id,selector_json,created_at_ms) VALUES ('share','workspace','owner',?,0)",
      )
      .run(JSON.stringify({ paths: ["docs"], versionId: null }));
    raw.exec(
      "INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id) VALUES ('grant','share','user','reader',NULL,'edit',1,'active',0,NULL,NULL)",
    );
  });

  // Complete the activation under the earlier connection: adoption, seed, native application. Without `adopted` it is only prepared.
  const earlier = {
    mode: "service" as const,
    hostId: f.config.hostId,
    hostEpoch: f.storage.getLiveHostControl()!.hostEpoch,
    instanceId: "instance",
    connectionId: "earlier",
  };
  const actor = { kind: "owner" as const, userId: "owner" },
    store = f.storage.createServiceActivationStore(f.history);
  await store.prepare({
    capture,
    host: earlier,
    registeredAtMs: 3,
    guard() {},
    validate: async (work) => validateOrdinaryActivation(work, policy),
    bounds: { maxCaptureBytes: 1_000_000, maxBytesPerDrain: 1_000_000 },
  });
  const access = store.pending(document, earlier),
    delivery = f.storage.createLiveCommittedDeliveryStore(f.history, access);
  if (adopted) {
    const adoption = delivery.captureOwnerCut({
      host: earlier,
      document,
      actor,
      adoptionId: capture.activationId,
      expectedLocalSequence: 2,
      maxBytes: 1_000_000,
      maxEvents: 100,
      throughCursor: 0,
    });
    delivery.acknowledgeOwnerAdoption(adoption, {
      adoptionId: capture.activationId,
      localYDocSequence: 2,
      terminalCursor: 0,
      adoptionReplayed: false,
    });
    const current = f.storage.resolveCurrentLiveDocumentBinding({ document, actor }, access),
      cut = f.storage.readLiveUpdateJournalCut({ document });
    if (current.kind !== "current" || cut.kind !== "cut")
      throw new Error("Missing activation authority.");
    const seed = validateJournal({
      document,
      currentPath: current.binding.currentPath,
      checkpoint: cut.cut.checkpoint.bytes,
      suffix: cut.cut.suffix.map((row) => row.bytes),
      candidate: fullState,
    });
    f.storage.commitLiveUpdateJournal(
      {
        host: earlier,
        actor,
        expectedAuthority: current.authority,
        metadata: { deliveryId: "seed", updateDigest: sha256(fullState), binding: current.binding },
        cutToken: cut.cut,
        validation: seed,
        updateBytes: fullState,
        receivedAtMs: 4,
      },
      access,
    );
    const owner = delivery.openOwnerDelivery({ host: earlier, document, actor }),
      event = delivery.nextOwnerApplication(owner)!;
    delivery.acknowledgeOwnerDeliveryApplication(owner, {
      ...event.metadata.accepted.receipt,
      localYDocSequence: 2,
      applicationReplayed: false,
    });
    store.complete({
      document,
      host: earlier,
      access,
      nativeState: { adoptionId: capture.activationId, pendingBytes: 0 },
      nowMs: Date.now(),
      guard() {},
    });
  }

  const target = { workspaceId: "workspace", path: "docs/a.md" };
  // An empty host activates documents it gains on its next pass. It and a polling host pass every 20 ms.
  await configureActivation(f, {
    targets: options.empty ? [] : [target],
    passDeadlineMs: 10_000,
    validation: policy,
    ...(options.pollIntervalMs
      ? { pollIntervalMs: options.pollIntervalMs }
      : options.empty || options.polling
        ? { pollIntervalMs: 20 }
        : {}),
    ...(options.paced
      ? { pollIntervalMs: options.paced.poll, idlePollIntervalMs: options.paced.ceiling }
      : {}),
    ...(options.maxDocumentsPerPass ? { maxDocumentsPerPass: options.maxDocumentsPerPass } : {}),
    ...options.limits,
  });
  const workspace = f.config.workspaces[0]! as ServiceWorkspace;
  if (options.maxApplications)
    Object.assign(f.config, {
      settlement: { maxApplicationsPerSettlement: options.maxApplications },
    });
  if (options.empty) f.config.workspaces = [];
  await f.save();

  let parked:
    | {
        method: string;
        entered: ReturnType<typeof deferred<void>>;
        release: ReturnType<typeof deferred<void>>;
      }
    | undefined;
  const requestListeners = new Set<(method: string) => void>();
  // Queued unload replies, or errors that lose them. `replies` overrides every hosted pass, commit and push until a test changes it.
  // With `heldPerPass` and `departedPerPass`, a pass and its commit list at most that many, as when the rest do not fit.
  // `loseCommit` loses the next commit's reply after the commit stood.
  const pushed = deferred<void>(),
    unloads: unknown[] = [];
  // `diverge` refuses each pull as diverged. `create` fails each create, as diverged when a relay is ahead at the replica's origin.
  const replies: {
    pass: Record<string, unknown>;
    commit: Record<string, unknown>;
    push: Record<string, unknown>;
    diverge?: boolean;
    heldPerPass?: number;
    departedPerPass?: number;
    loseCommit?: boolean;
    create?: "diverged" | Error;
  } = { pass: {}, commit: {}, push: {} };
  const divergence = (id: number) =>
    new EngineRequestError(id, {
      code: "INVALID_PARAMS",
      message: "relay-origin-diverged",
      retry: "no",
    } as never);
  // As the engine does, a list names the documents after where the pull asked, and says where it stops if cut.
  let departedAfter: string | undefined;
  const page = (ids: readonly string[], after: string | undefined, limit: number | undefined) => {
    const rest = ids.filter((id) => after === undefined || id > after),
      listed = rest.slice(0, limit ?? rest.length);
    return { listed, through: listed.length < rest.length ? listed.at(-1)! : null };
  };
  // What the engine applied of each accepted row, by delivery ID. `lost` loses each application's
  // reply and every ACK read after it, as when the engine applied a row the relay never recorded.
  // While `pending` is set, the engine answers each application pending and applies nothing.
  const applied = new Map<string, Record<string, unknown>>(),
    lost = { replies: false, pending: false };
  // Applied rows no settlement reached the file with yet. They keep the document's unload pending.
  const unsettled = new Set<string>();
  // Once set, each registration gets a new ID and retires the one before it, as the engine does.
  let registrations: { next: number; live: number } | undefined,
    registrationRefusal: Error | undefined;
  let registrationsByObject: Map<string, number> | undefined;
  const retired = (id: unknown) => registrations !== undefined && id !== registrations.live;
  const unavailable = (id: number) =>
    new EngineRequestError(id, {
      code: "INVALID_PARAMS",
      message: "live-registration-unavailable",
      retry: "no",
    } as never);
  // Whether the engine's settlement reaches the file. Until it does, the same terminal settles again.
  const settlement = { materialized: true };
  // The engine's side of a retirement. Reconciliation first asks the journal for each delivery in `unproven`, and
  // records each answer in `journals`. It then reports the adoption, if the activation adopted, and a page of what
  // it applied after the relay's tip, in journal order, and asks to settle until a retirement settled through all
  // of it. `refusal` refuses it. Release keeps its first boundary. An adopted activation releases only once its
  // document parked, which a commit listing it departed or settled output still `unpushed` prevents, and then only
  // once it settled through what it applied, unless `releasePending` names another reason. Native capture returns
  // `capture`, as a test sets for a successor, which adopts at its predecessor's boundary; `adoption` is what the
  // engine last adopted. `generation` is the restore generation the document's application binding has, once a
  // restore moved it past its queues'. `prepared` is the activation whose local appends a Stop's preparation blocks,
  // until its release, its retirement's reconciliation, or the end of the connection; `releaseFailure` fails each release.
  const engine: {
    refusal?: Error;
    boundary?: unknown;
    settledThrough?: number;
    reconciledThrough?: number;
    unproven: string[];
    journals: unknown[];
    unpushed: number;
    releasePending?: string;
    capture: NativeOwnerActivation;
    adoption: { activationId: string; throughCursor: number | null };
    generation?: number;
    abandonableSeed?: boolean;
    prepared?: Record<string, unknown>;
    prepareFailure?: Error;
    releaseFailure?: Error;
  } = {
    capture,
    unproven: [],
    journals: [],
    unpushed: 0,
    adoption: { activationId: capture.activationId, throughCursor: adopted ? 0 : null },
  };
  // The activation's own native queue, which delivery reads through its owner state once `outboxId` names it. Its entries
  // wait in order. A refused head quarantines it until a Try again names that head in `retryDeliveryId`, and acknowledging
  // that head resumes it. The engine never receives an acknowledgement of an entry `loseAcks` names, so the entry stays
  // queued, as when the relay accepted it and its receipt never reached the engine.
  type NativeEntry = { sequence: number; deliveryId: string; update: Buffer };
  const NATIVE = "native-outbox";
  const native: {
    outboxId: string | null;
    binding?: unknown;
    entries: NativeEntry[];
    nextSequence: number;
    state: "active" | "quarantined";
    retryDeliveryId: string | null;
    loseAcks: Set<string>;
  } = {
    outboxId: null,
    entries: [],
    nextSequence: 1,
    state: "active",
    retryDeliveryId: null,
    loseAcks: new Set(),
  };
  const nativeBytes = () => native.entries.reduce((sum, entry) => sum + entry.update.length, 0);
  // One page of the native queue's snapshot, as the engine reads it: each part whole, entries in order after the header.
  const nativePage = (params: Record<string, unknown>) => {
    const header = {
      outboxId: NATIVE,
      binding: native.binding,
      baseUpdateDigest: document.lineageClaimId,
      baseByteLength: 1,
      state: native.state,
      pendingBytes: nativeBytes(),
      pendingEntryCount: native.entries.length,
      nextSequence: native.nextSequence,
      oldestEntryAtMs: native.entries.length ? 1 : null,
      quarantineReason: native.state === "quarantined" ? "invalid-update" : null,
      observedBinding: null,
      retryDeliveryId: native.retryDeliveryId,
    };
    const snapshot = sha256(Buffer.from(JSON.stringify(header))),
      cursor = (part: string, sequence = 0) => ({ snapshot, part, sequence, offset: 0 });
    const requested = (params.cursor as ReturnType<typeof cursor> | undefined) ?? cursor("header");
    if (requested.snapshot !== snapshot) return { kind: "readChanged" };
    const first = native.entries[0],
      at = native.entries.findIndex((entry) => entry.sequence === requested.sequence);
    const entry = native.entries[at],
      following = native.entries[at + 1];
    const live = {
      firstEntryCursor: first ? cursor("entryHeader", first.sequence) : null,
      frozenAtRefusedSeed: false,
      checkpointDigest: null,
      recoveryCheckpointDigest: null,
    };
    if (requested.part !== "header" && requested.part !== "base" && !entry)
      return { kind: "readChanged" };
    const [bytes, nextCursor] =
      requested.part === "header"
        ? ([Buffer.from(JSON.stringify({ ...header, ...live })), cursor("base")] as const)
        : requested.part === "base"
          ? ([Buffer.from([1]), live.firstEntryCursor] as const)
          : requested.part === "entryHeader"
            ? ([
                Buffer.from(
                  JSON.stringify({
                    sequence: entry!.sequence,
                    appendKey: `append-${entry!.deliveryId}`,
                    deliveryId: entry!.deliveryId,
                    updateDigest: sha256(entry!.update),
                    byteLength: entry!.update.length,
                    createdAtMs: 1,
                  }),
                ),
                cursor("update", entry!.sequence),
              ] as const)
            : ([
                entry!.update,
                following ? cursor("entryHeader", following.sequence) : null,
              ] as const);
    return {
      kind: "page",
      ...requested,
      totalBytes: bytes.length,
      digest: sha256(bytes),
      bytesBase64: bytes.toString("base64"),
      nextCursor,
    };
  };
  // The bytes delivery reads for the queue's head now: its header, entry header and update pages.
  const nativeHeadBytes = () => {
    let read = 0,
      cursor: unknown;
    for (let page = 0; page < 3; page++) {
      const answer = nativePage(cursor === undefined ? {} : { cursor }) as {
        bytesBase64: string;
        nextCursor: { part: string } | null;
      };
      read += answer.bytesBase64.length;
      // Delivery skips the base part.
      cursor =
        page === 0
          ? { ...answer.nextCursor, part: "entryHeader", sequence: native.entries[0]!.sequence }
          : answer.nextCursor;
    }
    return read;
  };
  const ownerBoundary = () => {
    const tip = JSON.parse(
      String(
        raw
          .prepare(
            "SELECT tip_receipt_json FROM sync_relay_live_delivery_owners WHERE object_id='object'",
          )
          .get()!.tip_receipt_json,
      ),
    );
    if (!tip)
      return {
        terminalReceipt: null,
        eventCount: 0,
        historyEvidenceDigest: initialAcceptedHistoryDigest(f.history.namespace, document),
      };
    const endpoint = raw
      .prepare(
        "SELECT accepted_event_count,accepted_evidence_digest FROM sync_relay_live_update_journal WHERE object_id='object' AND journal_cursor=?",
      )
      .get(tip.journalCursor)!;
    return {
      terminalReceipt: tip,
      eventCount: endpoint.accepted_event_count,
      historyEvidenceDigest: endpoint.accepted_evidence_digest,
    };
  };
  const membership: { method: string; workspace?: string; params: unknown }[] = [];
  // A refused queue the engine keeps, with one entry, as the host's own connection reads it.
  // A granted Try again keeps the document's unload pending, as the engine does.
  // Its head's append key tells an adoption seed from later work. Other queues the test adds keep their own state; the engine
  // answers one it no longer holds as not found. `checkpoint` is the accepted state a recovery copy reads.
  // A drained one holds no pending entry, as once the engine abandoned its seed.
  type KeptOutbox = {
    binding: unknown;
    state: string;
    retryDeliveryId: string | null;
    appendKey: string;
    checkpoint?: Buffer;
    drained?: boolean;
  };
  const keptOutbox: KeptOutbox = {
    binding: undefined,
    state: "quarantined",
    retryDeliveryId: null,
    appendKey: "append-1",
  };
  const keptOutboxes = new Map<string, KeptOutbox | null>();
  const outboxOf = (request: { id: number; params: Record<string, unknown> }) => {
    const found = keptOutboxes.get(String(request.params.outboxId));
    if (found === null)
      throw new EngineRequestError(request.id, {
        code: "INVALID_PARAMS",
        message: "owner-outbox-not-found",
        retry: "no",
      } as never);
    return found ?? keptOutbox;
  };
  // A queue holding its owner's refused adoption seed at the document's current restore generation, which no settlement passes.
  const seeded = (queue: KeptOutbox | null | undefined): queue is KeptOutbox =>
    queue?.binding !== undefined &&
    queue.state === "quarantined" &&
    queue.appendKey.startsWith("owner-adoption:") &&
    (engine.generation === undefined ||
      engine.generation ===
        (queue.binding as { restoreFenceGeneration: number }).restoreFenceGeneration);
  // Earlier stores open read-only for recovery, by workspace, at most one each as the engine allows.
  // Each serves its own queue, whose head's append key names its root.
  // A closing store reads nothing and keeps its workspace from opening another, as the engine's.
  const recoveryStores = new Map<string, { root: string; handle: string; closing?: boolean }>();
  let recoveryOpens = 0;
  // `loseOpen` loses the next open's answer after the engine opened the store; `failOpen` fails the next open before it opens;
  // `failClose` fails the next close before it closes; `preparing` answers that many recovery reads with `preparing`;
  // `failRead` fails the next recovery read, and `failCurrentRead` the next read of an attached store; while `worker`
  // is pending, the first close of a store times out and leaves it closing, and a later one waits for it.
  const recoveryFaults: {
    loseOpen?: boolean;
    failOpen?: Error;
    failClose?: Error;
    preparing?: number;
    failRead?: Error;
    failCurrentRead?: Error;
    worker?: Promise<void>;
  } = {};
  const keptPage = (
    request: { id: number; params: Record<string, unknown> },
    queue = outboxOf(request),
  ) => {
    const { params } = request;
    const header = {
        outboxId: params.outboxId,
        binding: queue.binding,
        baseUpdateDigest: (queue.binding as { lineageClaimId: string }).lineageClaimId,
        baseByteLength: 1,
        state: queue.state,
        pendingBytes: queue.drained ? 0 : 1,
        pendingEntryCount: queue.drained ? 0 : 1,
        nextSequence: 2,
        oldestEntryAtMs: 1,
        quarantineReason: "invalid-update",
        observedBinding: null,
        retryDeliveryId: queue.retryDeliveryId,
      },
      update = Buffer.from([7]);
    const snapshot = sha256(Buffer.from(JSON.stringify(header))),
      cursor = (part: string, sequence = 0) => ({ snapshot, part, sequence, offset: 0 });
    const requested = (params.cursor as ReturnType<typeof cursor> | undefined) ?? cursor("header");
    if (requested.snapshot !== snapshot) return { kind: "readChanged" };
    // Outside the snapshot, as the engine's: the frozen answer and the checkpoint a copy reads now, which
    // a copy of a queue holding a refused seed, at any restore generation, must hold.
    const checkpointDigest = queue.checkpoint ? sha256(queue.checkpoint) : null;
    const refusedSeed =
      queue.state === "quarantined" &&
      queue.appendKey.startsWith("owner-adoption:") &&
      queue.retryDeliveryId === null;
    const live = {
      firstEntryCursor: queue.drained ? null : cursor("entryHeader", 1),
      frozenAtRefusedSeed: seeded(queue) && queue.retryDeliveryId === null,
      checkpointDigest,
      recoveryCheckpointDigest: refusedSeed ? checkpointDigest : null,
    };
    if (requested.part === "checkpoint" && !queue.checkpoint) return { kind: "readChanged" };
    const [bytes, nextCursor] =
      requested.part === "header"
        ? ([Buffer.from(JSON.stringify({ ...header, ...live })), cursor("base")] as const)
        : requested.part === "checkpoint"
          ? ([queue.checkpoint!, null] as const)
          : requested.part === "entryHeader"
            ? ([
                Buffer.from(
                  JSON.stringify({
                    sequence: 1,
                    appendKey: queue.appendKey,
                    deliveryId: "refused",
                    updateDigest: sha256(update),
                    byteLength: 1,
                    createdAtMs: 1,
                  }),
                ),
                cursor("update", 1),
              ] as const)
            : ([update, null] as const);
    return {
      kind: "page",
      ...requested,
      totalBytes: bytes.length,
      digest: sha256(bytes),
      bytesBase64: bytes.toString("base64"),
      nextCursor,
    };
  };
  // As the engine refuses to settle past a seed frozen at the current generation.
  const seedFrozen = () => [keptOutbox, ...keptOutboxes.values()].some(seeded);
  let ownerRequests = 0,
    client!: ReturnType<typeof clientFrom>["client"] & {
      captureOwnerActivation: ReturnType<typeof vi.fn>;
      sendLiveApplication: ReturnType<typeof vi.fn>;
      readLiveApplicationAck: ReturnType<typeof vi.fn>;
      sendLiveOwnerAdoption: ReturnType<typeof vi.fn>;
    };
  // The engine's reason for refusing native capture, as for a document with an open sync conflict, and its reasons for single paths.
  let refusal: Error | undefined, detachFailure: Error | undefined;
  const refusals = new Map<string, Error>();
  // Objects whose settlements the engine refuses as invalid input, as one does past its application limit.
  const settleRefusals = new Set<string>();
  // Completed activations of other documents, by activation ID. Capture resumes one when named, and the owner
  // state of a registration for one reports its own adoption, with no native queue.
  const otherActivations = new Map<string, NativeOwnerActivation>();
  const registeredActivations = new Map<number, unknown>();
  spawn.mockImplementation(async (options) => {
    const captured = clientFrom(options),
      discovery = captured.client.sendRequest.getMockImplementation()!;
    client = Object.assign(captured.client, {
      captureOwnerActivation: vi.fn(
        async (
          _request: unknown,
          path: string,
          _maxBytes?: number,
          _signal?: AbortSignal,
          activationId?: string,
        ) => {
          const refused = refusals.get(path) ?? refusal;
          if (refused) throw refused;
          const captured =
            (activationId === undefined ? undefined : otherActivations.get(activationId)) ??
            engine.capture;
          // A fresh capture has imported the current relay head; a resumed one keeps its saved source.
          if (activationId !== undefined) return captured;
          const committedCursor = Number(
            raw
              .prepare(
                "SELECT COALESCE(MAX(relay_seq),0) AS cursor FROM sync_relay_log WHERE workspace_id=?",
              )
              .get(captured.source.workspaceId)!.cursor,
          );
          return { ...captured, source: { ...captured.source, committedCursor } };
        },
      ),
      sendLiveOwnerAdoption: vi.fn(
        async (
          input: { id: number },
          cut: { adoptionId: string; terminalReceipt: { journalCursor: number } | null },
        ) => {
          const terminalCursor = cut.terminalReceipt?.journalCursor ?? 0;
          engine.adoption = { activationId: cut.adoptionId, throughCursor: terminalCursor };
          return {
            id: input.id,
            result: {
              status: "adopted",
              adoption: {
                adoptionId: cut.adoptionId,
                localYDocSequence: 2,
                terminalCursor,
                adoptionReplayed: false,
              },
            },
          };
        },
      ),
      sendLiveApplication: vi.fn(
        async (
          input: { id: number; registrationId: number },
          event: {
            metadata: { accepted: { receipt: { deliveryId: string; journalCursor: number } } };
          },
        ) => {
          if (retired(input.registrationId)) throw unavailable(input.id);
          const receipt = event.metadata.accepted.receipt;
          if (lost.pending)
            return { id: input.id, result: { status: "pending", reason: "application-pending" } };
          applied.set(receipt.deliveryId, {
            ...receipt,
            localYDocSequence: receipt.journalCursor + 1,
          });
          unsettled.add(receipt.deliveryId);
          if (lost.replies) throw new Error("Application reply lost.");
          return {
            id: input.id,
            result: {
              status: "applied",
              ack: { ...applied.get(receipt.deliveryId), applicationReplayed: false },
            },
          };
        },
      ),
      readLiveApplicationAck: vi.fn(
        async (input: { id: number; registrationId: number }, identity: { deliveryId: string }) => {
          if (retired(input.registrationId)) throw unavailable(input.id);
          if (lost.replies) throw new Error("ACK read lost.");
          const ack = applied.get(identity.deliveryId);
          return ack ? { ...ack, applicationReplayed: true } : null;
        },
      ),
    });
    client.sendRequest.mockImplementation(async (...args: unknown[]) => {
      const request = args[0] as {
          id: number;
          method: string;
          workspace?: string;
          params: Record<string, unknown>;
        },
        held = parked;
      for (const listener of [...requestListeners]) listener(request.method);
      if (request.method.startsWith("liveApplication.")) ownerRequests++;
      if (held?.method === request.method) {
        parked = undefined;
        held.entered.resolve();
        await held.release.promise;
      }
      const reply = (result: unknown) => ({ id: request.id, result }) as never;
      if (
        request.method !== "liveApplication.register" &&
        retired(request.params?.registrationId ?? registrations?.live)
      )
        throw unavailable(request.id);
      if (/^liveApplication\.(attach|detach|unload)/.test(request.method))
        membership.push({
          method: request.method,
          workspace: request.workspace,
          params: request.params,
        });
      switch (request.method) {
        case "liveApplication.hosts":
          return discovery();
        case "liveApplication.releaseOwnerActivation":
          return reply({ released: true });
        case "liveApplication.attachWorkspace":
          return reply({
            workspaceId: request.params.workspaceId,
            workspaceHandle:
              request.params.workspaceId === "workspace"
                ? "attached-handle"
                : `attached-${request.params.workspaceId}`,
          });
        case "liveApplication.detachWorkspace":
          if (detachFailure) throw detachFailure;
          return reply({ detached: true });
        case "liveApplication.unloadDocument": {
          if (
            [keptOutbox, ...keptOutboxes.values()].some(
              (queue) => queue && queue.retryDeliveryId !== null,
            )
          )
            return reply({ status: "pending", reason: "delivery-pending" });
          // As the engine's settlement clause, which a queue frozen at its owner's adoption seed excuses.
          if (unsettled.size && !seedFrozen())
            return reply({ status: "pending", reason: "settlement-pending" });
          const next = unloads.shift() ?? { status: "unloaded" };
          if (next instanceof Error) throw next;
          return reply(next);
        }
        // Native registration accepts exactly the binding and the activation it serves.
        case "liveApplication.register": {
          if (Object.keys(request.params).join() !== "binding,activationId")
            throw new Error("INVALID_PARAMS: invalid-live-registration");
          if (registrationRefusal) throw registrationRefusal;
          let registrationId: number;
          if (!registrations) {
            if (!registrationsByObject) registrationId = 7;
            else {
              const objectId = (request.params.binding as { objectId: string }).objectId;
              if (!registrationsByObject.has(objectId))
                registrationsByObject.set(objectId, 7 + registrationsByObject.size);
              registrationId = registrationsByObject.get(objectId)!;
            }
          } else registrationId = registrations.live = ++registrations.next;
          registeredActivations.set(registrationId, request.params.activationId);
          return reply({ registrationId });
        }
        case "liveApplication.ownerState": {
          const registeredActivation = registeredActivations.get(
            request.params.registrationId as number,
          );
          if (otherActivations.has(String(registeredActivation)))
            return reply({
              adoptionId: registeredActivation,
              expectedLocalSequence: 2,
              throughCursor: 0,
              outboxId: null,
              pendingBytes: 0,
              outboxState: "active",
              retryDeliveryId: null,
            });
          return reply({
            adoptionId: engine.adoption.activationId,
            expectedLocalSequence: 2,
            throughCursor: engine.adoption.throughCursor,
            outboxId: native.outboxId,
            pendingBytes: native.outboxId ? nativeBytes() : 0,
            outboxState: native.state,
            retryDeliveryId: native.retryDeliveryId,
          });
        }
        // As the engine's, a preparation needs every queue of the activation to hold nothing deliverable and no Try again.
        case "liveApplication.prepareRetirement": {
          if (engine.prepareFailure) throw engine.prepareFailure;
          validatePreparationParams(request.params);
          const deliverable =
            native.entries.length > 0 &&
            (native.state === "active" || native.retryDeliveryId !== null);
          const granted =
            native.retryDeliveryId !== null ||
            [keptOutbox, ...keptOutboxes.values()].some(
              (queue) => queue && queue.retryDeliveryId !== null,
            );
          if (deliverable || granted)
            return reply(
              granted ? preparationWire.retryOutstanding : preparationWire.nativePending,
            );
          engine.prepared = { ...request.params };
          return reply(preparationWire.prepared);
        }
        case "liveApplication.releaseRetirementPreparation": {
          if (engine.releaseFailure) throw engine.releaseFailure;
          validatePreparationParams(request.params);
          const released = JSON.stringify(engine.prepared) === JSON.stringify(request.params);
          if (released) engine.prepared = undefined;
          return reply(released ? preparationWire.released : preparationWire.notReleased);
        }
        case "liveApplication.reconcileActivation": {
          // Its retirement began, which ends the block.
          engine.prepared = undefined;
          if (engine.refusal) throw engine.refusal;
          if (request.params.journal) {
            engine.journals.push(request.params.journal);
            engine.unproven = [];
          }
          if (engine.unproven.length)
            return reply({ status: "pending", reason: "delivery", deliveries: engine.unproven });
          // A refused seed holds the retirement until the journal proves it absent, and the engine abandons it
          // only when nothing applied it: its queue keeps its quarantine and refusal for the owner's copy.
          if (seedFrozen()) {
            if (!request.params.journal || !engine.abandonableSeed)
              return reply({
                status: "pending",
                reason: "seed-quarantined",
                deliveries: ["refused"],
              });
            for (const queue of [keptOutbox, ...keptOutboxes.values()])
              if (seeded(queue)) Object.assign(queue, { appendKey: "append-1", drained: true });
          }
          const after =
            (request.params.afterReceipt as { journalCursor: number } | null)?.journalCursor ?? 0;
          const cursor = (ack: Record<string, unknown>) => ack.journalCursor as number;
          const all = [...applied.values()]
            .filter(
              (ack) =>
                cursor(ack) > after && cursor(ack) <= (request.params.acceptedThrough as number),
            )
            .sort((a, b) => cursor(a) - cursor(b))
            .map((ack) => ({ ...ack, applicationReplayed: true }));
          const adoption =
            engine.adoption.throughCursor === null ||
            engine.adoption.activationId !== request.params.activationId
              ? null
              : {
                  adoptionId: engine.adoption.activationId,
                  localYDocSequence: 2,
                  terminalCursor: engine.adoption.throughCursor,
                  adoptionReplayed: true,
                };
          const max = request.params.maxApplications as number;
          engine.reconciledThrough = all.length ? cursor(all.at(-1)!) : after;
          return reply({
            status: "reconciled",
            adoption,
            applications: all.slice(0, max),
            hasMoreApplications: all.length > max,
            settle: adoption !== null && engine.settledThrough !== engine.reconciledThrough,
          });
        }
        case "liveApplication.releaseActivation": {
          const adoptedHere = engine.adoption.throughCursor !== null,
            replayed = engine.boundary !== undefined;
          if (adoptedHere && !replayed) {
            if (
              engine.unpushed ||
              ((replies.commit.departed ?? []) as string[]).includes(document.objectId)
            )
              return reply({ status: "pending", reason: "parking" });
            if (engine.releasePending)
              return reply({ status: "pending", reason: engine.releasePending });
            if (engine.unproven.length || engine.settledThrough !== engine.reconciledThrough)
              return reply({ status: "pending", reason: "reconciliation" });
          }
          engine.boundary ??= adoptedHere ? ownerBoundary() : null;
          return reply({ status: "released", replayed, boundary: engine.boundary });
        }
        case "liveApplication.settle": {
          const settling = [...(registrationsByObject ?? [])].find(
            ([, id]) => id === request.params.registrationId,
          )?.[0];
          if (seedFrozen() || (settling !== undefined && settleRefusals.has(settling)))
            throw new EngineRequestError(request.id, {
              code: "INVALID_PARAMS",
              message: "live-application-invalid-input",
              retry: "no",
            } as never);
          const terminal = request.params.terminalReceipt as { journalCursor: number } | null;
          // A retirement's settlement that reached the file leaves output its replica must push before the document parks.
          if (request.params.retirement && settlement.materialized) {
            engine.settledThrough = terminal?.journalCursor ?? 0;
            engine.unpushed++;
          }
          if (settlement.materialized) unsettled.clear();
          return reply({
            status: "settled",
            settlement: {
              settlementId: "settlement",
              previousCursor: 0,
              terminalCursor: terminal?.journalCursor ?? 0,
              applicationCount: 0,
              localYDocSequence: 2,
              momentId: "settled-moment",
              markdownDigest: "c".repeat(64),
              materialized: settlement.materialized,
              collectionReconcileRequired: false,
            },
          });
        }
        case "ydoc.ownerOutbox.retry":
          if (request.params.outboxId === NATIVE) {
            native.retryDeliveryId = native.entries[0]!.deliveryId;
            return reply({ retryDeliveryId: native.retryDeliveryId });
          }
          outboxOf(request).retryDeliveryId = "refused";
          return reply({ retryDeliveryId: "refused" });
        case "ydoc.ownerOutbox.quarantine": {
          if (request.params.outboxId === NATIVE) {
            native.state = "quarantined";
            native.retryDeliveryId = null;
            return reply({});
          }
          const queue = outboxOf(request);
          queue.state = "quarantined";
          queue.retryDeliveryId = null;
          return reply({});
        }
        case "ydoc.ownerOutbox.acknowledge": {
          const head = native.entries[0],
            receipts = request.params.receipts as { deliveryId: string }[];
          if (
            request.params.outboxId !== NATIVE ||
            !head ||
            receipts.length !== 1 ||
            receipts[0]!.deliveryId !== head.deliveryId ||
            (native.state === "quarantined" && native.retryDeliveryId !== head.deliveryId)
          ) {
            throw new EngineRequestError(request.id, {
              code: "INVALID_PARAMS",
              message: "owner-outbox-receipt-mismatch",
              retry: "no",
            } as never);
          }
          if (native.loseAcks.has(head.deliveryId)) throw new Error("Acknowledgement lost.");
          native.entries.shift();
          if (native.state === "quarantined") {
            native.state = "active";
            native.retryDeliveryId = null;
          }
          return reply({
            acknowledged: 1,
            pendingBytes: nativeBytes(),
            oldestEntryAtMs: native.entries.length ? 1 : null,
          });
        }
        case "ydoc.ownerOutbox.readPending": {
          if (request.params.outboxId === NATIVE) return reply(nativePage(request.params));
          if (!request.workspace?.startsWith("recovery-")) {
            const currentFailure = recoveryFaults.failCurrentRead;
            if (currentFailure) {
              recoveryFaults.failCurrentRead = undefined;
              throw currentFailure;
            }
            return reply(keptPage(request));
          }
          const open = [...recoveryStores.values()].find(
            (store) => store.handle === request.workspace,
          );
          if (!open || open.closing)
            throw new EngineRequestError(request.id, {
              code: "WORKSPACE_UNAVAILABLE",
              message: "workspace handle is unavailable",
              retry: "no",
            } as never);
          if (recoveryFaults.preparing) {
            recoveryFaults.preparing--;
            return reply({ kind: "preparing" });
          }
          const readFailure = recoveryFaults.failRead;
          if (readFailure) {
            recoveryFaults.failRead = undefined;
            throw readFailure;
          }
          return reply(
            keptPage(request, {
              binding: keptOutbox.binding,
              state: "quarantined",
              retryDeliveryId: null,
              appendKey: open.root,
            }),
          );
        }
        case "liveApplication.openRecoveryStore": {
          const openFailure = recoveryFaults.failOpen;
          if (openFailure) {
            recoveryFaults.failOpen = undefined;
            throw openFailure;
          }
          const { root, workspaceId } = request.params as { root: string; workspaceId: string },
            open = recoveryStores.get(workspaceId);
          if (open && (open.root !== root || open.closing))
            throw new EngineRequestError(request.id, {
              code: "CONFLICT",
              message: "a recovery store is already open for this workspace",
              retry: "no",
            } as never);
          recoveryStores.set(workspaceId, open ?? { root, handle: `recovery-${++recoveryOpens}` });
          if (recoveryFaults.loseOpen) {
            recoveryFaults.loseOpen = false;
            throw new Error("Open reply lost.");
          }
          return reply({ workspaceHandle: recoveryStores.get(workspaceId)!.handle });
        }
        case "liveApplication.closeRecoveryStore": {
          const open = [...recoveryStores].find(([, store]) => store.handle === request.workspace),
            failure = recoveryFaults.failClose;
          if (failure) {
            recoveryFaults.failClose = undefined;
            throw failure;
          }
          if (!open)
            throw new EngineRequestError(request.id, {
              code: "WORKSPACE_UNAVAILABLE",
              message: "workspace handle is unavailable",
              retry: "no",
            } as never);
          const worker = recoveryFaults.worker;
          if (worker && !open[1].closing) {
            open[1].closing = true;
            throw new EngineRequestError(request.id, {
              code: "DEADLINE_EXCEEDED",
              message: "request deadline exceeded",
              retry: "afterBackoff",
            } as never);
          }
          await worker;
          recoveryStores.delete(open[0]);
          return reply({ closed: true });
        }
        case "sync.createHostedReplica":
          if (replies.create)
            throw replies.create === "diverged" ? divergence(request.id) : replies.create;
          return reply({ hosted: true });
        // A push waiting for owner admission pushes nothing.
        case "sync.push": {
          pushed.resolve();
          if (!((replies.push.ownerAdmissionPending ?? []) as unknown[]).length)
            engine.unpushed = 0;
          return reply({ ...pushReply, ...replies.push });
        }
        case "sync.pullHosted": {
          if (replies.diverge) throw divergence(request.id);
          const pass = hostedPass(replies.pass),
            holds = pass.held as { objectId: string }[];
          const held = page(
            holds.map((hold) => hold.objectId),
            request.params.heldAfter as string | undefined,
            replies.heldPerPass,
          );
          departedAfter = request.params.departedAfter as string | undefined;
          const departed = page(pass.departed as string[], departedAfter, replies.departedPerPass);
          return reply({
            ...pass,
            held: holds.filter((hold) => held.listed.includes(hold.objectId)),
            heldThrough: held.through,
            departed: departed.listed,
            departedThrough: departed.through,
          });
        }
        case "sync.materializePendingCursor":
          return reply({ materialized: true });
        case "sync.commitCursor": {
          if (replies.loseCommit) {
            replies.loseCommit = false;
            throw new Error("Commit reply lost.");
          }
          const commit = hostedCommit(replies.commit);
          if (!commit.departed) return reply(commit);
          // A document with output still unpushed cannot park, so its replica lists it departed.
          const listed = commit.departed as string[];
          const departed = page(
            engine.unpushed && !listed.includes(document.objectId)
              ? [...listed, document.objectId].sort()
              : listed,
            departedAfter,
            replies.departedPerPass,
          );
          return reply({ ...commit, departed: departed.listed, departedThrough: departed.through });
        }
      }
      throw new Error(`Unexpected engine request ${request.method}.`);
    });
    return client;
  });
  // An owner live edit, prepared under the current binding. Calling the result commits it as the host's submit does.
  const prepareEdit = (value: string, coordinate: LiveHostConnectionCoordinate) => {
    const live = f.storage.resolveCurrentLiveDocumentBinding({ document, actor }),
      read = f.storage.readLiveUpdateJournalCut({ document });
    if (live.kind !== "current" || read.kind !== "cut") throw new Error("Missing live authority.");
    const doc = new Y.Doc(),
      suffix = read.cut.suffix.map((row) => row.bytes);
    for (const bytes of [read.cut.checkpoint.bytes, ...suffix]) Y.applyUpdate(doc, bytes);
    const vector = Y.encodeStateVector(doc);
    doc.getMap("frontmatter").set("edit", value);
    const updateBytes = Buffer.from(Y.encodeStateAsUpdate(doc, vector));
    doc.destroy();
    const validation = validateJournal({
      document,
      currentPath: live.binding.currentPath,
      checkpoint: read.cut.checkpoint.bytes,
      suffix,
      candidate: updateBytes,
    });
    return () =>
      f.storage.commitLiveUpdateJournal({
        host: coordinate,
        actor,
        expectedAuthority: live.authority,
        metadata: {
          deliveryId: `edit-${value}`,
          updateDigest: sha256(updateBytes),
          binding: live.binding,
        },
        cutToken: read.cut,
        validation,
        updateBytes,
        receivedAtMs: 5,
      });
  };
  const nativeEdits = (...values: string[]) => {
    const read = f.storage.readLiveUpdateJournalCut({ document });
    if (read.kind !== "cut") throw new Error("Missing live journal.");
    const doc = new Y.Doc();
    for (const bytes of [read.cut.checkpoint.bytes, ...read.cut.suffix.map((row) => row.bytes)])
      Y.applyUpdate(doc, bytes);
    for (const value of values) {
      const vector = Y.encodeStateVector(doc);
      doc.getMap("frontmatter").set("edit", value);
      native.entries.push({
        sequence: native.nextSequence++,
        deliveryId: `edit-${value}`,
        update: Buffer.from(Y.encodeStateAsUpdate(doc, vector)),
      });
    }
    doc.destroy();
    native.outboxId = NATIVE;
  };
  const host = await startServiceLiveHost({
    ...f,
    ...(options.frameChanges
      ? {
          frameChanges:
            options.frameChanges === true ? createNamedFrameChanges(16) : options.frameChanges,
        }
      : {}),
    ...(options.idleClock ? { idleClock: options.idleClock } : {}),
    ...options.paced?.timers,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
  cleanup.push(() => host.close());
  // The activation pass publishes readiness before it pushes the hosted replica.
  if (!options.empty) await pushed.promise;
  return {
    f,
    raw,
    host,
    document,
    workspace,
    target,
    pushed,
    unloads,
    replies,
    settlement,
    engine,
    membership,
    keptOutbox,
    keptOutboxes,
    recoveryStores,
    recoveryFaults,
    native,
    nativeEdits,
    nativeHeadBytes,
    requestListeners,
    spawned: () => spawn.mock.calls.length,
    client: () => client,
    ownerRequests: () => ownerRequests,
    ownerCalls: () =>
      client.sendRequest.mock.calls
        .map((call) => (call as unknown[])[0] as { method: string; params: unknown })
        .filter((request) => request.method.startsWith("liveApplication."))
        .map((request) => [request.method, request.params]),
    refuseCapture(error: Error | undefined) {
      refusal = error;
    },
    refuseCaptureAt(path: string, error: Error) {
      refusals.set(path, error);
    },
    refuseSettleFor(objectId: string) {
      settleRefusals.add(objectId);
    },
    otherActivations,
    refuseRegistration(error: Error | undefined) {
      registrationRefusal = error;
    },
    failDetach(error: Error | undefined) {
      detachFailure = error;
    },
    applied,
    lost,
    freshRegistrations() {
      registrations = { next: 100, live: 0 };
    },
    distinctRegistrations() {
      return (registrationsByObject = new Map([[document.objectId, 7]]));
    },
    liveRegistration: () => registrations?.live,
    validateJournal,
    prepareEdit: (value: string) => prepareEdit(value, host.coordinate),
    acceptEdit(value: string, coordinate = host.coordinate) {
      const committed = prepareEdit(value, coordinate)();
      if (committed.result.kind !== "accepted")
        throw new Error(`Live edit was not accepted: ${JSON.stringify(committed.result)}`);
      return committed.result.receipt;
    },
    tip: () =>
      JSON.parse(
        String(
          raw
            .prepare(
              "SELECT tip_receipt_json FROM sync_relay_live_delivery_owners WHERE object_id='object'",
            )
            .get()!.tip_receipt_json,
        ),
      ),
    retiredTip: () =>
      JSON.parse(
        String(
          raw
            .prepare(
              "SELECT tip_receipt_json FROM sync_relay_live_delivery_owner_history WHERE object_id='object'",
            )
            .get()!.tip_receipt_json,
        ),
      ),
    // Starts a new host on the same relay. Its first pass captures and, while capture is refused, leaves no owner.
    async restart() {
      await host.close();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      cleanup.push(async () => log.mockRestore());
      const restarted = await startServiceLiveHost(f);
      cleanup.push(() => restarted.close());
      await vi.waitFor(() => expect(client.captureOwnerActivation).toHaveBeenCalled());
      return restarted;
    },
    park(method: string) {
      parked = { method, entered: deferred<void>(), release: deferred<void>() };
      return parked;
    },
  };
}

const unready = () =>
  new EngineRequestError(1, {
    code: "CONFLICT",
    message: "hosted-document-unready",
    retry: "no",
  } as never);

async function emptyServiceHost(
  options: {
    frameChanges?: boolean | ReturnType<typeof createNamedFrameChanges>;
    maxDocumentsPerPass?: number;
    adopted?: boolean;
    maxApplications?: number;
    limits?: DrainLimits;
    pollIntervalMs?: number;
    selfHosted?: boolean;
    idleClock?: IdleClock;
    paced?: Paced;
    requestDeadlineMs?: number;
  } = {},
) {
  const o = await completedServiceOwner({ empty: true, ...options });
  const sibling = { workspaceId: "workspace", objectId: "object", path: "docs/a.md" };
  const other = { workspaceId: "workspace", objectId: "object-b", path: "docs/b.md" };
  const activate = ServiceActivationDriver.prototype.activate,
    loaded = ServiceActivationDriver.prototype.loaded,
    passes = { deliver: true };
  vi.spyOn(ServiceActivationDriver.prototype, "activate").mockImplementation(function (
    this: ServiceActivationDriver,
    ...args
  ) {
    if (!passes.deliver && args[0].path === sibling.path)
      return Promise.resolve({ kind: "pending" as const, reason: "paused" });
    return args[0].path === other.path
      ? Promise.resolve({ kind: "pending" as const, reason: "held" })
      : activate.apply(this, args);
  });
  vi.spyOn(ServiceActivationDriver.prototype, "loaded").mockImplementation(function (
    this: ServiceActivationDriver,
    target,
  ) {
    return target.path === other.path || loaded.call(this, target);
  });
  cleanup.push(async () => {
    vi.restoreAllMocks();
  });
  const attach = {
    method: "liveApplication.attachWorkspace",
    workspace: undefined,
    params: {
      root: o.workspace.root,
      workspaceId: "workspace",
      maxRegistrations: 8,
      relay: { baseUrl: "https://relay.example", bearerToken: "service-token" },
    },
  };
  const detach = {
    method: "liveApplication.detachWorkspace",
    workspace: "attached-handle",
    params: {},
  };
  const pullCount = () =>
    o
      .client()
      .sendRequest.mock.calls.filter(
        (call) => ((call as unknown[])[0] as { method: string }).method === "sync.pullHosted",
      ).length;
  return {
    ...o,
    sibling,
    other,
    attach,
    detach,
    pullCount,
    passes,
    unload: {
      method: "liveApplication.unloadDocument",
      workspace: "attached-handle",
      params: { objectId: other.objectId },
    },
    // Resolves once a pull that began after the current one has been sent, on the second new pull. A ready
    // workspace whose replica waits on nothing pulls only for a relay change; wait on `nextPass` for it.
    nextPull() {
      let seen = 0;
      return new Promise<void>((resolve) => {
        const listener = (method: string) => {
          if (method === "sync.pullHosted" && ++seen === 2) {
            o.requestListeners.delete(listener);
            resolve();
          }
        };
        o.requestListeners.add(listener);
      });
    },
    nextPass: () => afterPasses(o.f),
  };
}
const stay = { departing: [] };

it("frees a cancelled held read's slot on the engine's answer, and answers the engine's busy refusal 429 to the owner alone", async () => {
  const o = await emptyServiceHost(),
    workspaces = [o.workspace];
  await o.host.update({ workspaces, documents: [o.sibling], ...stay });
  await vi.waitFor(() => expect(o.host.isDocumentReady(o.document)).toBe(true));
  const send = o.client().sendRequest,
    through = send.getMockImplementation()! as (...args: unknown[]) => ReturnType<typeof send>;
  let engine: (request: { id: number }, cancel?: AbortSignal) => Promise<unknown> = async () =>
    null;
  send.mockImplementation(async (...args: unknown[]) => {
    const request = args[0] as { id: number; method: string };
    return request.method === "sync.heldDocument"
      ? ({
          id: request.id,
          result: await engine(request, args[3] as AbortSignal | undefined),
        } as never)
      : through(...args);
  });

  const entered = deferred<void>();
  engine = (request, cancel) =>
    new Promise((_resolve, reject) => {
      cancel?.addEventListener(
        "abort",
        () =>
          reject(
            new EngineRequestError(request.id, {
              code: "CANCELLED",
              message: "held document answer cancelled",
              retry: "no",
            }),
          ),
        { once: true },
      );
      entered.resolve();
    });
  const caller = new AbortController();
  const cancelled = o.host.heldDocument("workspace", "object", { markdown: false }, caller.signal);
  await entered.promise;
  const refused = expect(cancelled).rejects.toThrow("caller left");
  caller.abort(new Error("caller left"));
  await refused;
  engine = async () => null;
  // Far inside the 1 s request deadline, which would free it otherwise.
  await vi.waitFor(
    () =>
      expect(o.host.heldDocument("workspace", "object", { markdown: false })).resolves.toBeNull(),
    { timeout: 250 },
  );

  const busy = () =>
    new EngineRequestError(0, {
      code: "OVERLOADED",
      message: "held-read-busy",
      retry: "afterBackoff",
    });
  engine = async () => {
    throw busy();
  };
  await expect(
    o.host.heldDocument("workspace", "object", { markdown: false }),
  ).rejects.toBeInstanceOf(HeldReadBusyError);
  const routes = createHeldDocumentRoutes({ storage: o.f.storage, host: () => o.host });
  const read = () =>
    routes(
      new Request("http://relay.test/sync/workspace/held-documents/object"),
      { route: "held-documents", workspaceId: "workspace", objectId: "object" },
      "owner",
    );
  await expect(read()).rejects.toMatchObject({ code: "held_read_busy" });
  const asked = deferred<void>(),
    release = deferred<void>();
  engine = async () => {
    asked.resolve();
    await release.promise;
    throw busy();
  };
  const lost = read();
  await asked.promise;
  o.raw.exec(
    "UPDATE sync_relay_workspaces SET owner_user_id='owner-2' WHERE workspace_id='workspace'",
  );
  release.resolve();
  await expect(lost).rejects.toMatchObject({ code: "not_found" });
});

// An empty host with the document shared with Edit, enrolled and ready.
// With `supervised`, the self-host supervisor runs the host as its daemon,
// and sends it every membership update.
// With `polls`, passes run only when the host wakes itself, or the test runs one, as in setup here, and a
// supervisor reconciles only on its own wakes too.
async function enrolledServiceHost({
  freshRegistrations = false,
  frameChanges = false as boolean | ReturnType<typeof createNamedFrameChanges>,
  maxApplications = 8,
  limits = {} as DrainLimits,
  supervised = false,
  polls = undefined as ReturnType<typeof heldPolls> | undefined,
  paced = undefined as Paced | undefined,
} = {}) {
  const o = await emptyServiceHost({
    frameChanges,
    maxApplications,
    limits,
    selfHosted: supervised,
    ...(polls ? { pollIntervalMs: HELD_POLL_MS } : {}),
    ...(paced ? { paced } : {}),
  });
  if (freshRegistrations) o.freshRegistrations();
  o.f.storage.ensureOwnedLiveDocument({
    intent: "share",
    workspaceId: "workspace",
    ownerUserId: "owner",
    shareId: "share",
    path: o.sibling.path,
    nowMs: 10,
    guard() {},
  });
  const errors: unknown[] = [];
  let supervisor: Awaited<ReturnType<typeof startSelfHostedLiveHost>> | undefined;
  if (supervised) {
    const data = join(o.f.root, "self-host");
    await mkdir(data);
    supervisor = await startSelfHostedLiveHost({
      trustedAccount: o.f.trustedAccount,
      storage: o.f.storage,
      history: o.f.history,
      root: data,
      engineExecutable: process.execPath,
      relayOrigin: "https://relay.test",
      key: new Uint8Array(32).fill(9),
      frameChanges: createNamedFrameChanges(16),
      startHost: async () => o.host,
      nowMs: () => 10,
      onError: (error) => errors.push(error),
      ...(polls || paced ? { reconcileIntervalMs: HELD_RECONCILE_MS } : {}),
    });
    cleanup.push(() => supervisor!.close());
  } else await o.host.update({ workspaces: [o.workspace], documents: [o.sibling], ...stay });
  if (polls) {
    // The supervisor's first update reaches the host on its own, and passes then wait their turn behind it.
    if (supervised)
      await vi.waitFor(
        () =>
          expect(o.membership.map((row) => row.method)).toContain(
            "liveApplication.attachWorkspace",
          ),
        { timeout: 10_000 },
      );
    await polls.until(o.f, () => o.host.isDocumentReady(o.document));
  }
  if (paced) {
    if (supervised)
      await vi.waitFor(
        () =>
          expect(o.membership.map((row) => row.method)).toContain(
            "liveApplication.attachWorkspace",
          ),
        { timeout: 10_000 },
      );
    await paced.until(o.f, () => o.host.isDocumentReady(o.document));
  }
  await vi.waitFor(() => expect(o.host.isDocumentReady(o.document)).toBe(true), {
    timeout: 10_000,
  });
  const binding = o.f.storage.resolveCurrentLiveDocumentBinding({
    document: o.document,
    actor: { kind: "owner", userId: "owner" },
  });
  if (binding.kind !== "current") throw new Error("Missing live binding.");
  const calls = (from: number) =>
    o
      .ownerCalls()
      .slice(from)
      .map(([method]) => method as string);
  return {
    ...o,
    binding: binding.binding,
    calls,
    supervisor,
    errors,
    stop() {
      expect(
        preparedStop(o.f.storage, {
          workspaceId: "workspace",
          ownerUserId: "owner",
          path: o.sibling.path,
          enabled: false,
          retire: true,
          nowMs: 20,
          guard() {},
        }),
      ).toMatchObject({ enabled: false, retired: true });
    },
    depart: (host = o.host) =>
      host.update({ workspaces: [o.workspace], documents: [], departing: [o.sibling] }),
  };
}

const preparationWire = JSON.parse(
  readFileSync(
    new URL(
      "../../../crates/dohc-workspace-engine/tests/retirement-preparation.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  params: Record<string, string | number>;
  prepared: { status: "prepared" };
  nativePending: { status: "pending"; reason: "native-pending" };
  retryOutstanding: { status: "pending"; reason: "retry-outstanding" };
  released: { released: true };
  notReleased: { released: false };
  errors: Record<string, NonNullable<EngineRequestError["wireError"]>>;
};
function validatePreparationParams(params: Record<string, unknown>): void {
  if (
    Object.keys(params).sort().join() !== Object.keys(preparationWire.params).sort().join() ||
    Object.entries(preparationWire.params).some(
      ([key, value]) => typeof params[key] !== typeof value,
    )
  ) {
    throw new Error("INVALID_PARAMS: invalid-retirement-preparation");
  }
}
const ACTIVATION = `ordinary-activation-${"a".repeat(64)}`;
const retirement = [
  "liveApplication.reconcileActivation",
  "liveApplication.settle",
  "liveApplication.releaseActivation",
];
const retiredRow = (o: Awaited<ReturnType<typeof enrolledServiceHost>>) => {
  const row = o.raw
    .prepare(
      "SELECT retired_at_ms,retired_boundary_json FROM sync_relay_service_activations WHERE activation_id=?",
    )
    .get(ACTIVATION)!;
  return {
    retired: row.retired_at_ms !== null,
    boundary:
      row.retired_boundary_json === null
        ? undefined
        : JSON.parse(String(row.retired_boundary_json)),
  };
};
const retiringSettles = (o: Awaited<ReturnType<typeof enrolledServiceHost>>, from: number) =>
  o
    .ownerCalls()
    .slice(from)
    .filter(
      ([method, params]) =>
        method === "liveApplication.settle" && Object.hasOwn(params as object, "retirement"),
    );

it("retires a stopped last document once it settled and published and a pull confirmed it left, without an unload", async () => {
  const o = await enrolledServiceHost();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const cut = o.f.storage.readLiveUpdateJournalCut({ document: o.document }),
    tip = o.tip();
  o.settlement.materialized = false;
  o.stop();
  const sent = o.ownerCalls().length;
  await o.depart();
  await vi.waitFor(() => expect(retiringSettles(o, sent).length).toBeGreaterThan(0));
  expect(o.host.isDocumentReady(o.document)).toBe(false);
  const pushes = () =>
    o
      .client()
      .sendRequest.mock.calls.filter(
        (call) => ((call as unknown[])[0] as { method: string }).method === "sync.push",
      ).length;
  const pushed = pushes();
  await o.nextPull();
  expect(pushes()).toBeGreaterThan(pushed);
  expect(o.calls(sent)).not.toContain("liveApplication.releaseActivation");
  expect(o.host.retains(o.sibling)).toBe(true);
  expect(o.host.drained("workspace")).toBe(false);
  o.settlement.materialized = true;
  await vi.waitFor(() => expect(o.host.drained("workspace")).toBe(true));
  const key = {
    objectId: "object",
    lineageClaimId: o.document.lineageClaimId,
    activationId: ACTIVATION,
    restoreFenceGeneration: o.binding.restoreFenceGeneration,
    acceptedThrough: tip.journalCursor,
  };
  const calls = o.ownerCalls().slice(sent);
  expect(new Set(calls.map(([method]) => method))).toEqual(new Set(retirement));
  expect(calls).toContainEqual([
    "liveApplication.reconcileActivation",
    { ...key, afterReceipt: tip, maxApplications: 8 },
  ]);
  expect(retiringSettles(o, sent).at(-1)).toEqual([
    "liveApplication.settle",
    { retirement: key, terminalReceipt: tip },
  ]);
  expect(calls.at(-1)).toEqual(["liveApplication.releaseActivation", key]);
  const methods = o
    .client()
    .sendRequest.mock.calls.map((call) => ((call as unknown[])[0] as { method: string }).method);
  const released = methods.lastIndexOf("liveApplication.releaseActivation");
  expect(methods.lastIndexOf("sync.push", released)).toBeGreaterThan(
    methods.lastIndexOf("liveApplication.settle", released),
  );
  expect(o.membership.filter((row) => row.method === "liveApplication.unloadDocument")).toEqual([]);
  expect(o.client().sendLiveApplication).not.toHaveBeenCalled();
  expect(retiredRow(o)).toEqual({ retired: true, boundary: o.engine.boundary });
  expect(readServiceActivationRetirement(o.f.storage as StorageContext, o.document)).toBeNull();
  const delivery = o.f.storage.createLiveCommittedDeliveryStore(o.f.history);
  expect(() => delivery.open({ host: o.host.coordinate, document: o.document })).toThrow(
    "Committed delivery follows a retired owner adoption.",
  );
  expect(
    o.raw.prepare("SELECT COUNT(*) AS bootstraps FROM sync_relay_live_delivery_bootstraps").get(),
  ).toEqual({ bootstraps: 0 });
  expect(o.host.isDocumentReady(o.document)).toBe(false);
  await expect(o.host.detachDrained("workspace")).resolves.toBe(true);
  expect(o.membership.at(-1)).toEqual(o.detach);
  expect(o.f.storage.readLiveUpdateJournalCut({ document: o.document })).toEqual(cut);
  expect(o.client().close).not.toHaveBeenCalled();
});

function keptEdits(o: Awaited<ReturnType<typeof enrolledServiceHost>>) {
  o.keptOutbox.binding = o.binding;
  let refusals = 0;
  const identity = o.workspace.hostedReplication!.identity;
  const refuse = () =>
    o.f.storage.recordServiceKeptEdits({
      identity,
      outboxId: "kept-outbox",
      binding: o.binding,
      reason: "invalid-update",
      headDeliveryId: "refused",
      refusalKey: `refusal-${++refusals}`,
      nowMs: 1,
    });
  refuse();
  const engine = (method: string) =>
    o
      .client()
      .sendRequest.mock.calls.map(
        (call) => (call as unknown[])[0] as { method: string; workspace?: string; params: unknown },
      )
      .filter((request) => request.method === method);
  const other = (outboxId: string, copied = true) => {
    o.keptOutboxes.set(outboxId, {
      binding: o.binding,
      state: "quarantined",
      retryDeliveryId: null,
      appendKey: "append-1",
    });
    o.f.storage.recordServiceKeptEdits({
      identity,
      outboxId,
      binding: o.binding,
      reason: "invalid-update",
      headDeliveryId: "refused",
      refusalKey: `${outboxId}-refusal`,
      nowMs: 1,
    });
    if (copied)
      o.f.storage.confirmServiceKeptEditsCopy({
        workspaceId: "workspace",
        outboxId,
        generation: o.f.storage.readServiceKeptEdits(queue(outboxId))!.generation,
        checkpointDigest: null,
      });
  };
  const queue = (outboxId: string) => ({ workspaceId: "workspace", identity, outboxId });
  return {
    refuse,
    other,
    engine,
    identity,
    queue,
    row: () => o.f.storage.readServiceKeptEdits(queue("kept-outbox")),
  };
}

function leaveStopUnfinished(storage: StorageContext) {
  storage.db
    .exec(`UPDATE sync_relay_service_activations SET retired_at_ms=20,retired_boundary_json='null',state_bytes=NULL WHERE retired_at_ms IS NULL;
    UPDATE sync_relay_service_host_enrollments SET host_drained_at_ms=20 WHERE host_drained_at_ms IS NULL`);
}

it("reads an earlier store's kept edits through one recovery handle, and closes it after the last copy", async () => {
  const o = await enrolledServiceHost(),
    k = keptEdits(o);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await o.host.close();
  o.stop();
  k.other("second-outbox", false);
  leaveStopUnfinished(o.f.storage as StorageContext);
  const older = { replicationEpoch: "epoch-0", streamIdentity: "stream-0" };
  o.f.storage.recordServiceKeptEdits({
    identity: older,
    outboxId: "kept-outbox",
    binding: o.binding,
    reason: "invalid-update",
    headDeliveryId: "refused",
    refusalKey: "older",
    nowMs: 1,
  });
  expect(
    o.f.storage.rotateWorkspaceIdentity({
      workspaceId: "workspace",
      ownerUserId: "owner",
      replicationEpoch: "epoch-2",
      streamIdentity: "stream-2",
      rotatedAtMs: 10,
    }),
  ).toBe("rotated");
  const restarted = await startServiceLiveHost({
    ...o.f,
    frameChanges: createNamedFrameChanges(16),
  });
  cleanup.push(() => restarted.close());
  const rotatedRoot = join(o.f.root, "workspace-rotated");
  await mkdir(rotatedRoot);
  await restarted.update({
    workspaces: [
      {
        ...o.workspace,
        root: rotatedRoot,
        hostedReplication: {
          ...o.workspace.hostedReplication!,
          identity: { replicationEpoch: "epoch-2", streamIdentity: "stream-2" },
        },
      },
    ],
    documents: [],
    departing: [o.sibling],
  });
  await vi.waitFor(() => expect(restarted.drained("workspace")).toBe(true));
  const [earlierRoot, olderRoot] = [join(o.f.root, "earlier-store"), join(o.f.root, "older-store")];
  const row = (outboxId: string, identity = k.identity) =>
    o.f.storage.readServiceKeptEdits({ workspaceId: "workspace", identity, outboxId })!;
  const store = async (kept: ReturnType<typeof row>, root: string, signal?: AbortSignal) => {
    const header = (await restarted.readKeptEditsPage(kept, undefined, root, signal)) as {
      kind: string;
      snapshot: string;
    };
    expect(header).toMatchObject({ kind: "page", part: "header" });
    const entry = (await restarted.readKeptEditsPage(
      kept,
      { snapshot: header.snapshot, part: "entryHeader", sequence: 1, offset: 0 },
      root,
      signal,
    )) as { bytesBase64: string };
    return (
      JSON.parse(Buffer.from(entry.bytesBase64, "base64").toString("utf8")) as { appendKey: string }
    ).appendKey;
  };
  const reads = k.engine("ydoc.ownerOutbox.readPending").length;
  expect(await store(row("kept-outbox"), earlierRoot)).toBe(earlierRoot);
  expect(await store(row("second-outbox"), earlierRoot)).toBe(earlierRoot);
  expect(k.engine("liveApplication.openRecoveryStore").map((request) => request.params)).toEqual([
    { root: earlierRoot, workspaceId: "workspace", ...k.identity },
  ]);
  expect(
    k
      .engine("ydoc.ownerOutbox.readPending")
      .slice(reads)
      .map((request) => request.workspace),
  ).toEqual(["recovery-1", "recovery-1", "recovery-1", "recovery-1"]);
  for (const outboxId of ["kept-outbox", "second-outbox"]) {
    expect(
      o.f.storage.confirmServiceKeptEditsCopy({
        workspaceId: "workspace",
        outboxId,
        generation: row(outboxId).generation,
        checkpointDigest: null,
      }),
    ).toBe(true);
    await restarted.releaseKeptEditsStore(row(outboxId));
    expect(
      k.engine("liveApplication.closeRecoveryStore").map((request) => request.workspace),
    ).toEqual(outboxId === "kept-outbox" ? [] : ["recovery-1"]);
  }
  expect(o.recoveryStores.size).toBe(0);
  expect(await store(row("kept-outbox"), earlierRoot)).toBe(earlierRoot);
  expect(await store(row("kept-outbox", older), olderRoot)).toBe(olderRoot);
  expect(
    k.engine("liveApplication.closeRecoveryStore").map((request) => request.workspace),
  ).toEqual(["recovery-1", "recovery-2"]);
  expect([...o.recoveryStores.values()]).toEqual([{ root: olderRoot, handle: "recovery-3" }]);
  const abandoned = new AbortController(),
    parked = o.park("ydoc.ownerOutbox.readPending");
  const reading = restarted
    .readKeptEditsPage(row("kept-outbox", older), undefined, olderRoot, abandoned.signal)
    .catch(() => undefined);
  await parked.entered.promise;
  abandoned.abort();
  parked.release.resolve();
  await reading;
  expect(
    k.engine("liveApplication.closeRecoveryStore").map((request) => request.workspace),
  ).toEqual(["recovery-1", "recovery-2", "recovery-3"]);
  expect(o.recoveryStores.size).toBe(0);
  expect(
    k
      .engine("ydoc.ownerOutbox.readPending")
      .slice(reads)
      .some((request) => request.workspace === "attached-handle"),
  ).toBe(false);
});

it("leaves an accepted edit the engine never applied unapplied, and retires through the earlier tip", async () => {
  const o = await enrolledServiceHost();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const seed = o.tip();
  o.lost.pending = true;
  const edit = o.acceptEdit("unapplied");
  await vi.waitFor(() => expect(o.client().sendLiveApplication).toHaveBeenCalled());
  o.stop();
  const sent = o.ownerCalls().length;
  await o.depart();
  await vi.waitFor(() => expect(o.host.drained("workspace")).toBe(true));
  expect(o.applied.has(edit.deliveryId)).toBe(false);
  expect(retiredRow(o).boundary.terminalReceipt).toEqual(seed);
  expect(retiringSettles(o, sent).at(-1)).toEqual([
    "liveApplication.settle",
    {
      retirement: expect.objectContaining({ acceptedThrough: edit.journalCursor }),
      terminalReceipt: seed,
    },
  ]);
  expect(o.ownerCalls().slice(sent).at(-1)).toEqual([
    "liveApplication.releaseActivation",
    expect.objectContaining({ acceptedThrough: edit.journalCursor }),
  ]);
});

// Proves: deleting the last Edit share cuts off admission at once, as Stop
// does, while the owner's frame session is open and a drain waits in the
// engine. The session's next frame, an owner edit prepared before the
// deletion, and the drain all admit nothing. The edit the host applied before
// it settles, the document leaves and its workspace drains.
it("admits nothing after the last Edit share is deleted while a drain waits, and settles what the host applied before", async () => {
  const o = await enrolledServiceHost({ frameChanges: true });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const session = captureOwnerLiveFrameHost({
    authenticatedUserId: "owner",
    storage: o.f.storage,
    native: await o.host.captureNative(o.binding),
    validate: o.validateJournal,
    bounds: {
      maxClientVectorBytes: 1_000,
      maxSyncOutputBytes: 10_000,
      maxAppliedUpdateBytes: 10_000,
      maxSubmissionBytes: 10_000,
      maxAdmissionBytes: 100_000,
    },
  });
  const edit = o.acceptEdit("before");
  await expect(o.host.drain(o.document)).resolves.toMatchObject({ kind: "done" });
  expect(o.tip()).toEqual(edit);
  const late = o.prepareEdit("after"),
    parked = o.park("liveApplication.ownerState"),
    held = o.host.drain(o.document);
  await parked.entered.promise;
  expect(o.f.storage.revokeShare("share", 30)).toBe(true);
  expect(late().result).toEqual({ kind: "refused", reason: "authority-refused" });
  const frame = Buffer.from("frame");
  await expect(
    session.submit(
      { deliveryId: "frame-after", updateDigest: sha256(frame), updateBytes: frame },
      new AbortController().signal,
    ),
  ).rejects.toThrow("Named host standing changed.");
  expect(session.invalidated.aborted).toBe(true);
  parked.release.resolve();
  await expect(held).rejects.toThrow("Service document activation is incomplete.");
  const cut = o.f.storage.readLiveUpdateJournalCut({ document: o.document }),
    applications = o.client().sendLiveApplication.mock.calls.length;
  await o.depart();
  await vi.waitFor(() => expect(o.host.drained("workspace")).toBe(true));
  expect(o.retiredTip()).toEqual(edit);
  expect(
    o
      .ownerCalls()
      .filter(([method]) => method === "liveApplication.settle")
      .at(-1),
  ).toEqual([
    "liveApplication.settle",
    {
      retirement: expect.objectContaining({
        activationId: ACTIVATION,
        acceptedThrough: edit.journalCursor,
      }),
      terminalReceipt: edit,
    },
  ]);
  expect(o.f.storage.readLiveUpdateJournalCut({ document: o.document })).toEqual(cut);
  expect(o.client().sendLiveApplication).toHaveBeenCalledTimes(applications);
});

// Proves: a session host may still hold the copy it had at Stop, ready but
// missing what the owner wrote while live editing was off. After Resume, the
// successor's pass pulls the hosted feed before it captures, so the successor
// starts from the feed, never from that copy. The two-daemon e2e can't hold
// the host's copy ready across Stop, so it relies on this test.

type Enrolled = Awaited<ReturnType<typeof enrolledServiceHost>>;

const readAcceptedEdits = (o: Enrolled) => {
  const { workspaceId, mainVersionId, objectId, lineageClaimId } = o.document;
  const params = [workspaceId, mainVersionId, objectId, lineageClaimId];
  const baseline = o.raw
    .prepare(`SELECT baseline_bytes FROM sync_relay_live_documents
    WHERE workspace_id=? AND main_version_id=? AND object_id=? AND lineage_claim_id=?`)
    .get(...params);
  const updates = o.raw
    .prepare(`SELECT journal_cursor FROM sync_relay_live_update_journal
    WHERE workspace_id=? AND main_version_id=? AND object_id=? AND lineage_claim_id=? ORDER BY journal_cursor`)
    .all(...params)
    .map((row) =>
      o.f.storage.readCommittedLiveUpdate({
        host: o.host.coordinate,
        document: o.document,
        journalCursor: Number(row.journal_cursor),
      }),
    );
  return {
    baseline: baseline ? Buffer.from(baseline.baseline_bytes as Uint8Array) : null,
    updates,
  };
};
const rebuildEdits = (
  saved: ReturnType<typeof readAcceptedEdits>,
  queued: Enrolled["native"]["entries"],
) => {
  if (!saved.baseline) throw new Error("Missing accepted edits.");
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, saved.baseline);
    for (const update of saved.updates) {
      if (update.kind !== "committed") throw new Error("Missing accepted edits.");
      Y.applyUpdate(doc, update.admitted.updateBytes);
    }
    const acceptedText = yDocToMarkdown(doc),
      acceptedEdit = doc.getMap("frontmatter").get("edit");
    for (const entry of queued) Y.applyUpdate(doc, entry.update);
    return {
      acceptedText,
      acceptedEdit,
      queuedText: yDocToMarkdown(doc),
      queuedEdit: doc.getMap("frontmatter").get("edit"),
    };
  } finally {
    doc.destroy();
  }
};

it("keeps accepted edits and queued edits when another device removes an enrolled document", async () => {
  const o = await enrolledServiceHost();
  vi.spyOn(console, "error").mockImplementation(() => {});
  o.lost.pending = true;
  const receipt = o.acceptEdit("before-removal");
  const accepted = o.f.storage.readLiveUpdateJournalCut({ document: o.document });
  expect(accepted.kind).toBe("cut");
  const storedAccepted = readAcceptedEdits(o);
  o.native.binding = o.binding;
  o.nativeEdits("queued-before-removal");
  const queued = o.native.entries.map((entry) => ({ ...entry, update: Buffer.from(entry.update) }));
  expect(queued).toHaveLength(1);
  expect(o.applied.has(receipt.deliveryId)).toBe(false);
  const before = o.f.storage.objectMoment({
    workspaceId: "workspace",
    objectId: o.sibling.objectId,
    versionId: "main",
  })!;
  const normalized = createLiveMarkdownRegistrationValidator(validationPolicy)({
    document: o.document,
    currentPath: o.sibling.path,
    checkpoint: o.engine.capture.baselineBytes,
  });
  if (normalized.kind !== "accepted") throw new Error(normalized.reason);
  expect(normalized.evidence.projectedMarkdownSha256).toBe(before.blobSha256);
  o.f.storage.putBlob({
    workspaceId: "workspace",
    sha256: before.blobSha256!,
    content: Buffer.from(normalized.evidence.projectedMarkdown),
    createdAtMs: 40,
  });
  o.raw
    .prepare(`INSERT INTO sync_relay_current_files(workspace_id,version_id,path,blob_sha256,content_kind,state_relay_seq)
    SELECT workspace_id,version_id,path,blob_sha256,content_kind,relay_seq FROM sync_relay_object_moments
    WHERE workspace_id=? AND object_id=? AND version_id=? ORDER BY relay_seq DESC LIMIT 1`)
    .run("workspace", o.sibling.objectId, "main");
  const currentFile = () =>
    o.raw
      .prepare(
        "SELECT path,blob_sha256 FROM sync_relay_current_files WHERE workspace_id=? AND version_id=? AND path=?",
      )
      .get("workspace", "main", before.path);
  expect(
    currentFile(),
    "The saved file must be available before the document is removed.",
  ).toMatchObject({ path: before.path, blob_sha256: before.blobSha256 });
  expect(
    o.f.storage.appendLogBatch({
      workspaceId: "workspace",
      originId: "removing-device",
      ops: [
        {
          originSeq: 0,
          opKind: "moment.append",
          payloadJson: JSON.stringify({
            versionId: "main",
            objectId: o.sibling.objectId,
            momentId: "removed-document",
            operation: "delete",
            path: before.path,
            payloadBeforePath: before.path,
            payloadBeforeBlobSha256: before.blobSha256,
            recordedAtMs: 40,
          }),
          recordedAtMs: 40,
        },
      ],
    }),
  ).toMatchObject({ inserted: 1 });
  expect(
    currentFile(),
    "The removed document must no longer be available as a saved file.",
  ).toBeUndefined();
  expect(
    o.f.storage.objectMoment({
      workspaceId: "workspace",
      objectId: o.sibling.objectId,
      versionId: "main",
    }),
  ).toMatchObject({ path: null });
  expect(o.f.storage.serviceHostDocumentEnabled(o.sibling)).toBe(true);
  expect(
    o.f.storage.serviceHostEnrollmentCovered({
      workspaceId: "workspace",
      objectId: o.sibling.objectId,
      ownerUserId: "owner",
      shareId: "share",
      path: o.sibling.path,
    }),
  ).toBe(true);
  expect(o.f.storage.serviceActivationRetirement(o.document)).toBeNull();
  await o.depart();
  await vi.waitFor(() => expect(o.host.isDocumentReady(o.document)).toBe(false));
  await o.nextPass();
  const saved = readAcceptedEdits(o);
  expect(saved, "The accepted edits must stay available after the document is removed.").toEqual(
    storedAccepted,
  );
  expect(
    o.native.entries,
    "The queued edits must stay available after the document is removed.",
  ).toEqual(queued);
  expect(
    o.f.storage.readLiveUpdateJournalCut({ document: o.document }),
    "The removed document must stay unavailable at its former path.",
  ).toEqual({ kind: "refused", reason: "stale-binding" });
  const rebuilt = rebuildEdits(saved, o.native.entries);
  expect(rebuilt.acceptedEdit, "The saved document must still contain the accepted edit.").toBe(
    "before-removal",
  );
  expect(
    rebuilt.queuedEdit,
    "The saved document and queued edits must still contain the latest edit.",
  ).toBe("queued-before-removal");
});

// Proves: reconciliation that names deliveries the engine cannot prove gets the
// journal's answer for each in its next request: the receipt of one the relay
// accepted, and absence for one it never did. The retirement then completes.

// Proves: an activation the engine adopted, but whose adoption reply the relay
// lost before Stop, has no owner at the relay. Its retirement learns the
// adoption from the engine's reconciliation, captures the owner's cut and
// records the adoption, without adopting again, and retires at its boundary.
// A daemon that stops between the capture and the record captures again.
it.each([true])(
  "records an adoption whose reply was lost before Stop during its retirement, after a restart: %s",
  async (restart) => {
    const o = await emptyServiceHost({ adopted: false });
    vi.spyOn(console, "error").mockImplementation(() => {});
    o.f.storage.ensureOwnedLiveDocument({
      intent: "share",
      workspaceId: "workspace",
      ownerUserId: "owner",
      shareId: "share",
      path: o.sibling.path,
      nowMs: 10,
      guard() {},
    });
    const adopt = o.client().sendLiveOwnerAdoption,
      adopted = adopt.getMockImplementation()! as (...values: unknown[]) => Promise<unknown>;
    let ownersWhenLost: unknown,
      cutsWhenLost = 0;
    adopt.mockImplementationOnce(async (...args: unknown[]) => {
      await adopted(...args);
      expect(
        preparedStop(o.f.storage, {
          workspaceId: "workspace",
          ownerUserId: "owner",
          path: o.sibling.path,
          enabled: false,
          retire: true,
          nowMs: 20,
          guard() {},
        }),
      ).toMatchObject({ retired: true });
      ownersWhenLost = o.raw
        .prepare("SELECT COUNT(*) AS owners FROM sync_relay_live_delivery_owners")
        .get();
      cutsWhenLost = cuts.mock.calls.length;
      throw new Error("Adoption reply lost.");
    });
    // Any pass after the lost reply may recover the adoption through the open retirement, so these watch from the start.
    const cuts = vi.spyOn(LiveCommittedDeliveryStore.prototype, "captureOwnerCut");
    const acknowledge = LiveCommittedDeliveryStore.prototype.acknowledgeOwnerAdoption;
    let stopped = restart;
    const acks = vi
      .spyOn(LiveCommittedDeliveryStore.prototype, "acknowledgeOwnerAdoption")
      .mockImplementation(function (this: LiveCommittedDeliveryStore, ...args) {
        if (stopped) throw new Error("Daemon stopped before the adoption was recorded.");
        return acknowledge.apply(this, args);
      });
    await o.host.update({ workspaces: [o.workspace], documents: [o.sibling], ...stay });
    await vi.waitFor(() =>
      expect(adopt.mock.settledResults).toEqual([
        { type: "rejected", value: new Error("Adoption reply lost.") },
      ]),
    );
    expect(ownersWhenLost).toEqual({ owners: 0 });
    await o.host.update({ workspaces: [o.workspace], documents: [], departing: [o.sibling] });
    let host = o.host,
      captured = cutsWhenLost;
    if (restart) {
      await vi.waitFor(() => expect(acks).toHaveBeenCalled());
      await o.host.close();
      captured = cuts.mock.calls.length;
      expect(
        o.raw.prepare("SELECT COUNT(*) AS owners FROM sync_relay_live_delivery_owners").get(),
      ).toEqual({ owners: 0 });
      stopped = false;
      host = await startServiceLiveHost({ ...o.f, frameChanges: createNamedFrameChanges(16) });
      cleanup.push(() => host.close());
      await host.update({ workspaces: [o.workspace], documents: [], departing: [o.sibling] });
    }
    await vi.waitFor(() => expect(host.drained("workspace")).toBe(true));
    expect(
      o.raw
        .prepare(
          "SELECT retired_at_ms IS NOT NULL AS retired,retired_boundary_json FROM sync_relay_service_activations",
        )
        .get(),
    ).toEqual({
      retired: 1,
      retired_boundary_json: JSON.stringify({
        terminalReceipt: null,
        eventCount: 0,
        historyEvidenceDigest: initialAcceptedHistoryDigest(o.f.history.namespace, o.document),
      }),
    });
    expect(acks.mock.results.filter((result) => result.type === "return")).toHaveLength(1);
    expect(cuts).toHaveBeenCalledTimes(captured + 1);
    expect(adopt).toHaveBeenCalledTimes(1);
    if (restart) expect(o.client().sendLiveOwnerAdoption).not.toHaveBeenCalled();
  },
);

// Proves: after a restart while the engine holds a document, its catch-up pull
// marks it held before it has an owner, so its workspace keeps pushing and
// pulling, which bring what it waits for, until its capture succeeds.

// Proves: a fresh daemon resumes a departing document an earlier one left,
// before any pull adopts the scope it left, even one a sibling's activation
// would make, then settles, publishes and unloads it. Its replica then drains.

// Proves: a restarted daemon checks its replica's origin before any work on
// its store. A relay ahead there detaches the workspace for good before a
// departing document, stopped or retained, registers, captures, applies or
// settles, and before any pull.

// Proves: a replica that could not check its origin detaches its workspace
// before any work on its store, and the next update attaches it and checks again.

// Proves: a departing document whose retained activation diverged keeps its
// unsettled work in the store. It resumes once, then no more: it stays
// retained and its workspace does not drain.

// Proves: after a restart, a departing document the engine already parked is
// not ready to resume and has nothing here to settle or unload. It is
// forgotten, never captured again, and released once a pull no longer lists it.

// Proves: a document held for a live edit its session never admitted cannot
// become ready, so it gets one capture and then none. Its workspace keeps
// pushing and pulling, and a sibling keeps its passes. Unblocking allows
// exactly one more capture, which makes it ready once the hold clears.

// Proves: a retained activation the engine refuses as diverged resumes once
// after a restart and then no more, while its workspace keeps pushing and
// pulling. Unblocking resumes it exactly once more.

// Proves: a document with no Y.Doc lineage has nothing to activate, so its
// first capture blocks it and no pass captures it again, while its workspace
// keeps pulling. Unblocking allows exactly one more capture. Any other conflict
// on a first capture keeps it waiting and captured again, waiting longer between
// tries, not on every pass.

// Proves: a document whose capture found no Y.Doc lineage captures once more,
// with no Resume, only once the relay holds a Y.Doc update for it newer than
// any that capture saw. A moment, or another document's update, does not lift
// it. It then activates and stops reporting the block.

// Proves: a document still without lineage after the update that lifted its
// block blocks again, at that update, so it captures once per new update. One
// whose retry meets another conflict is no longer blocked and waits.

// Proves: an update that reached the relay while the capture's pull ran may
// have missed that pull, so it lifts the block that capture left.

// Proves: a target sharing another's catch-up pull blocks at that pull's
// head. A second ownerless target whose document took an update after the
// first target's pull started, and before its own activation read the latest,
// blocks at the head that pull started at, so it captures once more on a
// later pass, and only once.

// The pause a host given this interval takes between passes, which only a wake, or `run` below, ends in a test.
const HELD_POLL_MS = 3_600_000;
// The supervisor's interval between reconciliations in a test that holds them, which only its own wakes end.
const HELD_RECONCILE_MS = 2 * HELD_POLL_MS;
// Watches the activation loop's pauses; start it before the host. `run` ends the pause the loop waits in and
// resolves once the pass after it ends. `until` runs passes so, at most five, until `done` holds. `paused` says
// whether the loop waits in a pause now, and `early` counts pauses the host ended itself, as a wake does.
function heldPolls() {
  const timers = vi.spyOn(globalThis, "setTimeout"),
    cleared = vi.spyOn(globalThis, "clearTimeout"),
    ended = new Set<unknown>();
  cleanup.push(async () => {
    timers.mockRestore();
    cleared.mockRestore();
  });
  const waiting = () => {
    for (let index = timers.mock.calls.length - 1; index >= 0; index--) {
      if (timers.mock.calls[index]![1] !== HELD_POLL_MS) continue;
      const timer: unknown = timers.mock.results[index]?.value;
      if (ended.has(timer) || cleared.mock.calls.some((call) => call[0] === timer))
        return undefined;
      return { timer, end: timers.mock.calls[index]![0] as () => void };
    }
    return undefined;
  };
  // A wake may end the pause first, and the pass it runs counts: the loop waited in the pause when `passed` began.
  const run = async (f: { passEnds: Set<() => void> }) => {
    let passed: Promise<void> | undefined;
    const pause = await vi.waitFor(() => {
      const pause = waiting();
      expect(pause).toBeDefined();
      passed = afterPasses(f, 0);
      return pause!;
    });
    ended.add(pause.timer);
    pause.end();
    await passed;
  };
  return {
    run,
    async until(f: { passEnds: Set<() => void> }, done: () => boolean) {
      for (let pass = 0; pass < 5 && !done(); pass++) await run(f);
    },
    paused: () => waiting() !== undefined,
    early: () =>
      timers.mock.calls.filter((call, index) => {
        const timer: unknown = timers.mock.results[index]?.value;
        return (
          call[1] === HELD_POLL_MS &&
          !ended.has(timer) &&
          cleared.mock.calls.some((clear) => clear[0] === timer)
        );
      }).length,
  };
}

// A clock that moves only when the test advances it, and the timers the host sets on it.
function manualClock() {
  let now = 0;
  const timers: { atMs: number; fire: () => void; over: boolean }[] = [];
  return {
    nowMs: () => now,
    schedule(atMs: number, fire: () => void) {
      const timer = { atMs, fire, over: false };
      timers.push(timer);
      return () => {
        timer.over = true;
      };
    },
    // The deadlines the host's timers wait for now.
    armed: () => timers.filter((timer) => !timer.over).map((timer) => timer.atMs),
    // Moves the clock to `atMs` and fires each timer that fell due.
    advance(atMs: number) {
      now = atMs;
      for (const timer of timers)
        if (!timer.over && timer.atMs <= atMs) {
          timer.over = true;
          timer.fire();
        }
    },
  };
}

// Proves: a diverged replica stops and detaches, its documents stay retained,
// and no later update attaches its store again on this daemon. A new
// identity's store is another store, so it attaches.
it("detaches a diverged workspace for good, retains its documents, and keeps its identity", async () => {
  const o = await emptyServiceHost(),
    workspaces = [o.workspace];
  await o.host.update({ workspaces, documents: [o.sibling], ...stay });
  await vi.waitFor(() => expect(o.host.isDocumentReady(o.document)).toBe(true));
  vi.spyOn(console, "error").mockImplementation(() => {});
  o.replies.diverge = true;
  await vi.waitFor(() =>
    expect(o.host.diverged()).toEqual([{ workspaceId: "workspace", root: o.workspace.root }]),
  );
  expect(o.membership).toEqual([o.attach, o.detach]);
  expect(o.host.retains(o.sibling)).toBe(true);
  expect(o.host.isDocumentReady(o.document)).toBe(false);
  o.replies.diverge = false;
  await o.host.update({ workspaces, documents: [o.sibling], ...stay });
  await o.host.update({ workspaces, documents: [o.sibling], ...stay });
  expect(o.membership).toEqual([o.attach, o.detach]);
  expect(o.host.diverged()).toEqual([{ workspaceId: "workspace", root: o.workspace.root }]);
  expect(o.host.isDocumentReady(o.document)).toBe(false);
  expect(
    o.f.storage.rotateWorkspaceIdentity({
      workspaceId: "workspace",
      ownerUserId: "owner",
      replicationEpoch: "epoch-2",
      streamIdentity: "stream-2",
      rotatedAtMs: 10,
    }),
    "Stop can't finish on a diverged store, so its note stays live",
  ).toBe("live-notes");
});

// A hold of the sibling document for released retained work, as a pass names
// it, bound as the engine's first shared vector is, with `incoming` changed.
const releasedHold = (incoming: Partial<ReleasedLineageBinding["incoming"]> = {}) => {
  const binding = JSON.parse(bindingVectors.valid[0]!.canonical) as ReleasedLineageBinding;
  return {
    objectId: "object",
    reason: "released-lineage-unsettled",
    path: binding.currentPath!,
    bindingDigest: releasedLineageBindingDigest({
      ...binding,
      incoming: { ...binding.incoming, ...incoming },
    }),
    continuation: "frozen",
    bindingStale: false,
  };
};
const digest = (hold: ReturnType<typeof releasedHold>) => hold.bindingDigest;
// The driver a host activates through, once a pass held one of its documents. `heard` hears it after each pass.
const heldDriver = (heard?: (driver: ServiceActivationDriver, window: HostedWindow) => void) => {
  let driver: ServiceActivationDriver | undefined;
  const hold = ServiceActivationDriver.prototype.hold;
  vi.spyOn(ServiceActivationDriver.prototype, "hold").mockImplementation(function (
    this: ServiceActivationDriver,
    ...args
  ) {
    driver = this;
    const dropped = hold.apply(this, args);
    heard?.(this, args[2]);
    return dropped;
  });
  return () => driver;
};

// Proves: a document held for released retained work blocks only its own
// activation, keyed by its binding's digest. It never captures, its workspace
// keeps pushing and pulling, and passes still visit the other document. A
// fresh binding replaces the digest. Resume, and the resolution of another
// binding, one bound to the feed's namespace where this one names none among
// them, leave it held. Only its own binding's resolution lets it capture again.
it("holds a document for released retained work by its binding's digest until that binding is resolved", async () => {
  const o = await emptyServiceHost(),
    workspaces = [o.workspace],
    driver = heldDriver();
  await o.host.update({ workspaces, documents: [o.sibling], ...stay });
  await vi.waitFor(() => expect(o.host.isDocumentReady(o.document)).toBe(true));
  const captures = () => o.client().captureOwnerActivation.mock.calls.length;
  const pushes = () =>
    o
      .client()
      .sendRequest.mock.calls.filter(
        (call) => ((call as unknown[])[0] as { method: string }).method === "sync.push",
      ).length;
  const visits = () =>
    vi
      .mocked(ServiceActivationDriver.prototype.activate)
      .mock.calls.filter((call) => call[0].path === o.other.path).length;
  vi.spyOn(console, "error").mockImplementation(() => {});
  o.refuseCapture(unready());
  const unbound = releasedHold({ relayNamespace: null }),
    bound = releasedHold(),
    refreshed = releasedHold({ relayNamespace: null, originSeq: 1 });
  o.replies.pass = { held: [unbound] };
  await vi.waitFor(() => expect(driver()?.releasedHold(o.sibling)).toBe(digest(unbound)));
  await vi.waitFor(() => expect(o.host.isDocumentReady(o.document)).toBe(false));
  const held = captures(),
    pushed = pushes();
  await o.nextPull();
  await o.nextPull();
  expect(captures()).toBe(held);
  expect(pushes()).toBeGreaterThan(pushed);
  // Resume does not resolve it, and it is no block Resume could lift.
  expect(o.host.blocked(o.sibling)).toBeUndefined();
  expect(o.host.unblock(o.sibling)).toBe(false);
  expect(driver()!.clearResolvedHold(o.sibling, digest(bound))).toBe(false);
  o.replies.pass = { held: [refreshed] };
  await vi.waitFor(() => expect(driver()!.releasedHold(o.sibling)).toBe(digest(refreshed)));
  expect(driver()!.clearResolvedHold(o.sibling, digest(unbound))).toBe(false);
  await o.nextPull();
  expect(captures()).toBe(held);
  await o.host.update({ workspaces, documents: [o.sibling, o.other], ...stay });
  const visited = visits();
  await vi.waitFor(() => expect(visits()).toBeGreaterThan(visited + 2));
  expect(captures()).toBe(held);
  o.replies.pass = {};
  o.refuseCapture(undefined);
  expect(driver()!.clearResolvedHold(o.sibling, digest(refreshed))).toBe(true);
  await vi.waitFor(() => expect(o.host.isDocumentReady(o.document)).toBe(true));
  expect(captures()).toBeGreaterThan(held);
  expect(driver()!.releasedHold(o.sibling)).toBeUndefined();
});

// The owner's Stop through the running host, as the route asks it: the host
// delivers and prepares the document, then `fence` runs the relay's Stop.
const hostStop = (
  o: Awaited<ReturnType<typeof enrolledServiceHost>>,
  signal?: AbortSignal,
  fence = (prepared?: ServiceHostRetirementPreparation) =>
    o.f.storage.setServiceHostEnrollmentEnabled({
      workspaceId: "workspace",
      ownerUserId: "owner",
      path: o.sibling.path,
      enabled: false,
      retire: true,
      nowMs: 20,
      guard() {},
      ...(prepared ? { prepared } : {}),
    }),
) => o.host.stop({ workspaceId: "workspace", objectId: "object" }, fence, signal);
// The document's own native queue holding `d`, which the relay refused, and
// `e` behind it, with the refusal the server keeps for its owner. Passes
// leave its delivery to the test.
function refusedNative(o: Awaited<ReturnType<typeof enrolledServiceHost>>) {
  vi.spyOn(console, "error").mockImplementation(() => {});
  o.passes.deliver = false;
  const identity = o.workspace.hostedReplication!.identity,
    queue = { workspaceId: "workspace", identity, outboxId: "native-outbox" };
  Object.assign(o.native, { binding: o.binding, state: "quarantined" });
  o.f.storage.recordServiceKeptEdits({
    identity,
    outboxId: "native-outbox",
    binding: o.binding,
    reason: "invalid-update",
    headDeliveryId: "edit-d",
    refusalKey: "refusal-d",
    nowMs: 1,
  });
  o.nativeEdits("d", "e");
  return {
    row: () => o.f.storage.readServiceKeptEdits(queue),
    async grant() {
      await expect(
        o.host.retryKeptEdits(o.f.storage.readServiceKeptEdits(queue)!, () => {}),
      ).resolves.toBe("granted");
    },
  };
}
// The live journal's cursors for a delivery.
const journaled = (o: Awaited<ReturnType<typeof enrolledServiceHost>>, deliveryId: string) =>
  o.raw
    .prepare(
      "SELECT journal_cursor FROM sync_relay_live_update_journal WHERE delivery_id=? ORDER BY journal_cursor",
    )
    .all(deliveryId)
    .map((row) => Number(row.journal_cursor));
const engineParams = (o: Awaited<ReturnType<typeof enrolledServiceHost>>, method: string) =>
  o
    .ownerCalls()
    .filter(([called]) => called === method)
    .map(([, params]) => params);
const prepared = (o: Awaited<ReturnType<typeof enrolledServiceHost>>) => ({
  objectId: "object",
  activationId: ACTIVATION,
  lineageClaimId: o.document.lineageClaimId,
  restoreFenceGeneration: o.binding.restoreFenceGeneration,
});
// Nothing fenced: no retirement opened and the document's admission stays open.
const stillLive = (o: Awaited<ReturnType<typeof enrolledServiceHost>>) => {
  expect(readServiceActivationRetirement(o.f.storage as StorageContext, o.document)).toBeNull();
  expect(o.f.storage.serviceHostDocumentEnabled(o.sibling)).toBe(true);
  expect(o.f.storage.readServiceHostEnrollment("workspace", o.sibling.path)).toMatchObject({
    enabled: true,
    retired: false,
    ownerStop: null,
  });
};

// Proves: Stop waits while the engine still holds an edit for the relay, even
// one the relay accepted whose acknowledgement was lost, and keeps the
// owner's Try again. It fences and blocks nothing. Once a drain replays that
// edit and delivers the one behind it, the next Stop prepares the activation
// and retires through both. Stopping again replays that retirement.
it("waits to stop while a granted edit's acknowledgement is lost, then retires through it and the edit behind it", async () => {
  const o = await enrolledServiceHost(),
    n = refusedNative(o);
  await n.grant();
  o.native.loseAcks.add("edit-d");
  await expect(o.host.drain(o.document)).rejects.toThrow("Acknowledgement lost.");
  expect(journaled(o, "edit-d")).toHaveLength(1);
  const preparationRequest = {
    id: 900,
    workspace: "attached-handle",
    method: "liveApplication.prepareRetirement",
    params: prepared(o),
  };
  expect((await o.client().sendRequest(preparationRequest)).result).toEqual(
    preparationWire.retryOutstanding,
  );
  await expect(hostStop(o)).resolves.toBe("waiting");
  expect(o.native.entries.map((entry) => entry.deliveryId)).toEqual(["edit-d", "edit-e"]);
  expect(engineParams(o, "liveApplication.prepareRetirement")).toEqual([prepared(o), prepared(o)]);
  expect(engineParams(o, "liveApplication.releaseRetirementPreparation")).toEqual([]);
  expect(o.engine.prepared).toBeUndefined();
  stillLive(o);
  expect(n.row()).toMatchObject({ retrying: true });
  expect(o.native).toMatchObject({ state: "quarantined", retryDeliveryId: "edit-d" });
  // The replay acknowledges `d` with the receipt the relay kept, then delivers `e`.
  o.native.loseAcks.clear();
  await o.host.drain(o.document);
  expect(o.native.entries).toEqual([]);
  const [d] = journaled(o, "edit-d"),
    [e] = journaled(o, "edit-e");
  expect(journaled(o, "edit-d")).toEqual([d]);
  expect(e).toBeGreaterThan(d!);
  await expect(hostStop(o)).resolves.toMatchObject({
    enabled: false,
    retired: true,
    acceptedCursor: e,
  });
  expect(readServiceActivationRetirement(o.f.storage as StorageContext, o.document)).toMatchObject({
    activationId: ACTIVATION,
    acceptedThrough: e,
  });
  expect(engineParams(o, "liveApplication.prepareRetirement")).toEqual([
    prepared(o),
    prepared(o),
    prepared(o),
  ]);
  expect(engineParams(o, "liveApplication.releaseRetirementPreparation")).toEqual([]);
  await expect(hostStop(o)).resolves.toMatchObject({ retired: true, acceptedCursor: e });
  expect(engineParams(o, "liveApplication.prepareRetirement")).toHaveLength(3);
});

// Proves: Stop waits, and prepares and fences nothing, while the note's History save is held. A fenced note takes
// no live edits, and only those let the held save through. Once a push gets it through, Stop retires the note.
it("waits to stop while the note's History save is held, then stops once History catches up", async () => {
  const polls = heldPolls(),
    o = await enrolledServiceHost({ polls });
  vi.spyOn(console, "error").mockImplementation(() => {});
  o.replies.push = {
    hasMore: false,
    ownerAdmissionPending: [
      {
        workspaceId: "workspace",
        originId: "origin",
        originSeq: 3,
        versionId: "main",
        objectId: "object",
        path: o.sibling.path,
        historyHeld: { limitBytes: 10 },
      },
    ],
  };
  const edit = o.acceptEdit("held-history");
  await o.host.drain(o.document);
  expect(o.applied.has(edit.deliveryId)).toBe(true);
  await o.host.settle(o.document);
  await polls.until(o.f, () => o.host.historyHeld(o.document) !== undefined);
  expect(o.host.historyHeld(o.document)).toMatchObject({ limitBytes: 10 });
  await expect(hostStop(o)).resolves.toBe("waiting");
  expect(engineParams(o, "liveApplication.prepareRetirement")).toEqual([]);
  stillLive(o);
  o.replies.push = {};
  await polls.until(o.f, () => o.host.historyHeld(o.document) === undefined);
  expect(o.host.historyHeld(o.document)).toBeUndefined();
  await expect(hostStop(o)).resolves.toMatchObject({ enabled: false, retired: true });
});

// Lifecycle work and idle deadlines must not wait for the next periodic pass to be found.
// Each test below holds periodic passes, so only the host's own wakes, or a pass the test runs, move it on.

// Proves: a read of a note whose activation the host never completed, so never registered, answers no state, and
// neither registers the note nor reads it.
it("a document read gives a note the host has not registered no state and sends the host no request", async () => {
  const o = await emptyServiceHost({ frameChanges: true });
  o.passes.deliver = false;
  await o.host.update({ workspaces: [o.workspace], documents: [o.sibling], ...stay });
  const current = o.f.storage.resolveCurrentLiveDocumentBinding({
    document: o.document,
    actor: { kind: "owner", userId: "owner" },
  });
  if (current.kind !== "current") throw new Error("Missing live binding.");
  const read = vi.fn();
  Object.assign(o.client(), { openLiveAppliedSync: read });
  const registers = () =>
    o
      .client()
      .sendRequest.mock.calls.filter(
        (call) =>
          ((call as unknown[])[0] as { method: string }).method === "liveApplication.register",
      ).length;
  await expect(
    o.host.readAwakeState(current.binding, 10_000, new AbortController().signal),
  ).resolves.toBeUndefined();
  expect(registers()).toBe(0);
  expect(read).not.toHaveBeenCalled();
});

// Proves: an idle unload whose reply was lost goes again at its retry deadline, not before, without settling first,
// and a reconnect sends it once more before reloading the document, with passes held.

// Measures: a ready workspace whose document unloaded idle runs no idle sweep before a deadline and no lifecycle
// retry, and pulls nothing more, over 100 passes.

// Proves: a retirement that stops at its work budget after its tip moved on wakes the pass that reconciles the
// next pages, until it settles once through the last and retires, with no periodic pass. Seventeen edits two to
// a page take nine pages, four a pass: the confirmation the first pass's pull finds wakes only the second.

// Proves: a retirement whose departure was already confirmed, and whose publication then pushed a page and has
// more, wakes the pass that pushes the rest and retires it. Nothing else it waits on changes then, so only the
// publication's own wake moves it on, with no periodic pass.

function pacedPasses(poll = 250, ceiling = 2_000, cap = ceiling) {
  const clock = manualClock();
  const timers = {
    nowMs: clock.nowMs,
    pauseTimer: (delayMs: number, fire: () => void) =>
      clock.schedule(clock.nowMs() + Math.min(delayMs, cap), fire),
  };
  // The clock time at which the pause the host waits in ends. A wake can end a pause before its caller runs, so it
  // resolves only while that pause still stands.
  const paused = async () => {
    for (;;) {
      const due = await vi.waitFor(
        () => {
          expect(clock.armed()).toHaveLength(1);
          return clock.armed()[0]!;
        },
        { interval: 1, timeout: 5_000 },
      );
      if (clock.armed().length === 1 && clock.armed()[0] === due) return due;
    }
  };
  const step = async (f: { passEnds: Set<() => void> }) => {
    const due = await paused(),
      ended = afterPasses(f, 0);
    clock.advance(due);
    await ended;
    await paused();
  };
  return {
    clock,
    timers,
    poll,
    ceiling,
    step,
    async until(f: { passEnds: Set<() => void> }, done: () => boolean) {
      for (let pass = 0; pass < 40 && !done(); pass++) await step(f);
    },
    async over(f: { passEnds: Set<() => void> }, ms: number) {
      let passes = 0;
      const count = () => {
          passes++;
        },
        until = clock.nowMs() + ms;
      f.passEnds.add(count);
      for (let due = await paused(); due <= until; due = await paused()) {
        const ended = afterPasses(f, 0);
        clock.advance(due);
        await ended;
      }
      clock.advance(until);
      f.passEnds.delete(count);
      return passes;
    },
    resting: () => (clock.armed().length === 1 ? clock.armed()[0]! - clock.nowMs() : undefined),
  };
}
type Paced = ReturnType<typeof pacedPasses>;

// A real hosted note, delivered and settled by the real activation, on a host that reached its idle interval.
// The clock then stands one poll interval into that pause, so the fixed pass is not due for the rest of it.
// `passes` counts the passes that ended since.
async function idleNote(options: { supervised?: boolean; parked?: boolean } = {}) {
  const frameChanges = createNamedFrameChanges(16),
    paced = pacedPasses(250, 2_000, options.parked ? Infinity : 2_000),
    o = await enrolledServiceHost({ paced, frameChanges, ...options });
  await paced.until(o.f, () => (paced.resting() ?? 0) >= paced.ceiling);
  expect(paced.resting()).toBeGreaterThanOrEqual(paced.ceiling);
  const idle = paced.clock.nowMs();
  paced.clock.advance(idle + paced.poll);
  let passes = 0;
  o.f.passEnds.add(() => {
    passes++;
  });
  const methods = () =>
    o
      .client()
      .sendRequest.mock.calls.map((call) => ((call as unknown[])[0] as { method: string }).method);
  return {
    paced,
    o,
    frameChanges,
    methods,
    passes: () => passes,
    // Whether the clock still stands where the wake found it, with the fixed pass not yet due.
    held: () => paced.clock.nowMs() === idle + paced.poll,
    idle,
  };
}

// Has the test engine answer a connection's two reads of what the host applied: its opening sync, and the read after
// it, which finds nothing new.
const answerConnectionReads = (o: Enrolled) =>
  Object.assign(o.client(), {
    openLiveAppliedSync: vi.fn(async () => ({
      binding: o.binding,
      position: { journalCursor: 0, eventCount: 0 },
      observedLocalYDocHeadSequence: 0,
      hostVector: Buffer.from([0]),
      missingStateUpdate: Buffer.alloc(0),
    })),
    readNextLiveApplied: vi.fn(async () => null),
  });
// What the host sees of an owner's desktop connection that delivers nothing. The owner route counts the connection
// and captures the note, which drains it. The session drains it again and reads its opening sync. It then reads what
// was applied once now and once after each change notice for the note, as its feed does, until the returned close.
// The reads go through the client the capture gave, with the host's request numbers, as a session's do.
const openIdleOwnerConnection = async (o: Enrolled) => {
  const release = liveEditors(o.f.storage).acquire(o.sibling);
  try {
    const native = await o.host.captureNative(o.binding),
      signal = new AbortController().signal;
    const request = () => ({
      id: native.nextRequestId(),
      workspace: native.workspace,
      registrationId: native.registrationId,
      deadlineMs: native.deadlineMs,
    });
    await native.drain(o.document);
    const opened = await native.client.openLiveAppliedSync(
      request(),
      Buffer.from([0]),
      { maxInputBytes: 1_000, maxOutputBytes: 10_000 },
      signal,
    );
    const read = () => {
      void native.client
        .readNextLiveApplied(request(), opened.position, 10_000, signal)
        .catch(() => {});
    };
    const unsubscribe = native.changes.subscribe(read, {
      kind: "object",
      workspaceId: o.document.workspaceId,
      objectId: o.document.objectId,
    });
    read();
    return () => {
      unsubscribe();
      release();
    };
  } catch (error) {
    release();
    throw error;
  }
};

it("wakes a parked host to settle and publish an edit a connection applies", async () => {
  const { o, held, passes, paced } = await idleNote({ parked: true });
  expect(paced.resting()).toBeGreaterThan(20_000);
  const storage = o.f.storage as StorageContext;
  const write = vi.spyOn(storage, "tx").mockImplementationOnce(storage.quietTx.bind(storage));
  const edit = o.acceptEdit("typed");
  write.mockRestore();
  expect(o.applied.has(edit.deliveryId)).toBe(false);
  answerConnectionReads(o);
  (await openIdleOwnerConnection(o))();
  expect(o.applied.has(edit.deliveryId)).toBe(true);
  await vi.waitFor(() =>
    expect(engineParams(o, "liveApplication.settle").at(-1)).toMatchObject({
      terminalReceipt: edit,
    }),
  );
  expect(o.tip()).toEqual(edit);
  const methods = () =>
    o
      .client()
      .sendRequest.mock.calls.map((call) => ((call as unknown[])[0] as { method: string }).method);
  await vi.waitFor(() =>
    expect(methods().lastIndexOf("sync.push")).toBeGreaterThan(
      methods().lastIndexOf("liveApplication.settle"),
    ),
  );
  await vi.waitFor(() => expect(passes()).toBeGreaterThanOrEqual(1));
  expect(held()).toBe(true);
});

// Proves: once the relay revokes a note's share, it refuses an edit prepared before, and an idle host retires the
// note's activation at once. The write's notice reaches the supervisor, whose membership update wakes the passes
// that retire it. Neither the host's fixed pass nor the supervisor's periodic reconciliation runs. No editor
// session is open here.
it("refuses an edit and retires a note's activation on an idle host at once when the relay revokes its share", async () => {
  const { o, held } = await idleNote({ supervised: true });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const sent = o.ownerCalls().length,
    late = o.prepareEdit("after");
  expect(o.f.storage.revokeShare("share", 30)).toBe(true);
  // The relay admits nothing more, whatever the host has done.
  expect(late().result).toEqual({ kind: "refused", reason: "authority-refused" });
  await vi.waitFor(() => expect(o.calls(sent)).toContain("liveApplication.releaseActivation"), {
    timeout: 10_000,
  });
  expect(o.host.isDocumentReady(o.document)).toBe(false);
  expect(held()).toBe(true);
});
