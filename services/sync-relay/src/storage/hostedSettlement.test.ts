import { afterAll, afterEach, expect, it, vi } from "vitest";
import {
  registered,
  cleanupLiveDeliveryFixtures,
} from "../../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport.js";
import {
  nativeSettlementId,
  prepareHostedSettlements,
  settlementRecordDigest,
} from "./hostedSettlement.js";
import { fileWalks } from "../testing/index.js";
import type { StorageContext } from "./context.js";
import { workspaceUsageBytes } from "./workspaces.js";
import { assertReopenCopyQuota, writeAccountPlan } from "./accountPlans.js";
import { SyncRelayQuotaExceededError } from "./errors.js";
const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
afterEach(() => logged.mockClear());
afterEach(cleanupLiveDeliveryFixtures);
const refusedChecks = () =>
  logged.mock.calls.flatMap(
    ([line]) =>
      /^\[sync-relay\] live settlement refused at (\w+): workspace [^,]+, settlement [^,]+, check ([a-z-]+)\.$/u
        .exec(String(line))
        ?.slice(1)
        .join(" ") ?? [],
  );

import { createHash } from "node:crypto";

import { encodeStateAsUpdate } from "yjs";
import { createLiveMarkdownRegistrationValidator } from "@dohc/ydoc-projection/live-journal-validation";
import { stableJsonStringify } from "../canonicalJson.js";
import { initialAcceptedHistoryDigest } from "../liveAcceptedHistory.js";
import { RestoreHistoryBudget } from "./liveAcceptedHistory.js";
import { liveValidation } from "../liveValidation.js";
import { OwnerCommittedDelivery } from "../ownerCommittedDelivery.js";
import { OwnerKnownRefusals } from "@dohc/workspace-engine-client/owner-ydoc-drainer";
import type { EngineClient } from "@dohc/workspace-engine-client/daemon";
import {
  attachLiveJournalHistory,
  createLiveJournalHistoryAuthority,
} from "./liveJournalHistory.js";
const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const policy = {
  maxStructVisits: 1_000_000,
  maxValueNodeVisits: 5_000_000,
  maxDecodedPayloadByteVisits: 100_000_000,
  maxStructClientGroupVisits: 1_000_000,
  maxDeleteClientGroupVisits: 1_000_000,
  maxDeleteIntervalVisits: 1_000_000,
  maxIndexOperations: 10_000_000,
};
const normalize = createLiveMarkdownRegistrationValidator(policy);
function publication(
  f: ReturnType<typeof registered>,
  id: string,
  previous = 0,
  before = f.input.evidence.projectedMarkdownSha256,
  originSeq = 0,
  automation?: import("@dohc/live-session-contract/live-authorship").AutomationDeclaration,
  update?: Uint8Array,
  agentId = "trip",
  owner = false,
  // The owner engine's writer, which may spell the proven state differently
  // from the relay's.
  engine = (markdown: string) => markdown,
) {
  f.doc.gc = false;
  const baselineBytes = new TextEncoder().encode(f.input.evidence.projectedMarkdown);
  f.storage.putBlob({
    workspaceId: "workspace",
    sha256: hash(baselineBytes),
    content: baselineBytes,
    createdAtMs: 1,
  });
  const accountId = owner ? "owner" : "reader";
  const captured = f.capture(
    update ?? f.update("title", id),
    id,
    automation || owner
      ? { kind: "owner", userId: "owner" }
      : {
          kind: "named",
          userId: "reader",
          grantId: "grant",
        },
  );
  const accepted = f.storage.commitLiveUpdateJournal({
    ...captured,
    ...(automation
      ? { trustedAutomation: automation }
      : { trustedAccount: { accountId, name: owner ? "Owner" : "Reader" } }),
    metadata: automation
      ? captured.metadata
      : {
          ...captured.metadata,
          authorContext: {
            kind: "account",
            accountId,
            agent: {
              agentId,
              agentName: "Trip",
              onBehalfOf: "owner",
              depth: 2,
            },
          },
        },
  });
  expect(accepted.result).toMatchObject({ kind: "accepted" });
  const receipt = accepted.admitted!.metadata.accepted.receipt;
  const bytes = encodeStateAsUpdate(f.doc),
    stateSha = hash(bytes);
  const projected = normalize({
    document: f.input.evidence.document,
    currentPath: captured.metadata.binding.currentPath,
    checkpoint: bytes,
  });
  if (projected.kind !== "accepted") throw new Error(JSON.stringify(projected));
  const markdown = new TextEncoder().encode(engine(projected.evidence.projectedMarkdown)),
    markdownSha = hash(markdown);
  for (const [sha, content] of [
    [stateSha, bytes],
    [markdownSha, markdown],
  ] as const)
    f.storage.putBlob({
      workspaceId: "workspace",
      sha256: sha,
      content,
      createdAtMs: 1,
    });
  const row = f.raw
    .prepare("SELECT * FROM sync_relay_live_update_journal WHERE journal_cursor=?")
    .get(receipt.journalCursor)!;
  const prior = previous
    ? f.raw
        .prepare("SELECT * FROM sync_relay_live_update_journal WHERE journal_cursor=?")
        .get(previous)!
    : null;
  const namespace = String(row.relay_database_namespace),
    document = f.input.evidence.document;
  const acceptedEventCount =
    Number(row.accepted_event_count) - Number(prior?.accepted_event_count ?? 0);
  const record = {
    settlementId: "",
    relayDatabaseNamespace: namespace,
    binding: captured.metadata.binding,
    hostCoordinate: {
      hostId: "host",
      hostEpoch: 1,
      instanceId: "instance",
      connectionId: "connection",
    },
    previousCursor: previous,
    terminalCursor: receipt.journalCursor,
    previousYdocSequence: 0,
    localYdocSequence: 1,
    applicationCount: acceptedEventCount,
    nativeIntervalDigest: hash(`native-interval-${id}`),
    acceptedEventCount,
    acceptedIntervalDigest: hash(
      JSON.stringify([
        "live-settlement-accepted-interval-v1",
        [
          namespace,
          document.workspaceId,
          document.mainVersionId,
          document.objectId,
          document.lineageClaimId,
        ],
        [
          Number(prior?.accepted_event_count ?? 0),
          previous,
          prior?.accepted_evidence_digest ?? initialAcceptedHistoryDigest(namespace, document),
        ],
        [Number(row.accepted_event_count), receipt.journalCursor, row.accepted_evidence_digest],
      ]),
    ),
    momentId: id,
    markdownDigest: markdownSha,
    sourceStateVectorDigest: hash(`state-vector-${id}`),
    acceptedStateBlobSha256: stateSha,
    recordedAtMs: 1,
    restoreOperationId: null,
  };
  record.settlementId = nativeSettlementId(record);
  const payload = {
    momentId: id,
    objectId: document.objectId,
    versionId: "main",
    path: captured.metadata.binding.currentPath,
    operation: "write",
    payloadBeforePath: captured.metadata.binding.currentPath,
    payloadAfterPath: captured.metadata.binding.currentPath,
    payloadBeforeContentKind: "text",
    payloadBeforeBlobSha256: before,
    payloadAfterBlobSha256: markdownSha,
    payloadAfterByteLength: markdown.length,
    payloadAfterContentKind: "text",
    recordedAtMs: 1,
    settlementReference: {
      formatVersion: 1,
      recordDigest: settlementRecordDigest(record),
      record,
    },
  };
  const op = {
    originSeq,
    opKind: "moment.append",
    payloadJson: stableJsonStringify(payload),
    recordedAtMs: 1,
  };
  return { op, payload, record, receipt, markdownSha };
}
async function prepare(
  f: ReturnType<typeof registered>,
  ops: import("./types.js").SyncRelayLogInput[],
  budget?: RestoreHistoryBudget,
) {
  await prepareHostedSettlements(
    f.storage as StorageContext,
    { workspaceId: "workspace", originId: "proof", ops },
    budget,
  );
}
function append(f: ReturnType<typeof registered>, ops: import("./types.js").SyncRelayLogInput[]) {
  return f.storage.appendLogBatch({
    workspaceId: "workspace",
    originId: "proof",
    ops,
  });
}

