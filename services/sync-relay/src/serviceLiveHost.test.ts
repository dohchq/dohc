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
import { captureOwnerLiveFrameHost } from "./namedLiveFrameHost.js";
import type { LiveHostConnectionCoordinate } from "./storage.js";
import type { StorageContext } from "./storage/context.js";
import { readServiceActivationRetirement } from "./storage/serviceActivationRetirement.js";
import { preparedStop } from "./liveTickets.test-helper.js";
import { LiveCommittedDeliveryStore } from "./storage/liveCommittedDelivery.js";
import { initialAcceptedHistoryDigest } from "./liveAcceptedHistory.js";
import { ServiceActivationDriver } from "./serviceActivationDriver.js";
import type { NativeOwnerActivation } from "@dohc/workspace-engine-client/daemon";
import { markdownToYDoc } from "../../../packages/ydoc-projection/src/import-export.js";
import {
  createLiveMarkdownJournalValidator,
  createLiveMarkdownRegistrationValidator,
} from "../../../packages/ydoc-projection/src/liveDocumentValidation.js";
import { validateOrdinaryActivation } from "./storage/ordinaryActivationValidation.js";
import { policy as validationPolicy } from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("@dohc/workspace-engine-client/daemon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@dohc/workspace-engine-client/daemon")>()),
  createEngineClient: spawn,
}));
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  spawn.mockReset();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "service-host-test-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const deploymentConfig = join(root, "deployment.json");
  const deployment = openEmptyRelayTestDeployment({
    configPath: deploymentConfig,
    relayPath: join(root, "relay", "relay.sqlite"),
    continuityDirectory: join(root, "continuity"),
  });
  const hostId = "service";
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
      requestDeadlineMs: 1000,
    },
  };
  const configPath = join(root, "service.json");
  const save = () => writeFile(configPath, JSON.stringify(config));
  await save();
  cleanup.push(async () => {
    deployment.storage.close();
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
    passEnds,
    onPass: () => {
      for (const listener of [...passEnds]) listener();
    },
  };
}
function afterPass(f: { passEnds: Set<() => void> }) {
  let ended = 0;
  return new Promise<void>((resolve) => {
    // The first pass to end may have begun before the call.
    const listener = () => {
      if (++ended > 1) {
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

const hostedPass = () => ({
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
});
const hostedCommit = (departed: string[]) => ({
  committed: true,
  hasMore: false,
  retirement: null,
  departed,
  departedThrough: null,
  sharingDeclined: [],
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

function configureActivation(
  f: Awaited<ReturnType<typeof fixture>>,
  validation: Parameters<typeof createLiveMarkdownRegistrationValidator>[0],
) {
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
      targets: [],
      maxCaptureBytes: 1_000_000,
      maxEntriesPerDrain: 10,
      maxBytesPerDrain: 1_000_000,
      maxDocumentsPerPass: 1,
      pollIntervalMs: 20,
      idlePollIntervalMs: 1,
      passDeadlineMs: 10_000,
      idleUnloadMs: 600_000,
      idleRetryMs: 30_000,
      validation,
    },
  });
}

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// A service owner whose activation completed under an earlier connection, as
// after a restart. The started host resumes it from real relay storage; only
// the engine is mocked. `park` holds the next engine request for one method.
async function completedServiceOwner(
  options: {
    frameChanges?: boolean;
    adopted?: boolean;
    idleClock?: Parameters<typeof startServiceLiveHost>[0]["idleClock"];
  } = {},
) {
  const adopted = options.adopted ?? true;
  const f = await fixture(),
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
        "INSERT INTO sync_relay_current_files VALUES ('workspace','main','docs/a.md',?,'text',1)",
      )
      .run(base.evidence.projectedMarkdownSha256);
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

  // An empty host activates documents it gains on its next pass, every 20 ms.
  configureActivation(f, policy);
  const workspace = f.config.workspaces[0]! as ServiceWorkspace;
  f.config.workspaces = [];
  await f.save();

  let parked:
    | {
        method: string;
        entered: ReturnType<typeof deferred<void>>;
        release: ReturnType<typeof deferred<void>>;
      }
    | undefined;
  const requestListeners = new Set<(method: string) => void>();
  const replies = { diverge: false };
  const divergence = (id: number) =>
    new EngineRequestError(id, {
      code: "INVALID_PARAMS",
      message: "relay-origin-diverged",
      retry: "no",
    } as never);
  let departedAfter: string | undefined;
  // While pending, the engine applies nothing.
  const applied = new Map<string, Record<string, unknown>>(),
    lost = { pending: false };
  // Applied rows no settlement reached the file with yet. They keep the document's unload pending.
  const unsettled = new Set<string>();
  // Whether the engine's settlement reaches the file. Until it does, the same terminal settles again.
  const settlement = { materialized: true };
  // Release waits for settlement and a push, then keeps its first boundary.
  // Stop blocks local appends until the preparation is released or retirement begins.
  const engine: {
    boundary?: unknown;
    settledThrough?: number;
    reconciledThrough?: number;
    unpushed: number;
    capture: NativeOwnerActivation;
    adoption: { activationId: string; throughCursor: number | null };
    prepared?: Record<string, unknown>;
  } = {
    capture,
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
  type KeptOutbox = {
    binding: unknown;
    state: string;
    retryDeliveryId: string | null;
    appendKey: string;
  };
  const keptOutbox: KeptOutbox = {
    binding: undefined,
    state: "quarantined",
    retryDeliveryId: null,
    appendKey: "append-1",
  };
  const keptOutboxes = new Map<string, KeptOutbox>();
  const outboxOf = (request: { params: Record<string, unknown> }) =>
    keptOutboxes.get(String(request.params.outboxId)) ?? keptOutbox;
  const retryGranted = () =>
    [keptOutbox, ...keptOutboxes.values()].some((queue) => queue.retryDeliveryId !== null);
  // Earlier stores open read-only for recovery, by workspace, at most one each as the engine allows.
  // Each serves its own queue, whose head's append key names its root.
  const recoveryStores = new Map<string, { root: string; handle: string }>();
  let recoveryOpens = 0;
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
        pendingBytes: 1,
        pendingEntryCount: 1,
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
    const live = {
      firstEntryCursor: cursor("entryHeader", 1),
      frozenAtRefusedSeed: false,
      checkpointDigest: null,
      recoveryCheckpointDigest: null,
    };
    if (requested.part === "checkpoint") return { kind: "readChanged" };
    const [bytes, nextCursor] =
      requested.part === "header"
        ? ([Buffer.from(JSON.stringify({ ...header, ...live })), cursor("base")] as const)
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
  let client!: ReturnType<typeof clientFrom>["client"] & {
    captureOwnerActivation: ReturnType<typeof vi.fn>;
    sendLiveApplication: ReturnType<typeof vi.fn>;
    readLiveApplicationAck: ReturnType<typeof vi.fn>;
    sendLiveOwnerAdoption: ReturnType<typeof vi.fn>;
  };
  spawn.mockImplementation(async (options) => {
    const captured = clientFrom(options),
      discovery = captured.client.sendRequest.getMockImplementation()!;
    client = Object.assign(captured.client, {
      captureOwnerActivation: vi.fn(
        async (
          _request: unknown,
          _path: string,
          _maxBytes?: number,
          _signal?: AbortSignal,
          activationId?: string,
        ) => {
          const captured = engine.capture;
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
          input: { id: number },
          event: {
            metadata: { accepted: { receipt: { deliveryId: string; journalCursor: number } } };
          },
        ) => {
          const receipt = event.metadata.accepted.receipt;
          if (lost.pending)
            return { id: input.id, result: { status: "pending", reason: "application-pending" } };
          applied.set(receipt.deliveryId, {
            ...receipt,
            localYDocSequence: receipt.journalCursor + 1,
          });
          unsettled.add(receipt.deliveryId);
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
        async (_input: { id: number }, identity: { deliveryId: string }) => {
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
      if (held?.method === request.method) {
        parked = undefined;
        held.entered.resolve();
        await held.release.promise;
      }
      const reply = (result: unknown) => ({ id: request.id, result }) as never;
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
          return reply({ detached: true });
        case "liveApplication.unloadDocument": {
          if (retryGranted()) return reply({ status: "pending", reason: "delivery-pending" });
          if (unsettled.size) return reply({ status: "pending", reason: "settlement-pending" });
          return reply({ status: "unloaded" });
        }
        // Native registration accepts exactly the binding and the activation it serves.
        case "liveApplication.register": {
          if (Object.keys(request.params).join() !== "binding,activationId")
            throw new Error("INVALID_PARAMS: invalid-live-registration");
          return reply({ registrationId: 7 });
        }
        case "liveApplication.ownerState": {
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
          validatePreparationParams(request.params);
          const deliverable =
            native.entries.length > 0 &&
            (native.state === "active" || native.retryDeliveryId !== null);
          const granted = native.retryDeliveryId !== null || retryGranted();
          if (deliverable || granted)
            return reply(
              granted ? preparationWire.retryOutstanding : preparationWire.nativePending,
            );
          engine.prepared = { ...request.params };
          return reply(preparationWire.prepared);
        }
        case "liveApplication.releaseRetirementPreparation": {
          validatePreparationParams(request.params);
          const released = JSON.stringify(engine.prepared) === JSON.stringify(request.params);
          if (released) engine.prepared = undefined;
          return reply(released ? preparationWire.released : preparationWire.notReleased);
        }
        case "liveApplication.reconcileActivation": {
          // Its retirement began, which ends the block.
          engine.prepared = undefined;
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
            if (engine.unpushed) return reply({ status: "pending", reason: "parking" });
            if (engine.settledThrough !== engine.reconciledThrough)
              return reply({ status: "pending", reason: "reconciliation" });
          }
          engine.boundary ??= adoptedHere ? ownerBoundary() : null;
          return reply({ status: "released", replayed, boundary: engine.boundary });
        }
        case "liveApplication.settle": {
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
          if (!request.workspace?.startsWith("recovery-")) return reply(keptPage(request));
          const open = [...recoveryStores.values()].find(
            (store) => store.handle === request.workspace,
          );
          if (!open)
            throw new EngineRequestError(request.id, {
              code: "WORKSPACE_UNAVAILABLE",
              message: "workspace handle is unavailable",
              retry: "no",
            } as never);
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
          const { root, workspaceId } = request.params as { root: string; workspaceId: string },
            open = recoveryStores.get(workspaceId);
          if (open && open.root !== root)
            throw new EngineRequestError(request.id, {
              code: "CONFLICT",
              message: "a recovery store is already open for this workspace",
              retry: "no",
            } as never);
          recoveryStores.set(workspaceId, open ?? { root, handle: `recovery-${++recoveryOpens}` });
          return reply({ workspaceHandle: recoveryStores.get(workspaceId)!.handle });
        }
        case "liveApplication.closeRecoveryStore": {
          const open = [...recoveryStores].find(([, store]) => store.handle === request.workspace);
          if (!open)
            throw new EngineRequestError(request.id, {
              code: "WORKSPACE_UNAVAILABLE",
              message: "workspace handle is unavailable",
              retry: "no",
            } as never);
          recoveryStores.delete(open[0]);
          return reply({ closed: true });
        }
        case "sync.createHostedReplica":
          return reply({ hosted: true });
        case "sync.push":
          engine.unpushed = 0;
          return reply({ ...pushReply });
        case "sync.pullHosted":
          if (replies.diverge) throw divergence(request.id);
          departedAfter = request.params.departedAfter as string | undefined;
          return reply(hostedPass());
        case "sync.materializePendingCursor":
          return reply({ materialized: true });
        case "sync.commitCursor": {
          // A document with unpushed output cannot park. List it after the requested cursor.
          const departed =
            engine.unpushed && (departedAfter === undefined || document.objectId > departedAfter);
          return reply(hostedCommit(departed ? [document.objectId] : []));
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
    ...(options.idleClock ? { idleClock: options.idleClock } : {}),
    ...(options.frameChanges ? { frameChanges: createNamedFrameChanges(16) } : {}),
  });
  cleanup.push(() => host.close());
  return {
    f,
    raw,
    host,
    document,
    workspace,
    replies,
    settlement,
    engine,
    membership,
    keptOutbox,
    keptOutboxes,
    recoveryStores,
    native,
    nativeEdits,
    requestListeners,
    client: () => client,
    ownerCalls: () =>
      client.sendRequest.mock.calls
        .map((call) => (call as unknown[])[0] as { method: string; params: unknown })
        .filter((request) => request.method.startsWith("liveApplication."))
        .map((request) => [request.method, request.params]),
    applied,
    lost,
    validateJournal,
    prepareEdit: (value: string) => prepareEdit(value, host.coordinate),
    acceptEdit(value: string) {
      const committed = prepareEdit(value, host.coordinate)();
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
    park(method: string) {
      parked = { method, entered: deferred<void>(), release: deferred<void>() };
      return parked;
    },
  };
}

async function emptyServiceHost(options: Parameters<typeof completedServiceOwner>[0] = {}) {
  const o = await completedServiceOwner(options);
  const sibling = { workspaceId: "workspace", objectId: "object", path: "docs/a.md" };
  const activate = ServiceActivationDriver.prototype.activate,
    passes = { deliver: true };
  vi.spyOn(ServiceActivationDriver.prototype, "activate").mockImplementation(function (
    this: ServiceActivationDriver,
    ...args
  ) {
    if (!passes.deliver && args[0].path === sibling.path)
      return Promise.resolve({ kind: "pending" as const, reason: "paused" });
    return activate.apply(this, args);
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
  return {
    ...o,
    sibling,
    attach,
    detach,
    passes,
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
    nextPass: () => afterPass(o.f),
  };
}
const stay = { departing: [] };

it("arms a missing idle deadline on return and preserves it on the next return", async () => {
  let now = 100;
  const schedule = vi.fn((_atMs: number, _fire: () => void) => () => {});
  const o = await emptyServiceHost({ idleClock: { nowMs: () => now, schedule } });
  const workspaces = [o.workspace];
  // Queue both membership changes before a pass can finish the departure.
  const returnBeforeDeparture = () =>
    Promise.all([
      o.host.update({ workspaces, documents: [], departing: [o.sibling] }),
      o.host.update({ workspaces, documents: [o.sibling], ...stay }),
    ]);
  await returnBeforeDeparture();
  expect(o.host.retains(o.sibling)).toBe(true);
  expect(schedule).toHaveBeenCalledExactlyOnceWith(600_100, expect.any(Function));
  now = 200;
  await returnBeforeDeparture();
  expect(schedule).toHaveBeenCalledTimes(2);
  expect(schedule).toHaveBeenLastCalledWith(600_100, expect.any(Function));
});

// An empty host with the document shared with Edit, enrolled and ready.
async function enrolledServiceHost(options: { frameChanges?: boolean } = {}) {
  const o = await emptyServiceHost(options);
  o.f.storage.ensureOwnedLiveDocument({
    intent: "share",
    workspaceId: "workspace",
    ownerUserId: "owner",
    shareId: "share",
    path: o.sibling.path,
    nowMs: 10,
    guard() {},
  });
  await o.host.update({ workspaces: [o.workspace], documents: [o.sibling], ...stay });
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
    depart: () =>
      o.host.update({ workspaces: [o.workspace], documents: [], departing: [o.sibling] }),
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
  const identity = o.workspace.hostedReplication!.identity;
  o.f.storage.recordServiceKeptEdits({
    identity,
    outboxId: "kept-outbox",
    binding: o.binding,
    reason: "invalid-update",
    headDeliveryId: "refused",
    refusalKey: "refusal-1",
    nowMs: 1,
  });
  const engine = (method: string) =>
    o
      .client()
      .sendRequest.mock.calls.map(
        (call) => (call as unknown[])[0] as { method: string; workspace?: string; params: unknown },
      )
      .filter((request) => request.method === method);
  const other = (outboxId: string) => {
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
  };
  return { other, engine, identity };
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
  k.other("second-outbox");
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
    const acceptedEdit = doc.getMap("frontmatter").get("edit");
    for (const entry of queued) Y.applyUpdate(doc, entry.update);
    return {
      acceptedEdit,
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
    .prepare(`INSERT OR REPLACE INTO sync_relay_current_files(workspace_id,version_id,path,blob_sha256,content_kind,state_relay_seq)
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

// Proves: an activation the engine adopted, but whose adoption reply the relay
// lost before Stop, has no owner at the relay. Its retirement learns the
// adoption from the engine's reconciliation, captures the owner's cut and
// records the adoption, without adopting again, and retires at its boundary.
// A daemon that stops between the capture and the record captures again.
it("recovers a lost adoption reply after a restart while Stop retires the document", async () => {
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
  let ownersWhenLost: unknown;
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
    throw new Error("Adoption reply lost.");
  });
  // Any pass after the lost reply may recover the adoption through the open retirement, so these watch from the start.
  const cuts = vi.spyOn(LiveCommittedDeliveryStore.prototype, "captureOwnerCut");
  const acknowledge = LiveCommittedDeliveryStore.prototype.acknowledgeOwnerAdoption;
  let stopped = true;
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
  await vi.waitFor(() => expect(acks).toHaveBeenCalled());
  await o.host.close();
  const captured = cuts.mock.calls.length;
  expect(
    o.raw.prepare("SELECT COUNT(*) AS owners FROM sync_relay_live_delivery_owners").get(),
  ).toEqual({ owners: 0 });
  stopped = false;
  const host = await startServiceLiveHost({ ...o.f, frameChanges: createNamedFrameChanges(16) });
  cleanup.push(() => host.close());
  await host.update({ workspaces: [o.workspace], documents: [], departing: [o.sibling] });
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
  expect(o.client().sendLiveOwnerAdoption).not.toHaveBeenCalled();
});

// Proves: a diverged replica stops and detaches, its documents stay retained,
// and no later update attaches its store again on this daemon.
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

// The running host delivers and prepares the document before applying Stop.
const hostStop = (o: Enrolled) =>
  o.host.stop({ workspaceId: "workspace", objectId: "object" }, (prepared) =>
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
  );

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

it("keeps the owner queue revision stable during native reads and acknowledgements", async () => {
  const targets = vi.spyOn(ServiceActivationDriver.prototype, "addTarget");
  const o = await enrolledServiceHost();
  const driver = targets.mock.contexts[0];
  if (!(driver instanceof ServiceActivationDriver)) throw new Error("Missing activation driver.");
  const { changes } = driver.options;
  // Granting the retry wakes a parked host, so listen before it can finish a pass.
  const pass = o.nextPass();
  await refusedNative(o).grant();
  await pass;
  const revision = changes?.();
  expect(revision).toBeDefined();
  await o.host.drain(o.document);
  expect(o.native.entries).toEqual([]);
  expect(changes?.()).toBe(revision);
});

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