it("authenticates full accepted state and publishes exact journal contributors twice, preserving payload and exact retry", async () => {
  const f = registered({ deployment: true });
  try {
    const first = publication(f, "first");
    await prepare(f, [first.op]);
    expect(append(f, [first.op]).inserted).toBe(1);
    const stored = f.storage.fetchLogCoordinate({
      workspaceId: "workspace",
      originId: "proof",
      originSeq: 0,
    })!;
    expect(stored.payloadJson).toBe(first.op.payloadJson);
    expect(stored.admittedAuthorSnapshot).toEqual([
      { kind: "human", humanId: "reader", humanName: "Reader" },
      {
        kind: "agent",
        agentId: "trip",
        agentName: "Trip",
        onBehalfOf: "reader",
        depth: 2,
      },
    ]);
    const retry = { ...first.op };
    await prepare(f, [retry]);
    expect(append(f, [retry]).skipped).toBe(1);
    f.write((db) =>
      db
        .prepare(
          "UPDATE sqlite_sequence SET seq=seq+17 WHERE name='sync_relay_live_update_journal'",
        )
        .run(),
    );
    const second = publication(f, "second", first.receipt.journalCursor, first.markdownSha, 1);
    await prepare(f, [second.op]);
    expect(append(f, [second.op])).toMatchObject({ inserted: 1 });
    expect(second.op).toMatchObject({
      settlementAdmission: { status: "accepted" },
    });
    expect(
      f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_live_settlement_bindings").get()?.n,
    ).toBe(2);
  } finally {
    f.close();
  }
});

it.each([true])(
  "settles the cut before a receipt in the adoption pass, restart=%s",
  async (restart) => {
    const f = registered();
    const history = createLiveJournalHistoryAuthority({
      namespace: "handover-test",
      reconciled: true,
    });
    attachLiveJournalHistory(f.storage as StorageContext, history);
    try {
      f.write((db) =>
        db
          .prepare(
            "INSERT INTO sqlite_sequence(name,seq) VALUES ('sync_relay_live_update_journal',6)",
          )
          .run(),
      );
      const first = publication(f, "handover");
      await prepare(f, [first.op]);
      expect(append(f, [first.op]).settlementRefusals).toBeUndefined();
      expect(first.receipt.journalCursor).toBe(7);
      let fileDigest = f.input.evidence.projectedMarkdownSha256,
        terminal = first.receipt,
        requestId = 0;
      let next: ReturnType<typeof publication> | undefined,
        failSettle = restart,
        cutSettled = false;
      const methods: string[] = [];
      const client = {
        async sendRequest(input: Parameters<EngineClient["sendRequest"]>[0]) {
          methods.push(input.method);
          if (input.method === "liveApplication.register")
            return { id: input.id, result: { registrationId: 1 } };
          if (input.method === "liveApplication.ownerState")
            return {
              id: input.id,
              result: {
                adoptionId: "handover",
                expectedLocalSequence: 1,
                throughCursor: null,
                sessionId: "session",
              },
            };
          if (input.method === "liveApplication.ownerOutbox") {
            // A collaborator keeps typing while this delivery pass drains the
            // outbox. The pass reads the empty queue once before the cut, too.
            if (cutSettled) next ??= publication(f, "typed-through-handover", 7, fileDigest, 1);
            return {
              id: input.id,
              result: { outboxId: null, pendingBytes: 0, state: "active", retryDeliveryId: null },
            };
          }
          expect(input.method).toBe("liveApplication.settle");
          if (failSettle) {
            failSettle = false;
            throw new Error("relay restarted before empty settle");
          }
          const empty = terminal.journalCursor === 7;
          fileDigest = empty ? first.markdownSha : next!.markdownSha;
          cutSettled = true;
          return {
            id: input.id,
            result: {
              status: "settled",
              settlement: {
                settlementId: empty ? null : next!.record.settlementId,
                previousCursor: 7,
                terminalCursor: terminal.journalCursor,
                applicationCount: empty ? 0 : 1,
                localYDocSequence: empty ? 1 : 2,
                momentId: empty ? "cut" : "typed-through-handover",
                markdownDigest: fileDigest,
                materialized: true,
                collectionReconcileRequired: false,
              },
            },
          };
        },
        async sendLiveOwnerAdoption(input: Parameters<EngineClient["sendLiveOwnerAdoption"]>[0]) {
          return {
            id: input.id,
            result: {
              status: "adopted",
              adoption: {
                adoptionId: "handover",
                localYDocSequence: 1,
                terminalCursor: 7,
                adoptionReplayed: false,
              },
            },
          };
        },
        async sendLiveApplication(
          input: Parameters<EngineClient["sendLiveApplication"]>[0],
          event: Parameters<EngineClient["sendLiveApplication"]>[1],
        ) {
          terminal = event.metadata.accepted.receipt;
          return {
            id: input.id,
            result: {
              status: "applied",
              ack: { ...terminal, localYDocSequence: 2, applicationReplayed: false },
            },
          };
        },
      } as unknown as EngineClient;
      const consumer = () =>
        new OwnerCommittedDelivery(f.storage, history, {
          client,
          workspace: "handle",
          host: f.input.host,
          deadlineMs: 1000,
          nextRequestId: () => ++requestId,
          bounds: { maxBytes: 1_000_000, maxEvents: 100 },
          ownerAdmission: {
            trustedAccount: () => ({ accountId: "owner", name: "Owner" }),
            workspaceIds: new Set(["workspace"]),
            maxEntriesPerDrain: 10,
            maxBytesPerDrain: 1_000_000,
            refusals: new OwnerKnownRefusals(),
            validate: () => {
              throw new Error("Empty outbox");
            },
          },
        });
      let delivery = consumer();
      if (restart) {
        await expect(delivery.drain(f.input.evidence.document)).rejects.toThrow("relay restarted");
        expect(methods.filter((method) => method === "liveApplication.ownerOutbox")).toHaveLength(
          1,
        );
        expect(methods.at(-1)).toBe("liveApplication.settle");
        delivery = consumer();
      }
      expect(await delivery.drain(f.input.evidence.document)).toMatchObject({
        kind: "done",
        terminalReceipt: { journalCursor: 8 },
      });
      const settledAt = methods.lastIndexOf("liveApplication.settle");
      expect(methods[settledAt - 1]).toBe("liveApplication.ownerOutbox");
      expect(methods.slice(settledAt + 1)).toContain("liveApplication.ownerOutbox");
      expect(next!.payload.payloadBeforeBlobSha256).toBe(first.markdownSha);
      await delivery.settle(f.input.evidence.document);
      await prepare(f, [next!.op]);
      expect(append(f, [next!.op]).settlementRefusals).toBeUndefined();
      expect(next!.op).toMatchObject({ settlementAdmission: { status: "accepted" } });
      expect(f.doc.getMap("frontmatter").get("title")).toBe("typed-through-handover");
      expect(refusedChecks()).toEqual([]);
    } finally {
      f.close();
    }
  },
);
it.each([
  ["scope", "record-namespace"],
  ["authors", "client-authors"],
  ["length", "markdown-length"],
])("consumes forged %s proof without changing current content", async (field, check) => {
  const f = registered({ deployment: true });
  try {
    const first = publication(f, "first", 0, f.input.evidence.projectedMarkdownSha256, 0);
    const payload = structuredClone(first.payload) as Record<string, unknown>,
      reference = payload.settlementReference as {
        record: Record<string, unknown>;
        recordDigest: string;
      };
    if (field === "scope") reference.record.relayDatabaseNamespace = "other";
    if (field === "authors") payload.authors = [{ kind: "agent", agentId: "forged" }];
    if (field === "length")
      payload.payloadAfterByteLength = Number(payload.payloadAfterByteLength) + 1;
    // Each forgery names its own settlement, so only the proof it changes refuses it.
    reference.record.settlementId = nativeSettlementId(reference.record);
    reference.recordDigest = settlementRecordDigest(reference.record);
    first.op.payloadJson = stableJsonStringify(payload);
    await prepare(f, [first.op]);
    const result = append(f, [first.op]);
    expect(result.settlementRefusals).toHaveLength(1);
    expect(refusedChecks()).toEqual([`prepare ${check}`]);
    expect(
      f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_live_settlement_bindings").get()?.n,
    ).toBe(0);
  } finally {
    f.close();
  }
});
it("keeps all proof and log changes atomic when append guard refuses", async () => {
  const f = registered({ deployment: true });
  try {
    const first = publication(f, "first");
    await prepare(f, [first.op]);
    expect(() =>
      f.storage.appendLogBatch({
        workspaceId: "workspace",
        originId: "proof",
        ops: [first.op],
        guard() {
          throw new Error("revoked");
        },
      }),
    ).toThrow("revoked");
    expect(
      f.raw.prepare("SELECT COUNT(*) AS n FROM sync_relay_live_settlement_bindings").get()?.n,
    ).toBe(0);
    expect(f.storage.maxOriginSeq("workspace", "proof")).toBe(-1);
  } finally {
    f.close();
  }
});
afterAll(async () => {
  await liveValidation.close();
});

it("refuses a different full CRDT state even when its Markdown projection is unchanged", async () => {
  const f = registered({ deployment: true });
  try {
    const first = publication(f, "hidden-state");
    f.doc.getMap("frontmatter").set("temporary", "changed");
    f.doc.getMap("frontmatter").delete("temporary");
    const bytes = encodeStateAsUpdate(f.doc);
    const state = normalize({
      document: f.input.evidence.document,
      currentPath: first.record.binding.currentPath,
      checkpoint: bytes,
    });
    expect(state.kind).toBe("accepted");
    if (state.kind !== "accepted") throw new Error("Invalid fixture state.");
    expect(state.evidence.projectedMarkdownSha256).toBe(first.markdownSha);
    const sha = hash(bytes);
    f.storage.putBlob({ workspaceId: "workspace", sha256: sha, content: bytes, createdAtMs: 1 });
    first.record.acceptedStateBlobSha256 = sha;
    first.payload.settlementReference.recordDigest = settlementRecordDigest(first.record);
    first.op.payloadJson = stableJsonStringify(first.payload);
    await prepare(f, [first.op]);
    expect(append(f, [first.op]).settlementRefusals).toHaveLength(1);
    expect(refusedChecks()).toEqual(["prepare state-digest"]);
  } finally {
    f.close();
  }
});

it("refuses new live updates when the account is full, while letting already-admitted edits upload settlement blobs and settle", async () => {
  const f = registered({ deployment: true });
  try {
    f.doc.gc = false;
    const baselineBytes = new TextEncoder().encode(f.input.evidence.projectedMarkdown);
    f.storage.putBlob({
      workspaceId: "workspace",
      sha256: hash(baselineBytes),
      content: baselineBytes,
      createdAtMs: 1,
    });
    // Admit one live edit while the account is unlimited.
    const firstCaptured = f.capture(f.update("title", "before-cap"), "before-cap", {
      kind: "owner",
      userId: "owner",
    });
    const accepted = f.storage.commitLiveUpdateJournal({
      ...firstCaptured,
      trustedAccount: { accountId: "owner", name: "Owner" },
    });
    expect(accepted.result).toMatchObject({ kind: "accepted" });
    const receipt = accepted.admitted!.metadata.accepted.receipt;
    const stateBytes = encodeStateAsUpdate(f.doc);
    const stateSha = hash(stateBytes);
    const projected = normalize({
      document: f.input.evidence.document,
      currentPath: firstCaptured.metadata.binding.currentPath,
      checkpoint: stateBytes,
    });
    if (projected.kind !== "accepted") throw new Error(JSON.stringify(projected));
    const markdownBytes = new TextEncoder().encode(projected.evidence.projectedMarkdown);
    const markdownSha = hash(markdownBytes);

    // Downgrade the owner to a 1-byte storage cap before settlement blobs upload.
    (f.storage as StorageContext).tx(() =>
      writeAccountPlan(f.storage as StorageContext, "owner", {
        planName: "Free",
        storageQuotaBytes: 1,
        maxWorkspaces: null,
        maxPublications: null,
        updatedAtMs: 10,
      }),
    );

    // New live updates are now refused at admission against the account storage quota.
    const secondCaptured = f.capture(f.update("title", "after-cap"), "after-cap", {
      kind: "owner",
      userId: "owner",
    });
    expect(() =>
      f.storage.commitLiveUpdateJournal({
        ...secondCaptured,
        trustedAccount: { accountId: "owner", name: "Owner" },
      }),
    ).toThrow(SyncRelayQuotaExceededError);

    // Arbitrary new blob uploads are also refused against the account storage quota.
    const prepared = vi.spyOn((f.storage as StorageContext).db, "prepare");
    const unrelated = new TextEncoder().encode("arbitrary-new-upload");
    expect(() =>
      f.storage.putBlob({
        workspaceId: "workspace",
        sha256: hash(unrelated),
        content: unrelated,
        createdAtMs: 2,
      }),
    ).toThrow(SyncRelayQuotaExceededError);

    const query = prepared.mock.calls.find(
      ([sql]) => sql.includes("FROM sync_relay_live_settlement_cuts") && sql.includes("CROSS JOIN"),
    )![0];
    prepared.mockRestore();
    const plan = f.raw
      .prepare("EXPLAIN QUERY PLAN " + query)
      .all(stateSha, stateBytes.length, stateSha, stateBytes.length, "workspace")
      .map(({ detail }) => String(detail))
      .join("\n");
    expect(plan).toContain("idx_settlement_state");
    expect(plan).toContain("idx_settlement_markdown");
    expect(plan).toContain("SEARCH j USING INTEGER PRIMARY KEY");
    expect(plan).not.toContain("SEARCH j USING COVERING INDEX");

    // A common digest can also belong to many cuts in another workspace.
    // Those cuts cannot grant an exemption, or hide the local Markdown cut.
    f.write((db) => {
      db.exec(
        "INSERT INTO sync_relay_workspaces(workspace_id,owner_user_id,created_at_ms) VALUES('other','other-owner',0)",
      );
      const insert =
        db.prepare(`INSERT INTO sync_relay_live_update_journal(delivery_id,update_digest,workspace_id,main_version_id,
        object_id,lineage_claim_id,current_path,selector_paths_json,restore_fence_generation,principal_kind,principal_id,
        accepting_host_epoch,received_at_ms,update_bytes,relay_database_namespace,accepted_event_count,accepted_evidence_digest,accepted_metadata_bytes)
        SELECT ?,update_digest,'other',main_version_id,object_id,lineage_claim_id,current_path,selector_paths_json,restore_fence_generation,
        principal_kind,principal_id,accepting_host_epoch,received_at_ms,update_bytes,relay_database_namespace,accepted_event_count,accepted_evidence_digest,accepted_metadata_bytes
        FROM sync_relay_live_update_journal WHERE journal_cursor=?`);
      const cut = db.prepare("INSERT INTO sync_relay_live_settlement_cuts VALUES(?,?,?,?,?)");
      for (let i = 0; i < 65; i++) {
        const cursor = insert.run("other-" + i, receipt.journalCursor).lastInsertRowid;
        cut.run(cursor, hash(unrelated), markdownSha, unrelated.length, markdownBytes.length);
      }
    });
    expect(() =>
      f.storage.putBlob({
        workspaceId: "workspace",
        sha256: hash(unrelated),
        content: unrelated,
        createdAtMs: 2,
      }),
    ).toThrow(SyncRelayQuotaExceededError);

    // A Collection's copy that fits the workspace but passes the account's limit leaves that room to the edit.
    const context = f.storage as StorageContext;
    Object.assign(context.options, {
      workspaceQuotaBytes: workspaceUsageBytes(context, "workspace") + 6 * 1024 * 1024,
    });
    expect(() => assertReopenCopyQuota(context, "workspace", 5 * 1024 * 1024, () => {})).toThrow(
      SyncRelayQuotaExceededError,
    );

    // Already-admitted unsettled edits can still upload their relay-verified settlement blobs and settle.
    expect(
      f.storage.putBlob({
        workspaceId: "workspace",
        sha256: stateSha,
        content: stateBytes,
        createdAtMs: 2,
      }).alreadyHad,
    ).toBe(false);
    expect(
      f.storage.putBlob({
        workspaceId: "workspace",
        sha256: markdownSha,
        content: markdownBytes,
        createdAtMs: 2,
      }).alreadyHad,
    ).toBe(false);

    const row = f.raw
      .prepare("SELECT * FROM sync_relay_live_update_journal WHERE journal_cursor=?")
      .get(receipt.journalCursor)!;
    const namespace = String(row.relay_database_namespace);
    const document = f.input.evidence.document;
    const acceptedEventCount = Number(row.accepted_event_count);
    const record = {
      settlementId: "",
      relayDatabaseNamespace: namespace,
      binding: firstCaptured.metadata.binding,
      hostCoordinate: {
        hostId: "host",
        hostEpoch: 1,
        instanceId: "instance",
        connectionId: "connection",
      },
      previousCursor: 0,
      terminalCursor: receipt.journalCursor,
      previousYdocSequence: 0,
      localYdocSequence: 1,
      applicationCount: acceptedEventCount,
      nativeIntervalDigest: hash("native-interval-before-cap"),
      acceptedEventCount,
      acceptedIntervalDigest: hash(
        JSON.stringify([
          "live-settlement-accepted-interval-v1",
          [
            namespace,
            document.workspaceId,
            document.mainVersionId,
            document.objectId,
            document.lineageClaimId,
          ],
          [0, 0, initialAcceptedHistoryDigest(namespace, document)],
          [acceptedEventCount, receipt.journalCursor, row.accepted_evidence_digest],
        ]),
      ),
      momentId: "before-cap",
      markdownDigest: markdownSha,
      sourceStateVectorDigest: hash("state-vector-before-cap"),
      acceptedStateBlobSha256: stateSha,
      recordedAtMs: 2,
      restoreOperationId: null,
    };
    record.settlementId = nativeSettlementId(record);
    const payload = {
      momentId: "before-cap",
      objectId: document.objectId,
      versionId: "main",
      path: firstCaptured.metadata.binding.currentPath,
      operation: "write",
      payloadBeforePath: firstCaptured.metadata.binding.currentPath,
      payloadAfterPath: firstCaptured.metadata.binding.currentPath,
      payloadBeforeContentKind: "text",
      payloadBeforeBlobSha256: f.input.evidence.projectedMarkdownSha256,
      payloadAfterBlobSha256: markdownSha,
      payloadAfterByteLength: markdownBytes.length,
      payloadAfterContentKind: "text",
      recordedAtMs: 2,
      settlementReference: {
        formatVersion: 1,
        recordDigest: settlementRecordDigest(record),
        record,
      },
    };
    const op = {
      originSeq: 0,
      opKind: "moment.append",
      payloadJson: stableJsonStringify(payload),
      recordedAtMs: 2,
    };
    await prepare(f, [op]);
    expect(append(f, [op])).toMatchObject({ inserted: 1 });
    expect(op).toMatchObject({ settlementAdmission: { status: "accepted" } });
    expect(refusedChecks()).toEqual([]);
  } finally {
    f.close();
  }
});

it("starts the first settlement after a Stop from the owner's save, looked up by path", async () => {
  const f = registered({ deployment: true });
  try {
    const first = publication(f, "first");
    await prepare(f, [first.op]);
    append(f, [first.op]);
    const next = publication(f, "after-resume", first.receipt.journalCursor, "", 1);
    next.payload.payloadBeforeBlobSha256 = next.markdownSha;
    next.op.payloadJson = stableJsonStringify(next.payload);
    next.op.originSeq = 1;
    const path = first.record.binding.currentPath;
    f.storage.appendLogBatch({
      workspaceId: "workspace",
      originId: "owner-laptop",
      ops: [
        {
          originSeq: 0,
          opKind: "moment.append",
          recordedAtMs: 2,
          payloadJson: stableJsonStringify({
            momentId: "owner-save",
            objectId: first.record.binding.objectId,
            versionId: "main",
            path,
            operation: "write",
            payloadBeforePath: path,
            payloadAfterPath: path,
            payloadBeforeContentKind: "text",
            payloadBeforeBlobSha256: first.markdownSha,
            payloadAfterBlobSha256: next.markdownSha,
            payloadAfterByteLength: 1,
            payloadAfterContentKind: "text",
            recordedAtMs: 2,
          }),
        },
      ],
    });
    const prepared = vi.spyOn((f.storage as StorageContext).db, "prepare");
    let statements: string[];
    try {
      await prepare(f, [next.op]);
      expect(append(f, [next.op]).settlementRefusals).toBeUndefined();
      statements = prepared.mock.calls.map(([sql]) => sql);
    } finally {
      prepared.mockRestore();
    }
    expect(statements).toContainEqual(expect.stringContaining("AS settled_seq"));
    expect(fileWalks(f.raw, statements)).toEqual([]);
  } finally {
    f.close();
  }
});
