import { DiscussionActivityHub } from "./discussionActivity";
import { afterEach, expect, it, vi } from "vitest";
import { sha256Hex } from "@dohc/workspace-core/hash";
import {
  fixture as ticketFixture,
  binding,
  preparedStop,
  retainServiceActivation,
  scope,
} from "./liveTickets.test-helper";
import { authorizeServiceHostReplication, deriveServiceHostBearer } from "./serviceHostCredential";
import { createServiceHostReplication } from "./serviceHostReplication";
import { hostedRowDecision, hostedWriteAllowed } from "./serviceHostFeed";
import { parseLogOp, SERVICE_HOST_ORIGIN_PREFIX, type LogAuthorNameLookup } from "./relayLogInputs";
import { referencedBlobShas } from "./storage/blobReferences";
import { stableJsonStringify } from "./canonicalJson";
import { openSyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { workspaceUsageBytes } from "./storage/workspaces";
import { retireUncoveredServiceActivations } from "./storage/serviceHostEnrollment";
import { appendLiveRoomEdit } from "./storage/liveRoomEdits";
import { recordLiveRoomCopyWritten } from "./storage/liveRoomPauses";
import { liveEditors } from "./liveEditors";
import * as Yjs from "yjs";
import nativeAuthoredSettlement from "./testing/fixtures/nativeAuthoredSettlement.json";
import {
  noteResolve,
  RESOLVE_BLOBS,
  resolveShadows,
  WITHHELD_RESOLVES,
  type NoteResolvePayload,
} from "./singleNoteResolve.test-helper";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
});
const key = new Uint8Array(32).fill(17),
  namespace = "service-feed-test";
const identity = "replicationEpoch=epoch&streamIdentity=stream";
const ws = scope.workspaceId;
const HOST_ORIGIN = `${SERVICE_HOST_ORIGIN_PREFIX}native`;

type Op = {
  relaySeq: number;
  originId: string;
  originSeq: number;
  opKind: string;
  payload: Record<string, unknown>;
};
type Page = {
  scope: { token: string; documents: Array<{ objectId: string; path: string }> };
  ops: Op[];
  nextCursor: number;
  hasMore: boolean;
};
type PushAnswer = {
  accepted: number;
  inserted: number;
  skipped: number;
  currentMaxOriginSeq: number;
  refusals?: Array<{ originId: string; originSeq: number; opKind: string; reason: string }>;
};

const blob = (text: string) => {
  const content = new Uint8Array(new TextEncoder().encode(text));
  return { content, sha256: sha256Hex(content) };
};
const A = blob("hosted a"),
  B = blob("hosted b"),
  C = blob("view c"),
  P = blob("private secret"),
  Y = blob("ydoc a"),
  YP = blob("ydoc private");

type Blob = ReturnType<typeof blob>;
function write(objectId: string, path: string, after: Blob, extra: Record<string, unknown> = {}) {
  return {
    momentId: `moment-${objectId}-${path}`,
    objectId,
    versionId: "main",
    operation: "write",
    path,
    payloadAfterPath: path,
    payloadAfterBlobSha256: after.sha256,
    payloadAfterByteLength: after.content.byteLength,
    payloadAfterContentKind: "text",
    recordedAtMs: 1,
    ...extra,
  };
}
function rename(objectId: string, from: string, to: string, content: Blob) {
  return {
    momentId: `moment-${objectId}-${to}`,
    objectId,
    versionId: "main",
    operation: "rename",
    path: to,
    beforePath: from,
    payloadBeforePath: from,
    payloadBeforeBlobSha256: content.sha256,
    payloadAfterPath: to,
    payloadAfterBlobSha256: content.sha256,
    payloadAfterByteLength: content.content.byteLength,
    payloadAfterContentKind: "text",
    recordedAtMs: 2,
  };
}
function ydoc(objectId: string, path: string, update: { sha256: string }) {
  return {
    versionId: "main",
    objectId,
    path,
    contentKind: "richdoc",
    updateBlobSha256: update.sha256,
    isBaseState: false,
    lineageClaimId: binding.lineageClaimId,
  };
}

async function fixture(lookupUserDisplayName?: LogAuthorNameLookup) {
  const f = await ticketFixture();
  cleanup.push(f.close);
  f.storage.claimWorkspaceIdentity({
    workspaceId: ws,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  for (const { sha256, content } of [A, B, C, P, Y, YP])
    f.storage.putBlob({ workspaceId: ws, sha256, content, createdAtMs: 1 });
  let ownerSeq = 0;
  const append = (...payloads: Array<[string, Record<string, unknown>]>) =>
    f.storage.appendLogBatch({
      workspaceId: ws,
      originId: "owner-device",
      ops: payloads.map(([opKind, payload]) =>
        parseLogOp({ originSeq: ownerSeq++, opKind, recordedAtMs: 1, payload }),
      ),
    });
  append(
    ["workspace.init", {}],
    ["moment.append", write(binding.objectId, "docs/a.md", A)],
    ["moment.append", write("object-private", "private/secret.md", P)],
    ["moment.append", write("object-view", "view/c.md", C)],
    ["moment.append", write("object-b", "docs/b.md", B)],
    ["ydoc.update", ydoc(binding.objectId, "docs/a.md", Y)],
    ["ydoc.update", ydoc("object-private", "private/secret.md", YP)],
  );
  const share = (shareId: string, paths: string[], access: string) => {
    f.raw
      .prepare(
        "INSERT INTO sync_relay_shares(share_id,workspace_id,granter_user_id,selector_json,created_at_ms) VALUES (?,?,'owner-1',?,0)",
      )
      .run(shareId, ws, JSON.stringify({ paths, versionId: null }));
    f.raw
      .prepare(`INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
      VALUES (?,?,'user','reader-2',NULL,?,1,'active',0,NULL,NULL)`)
      .run(`grant-${shareId}`, shareId, access);
  };
  const setGrant = (shareId: string, change: string) =>
    f.raw.prepare(`UPDATE sync_relay_share_grants SET ${change} WHERE share_id=?`).run(shareId);
  const enroll = (path: string, shareId = scope.shareId) =>
    f.storage.ensureOwnedLiveDocument({
      intent: "share",
      workspaceId: ws,
      ownerUserId: "owner-1",
      shareId,
      path,
      nowMs: 10,
      guard() {},
    });
  const bearer = deriveServiceHostBearer(enroll("docs/a.md"), { key, namespace });
  const handle = createServiceHostReplication({
    activity: new DiscussionActivityHub(),
    storage: f.storage,
    prefix: "dohc-service-v1.",
    hostedFeed: true,
    lookupUserDisplayName,
    authorize: (input) => authorizeServiceHostReplication(f.storage, { key, namespace, ...input }),
  });
  const request = (
    method: string,
    suffix: string,
    body?: BodyInit,
    contentType = "application/json",
  ) =>
    handle(
      new Request(`https://relay.test/sync/${ws}/hosted/${suffix}`, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          ...(body === undefined ? {} : { "content-type": contentType }),
        },
        ...(body === undefined ? {} : { body }),
      }),
    );
  const page = async (query = "") => {
    const response = await request("GET", `log?${identity}${query}`);
    expect(response.status).toBe(200);
    return (await response.json()) as Page;
  };
  const read = async (query = "") => {
    const { scope: current } = await page();
    return page(`&scope=${current.token}${query}`);
  };
  const push = (
    ops: Array<[string, Record<string, unknown>]>,
    firstSeq = 0,
    originId = HOST_ORIGIN,
  ) =>
    request(
      "POST",
      "log",
      JSON.stringify({
        replicationEpoch: "epoch",
        streamIdentity: "stream",
        originId,
        ops: ops.map(([opKind, payload], index) => ({
          originSeq: firstSeq + index,
          opKind,
          recordedAtMs: 3,
          payload,
        })),
      }),
    );
  const upload = async ({ content, sha256 }: Blob) =>
    expect(
      (await request("PUT", `blobs/${sha256}`, content, "application/octet-stream")).status,
    ).toBe(200);
  const blobStatus = async (sha256: string) => (await request("GET", `blobs/${sha256}`)).status;
  const hostCoordinate = (originSeq: number) =>
    f.storage.fetchLogCoordinate({ workspaceId: ws, originId: HOST_ORIGIN, originSeq });
  const objects = (feed: Page) => [
    ...new Set(
      feed.ops.map((op) =>
        op.opKind === "workspace.init" ? "workspace" : String(op.payload.objectId),
      ),
    ),
  ];
  const uploads = () =>
    f.raw
      .prepare("SELECT count(*) AS count FROM sync_relay_service_host_uploads WHERE workspace_id=?")
      .get(ws)!.count;
  return {
    ...f,
    handle,
    bearer,
    append,
    share,
    setGrant,
    enroll,
    request,
    page,
    read,
    push,
    upload,
    blobStatus,
    hostCoordinate,
    objects,
    uploads,
  };
}

it("serves hosted rows unchanged and refuses private files, their blobs and coordinates", async () => {
  const f = await fixture();
  const first = await f.page();
  expect(first.ops).toEqual([]);
  expect(first.scope.documents).toEqual([{ objectId: binding.objectId, path: "docs/a.md" }]);
  const feed = await f.read();
  expect(f.objects(feed)).toEqual(["workspace", binding.objectId]);
  expect(feed.ops.map((op) => op.opKind)).toEqual([
    "workspace.init",
    "moment.append",
    "ydoc.update",
  ]);
  // Identity survives: the host needs the object, moment and lineage coordinates.
  expect(feed.ops[1]!.payload).toEqual(write(binding.objectId, "docs/a.md", A));
  expect(feed.ops[1]).toMatchObject({ originId: "owner-device", originSeq: 1 });
  expect(feed.ops[2]!.payload).toEqual(ydoc(binding.objectId, "docs/a.md", Y));
  expect(feed.nextCursor).toBeGreaterThan(feed.ops.at(-1)!.relaySeq);
  expect(feed.hasMore).toBe(false);
  expect(JSON.stringify(feed)).not.toMatch(/secret|object-private|object-view|object-b/);

  for (const sha256 of [A.sha256, Y.sha256]) expect(await f.blobStatus(sha256)).toBe(200);
  for (const sha256 of [P.sha256, YP.sha256, B.sha256, C.sha256])
    expect(await f.blobStatus(sha256)).toBe(404);
  const absent = "f".repeat(64);
  const have = await f.request(
    "POST",
    "blobs/have",
    JSON.stringify({ sha256s: [A.sha256, P.sha256, absent] }),
  );
  expect(await have.json()).toEqual({ ok: true, missing: [P.sha256, absent] });
  const put = async (content: Uint8Array<ArrayBuffer>, sha256: string) =>
    (await f.request("PUT", `blobs/${sha256}`, content, "application/octet-stream")).json();
  expect(await put(P.content, P.sha256)).toMatchObject({ alreadyHad: false });
  expect(await put(A.content, A.sha256)).toMatchObject({ alreadyHad: true });

  const coordinate = async (seq: number) =>
    (await f.request("GET", `log/owner-device/${seq}?${identity}`)).json();
  expect(await coordinate(1)).toMatchObject({
    status: "present",
    op: { payload: write(binding.objectId, "docs/a.md", A) },
  });
  expect(await coordinate(2)).toEqual({ ok: true, status: "absent" });
  expect(await coordinate(6)).toEqual({ ok: true, status: "absent" });
});

it("keeps documents shared only with View or Comment access out of the feed", async () => {
  const f = await fixture();
  // Enrolling needs Edit, so the share drops to View after it enrolls.
  f.share("view-share", ["view"], "edit");
  f.enroll("view/c.md", "view-share");
  f.setGrant("view-share", "access='view'");
  expect((await f.page()).scope.documents.map((row) => row.objectId)).toEqual([binding.objectId]);
  expect(f.objects(await f.read())).not.toContain("object-view");
  expect(await f.blobStatus(C.sha256)).toBe(404);
  f.setGrant("view-share", "access='comment'");
  expect(f.objects(await f.read())).not.toContain("object-view");
  f.setGrant("view-share", "access='edit'");
  expect(f.objects(await f.read())).toContain("object-view");
  expect(await f.blobStatus(C.sha256)).toBe(200);
});

it("serves the union of overlapping Edit grants until the last covering grant is revoked", async () => {
  const f = await fixture();
  f.share("single-share", ["docs/a.md"], "edit");
  f.enroll("docs/b.md");
  expect(f.objects(await f.read())).toEqual(["workspace", binding.objectId, "object-b"]);
  f.setGrant(scope.shareId, "status='revoked',revoked_at_ms=20");
  expect(f.objects(await f.read())).toEqual(["workspace", binding.objectId]);
  expect(await f.blobStatus(B.sha256)).toBe(404);
  f.setGrant("single-share", "status='revoked',revoked_at_ms=20");
  const empty = await f.read();
  expect(empty.scope.documents).toEqual([]);
  expect(f.objects(empty)).toEqual(["workspace"]);
  expect(await f.blobStatus(A.sha256)).toBe(404);
});

it("announces a grown scope before any row and backfills the new document below the cursor", async () => {
  const f = await fixture();
  const before = await f.read();
  const cursor = before.nextCursor;
  f.enroll("docs/b.md");
  // The old scope serves nothing, so the reader cannot pass the new document's rows.
  const stale = await f.page(`&scope=${before.scope.token}&since=${cursor}`);
  expect(stale.ops).toEqual([]);
  expect(stale.nextCursor).toBe(cursor);
  expect(stale.scope.token).not.toBe(before.scope.token);
  expect(stale.scope.documents.map((row) => row.objectId)).toEqual([binding.objectId, "object-b"]);
  expect((await f.page(`&scope=${stale.scope.token}&since=${cursor}`)).ops).toEqual([]);
  const backfill = await f.page(`&scope=${stale.scope.token}&since=0&object=object-b`);
  expect(backfill.ops.map((op) => [op.opKind, op.payload.objectId])).toEqual([
    ["moment.append", "object-b"],
  ]);
  const refused = await f.request(
    "GET",
    `log?${identity}&scope=${stale.scope.token}&object=object-private`,
  );
  expect(refused.status).toBe(400);
});

it("refuses each write outside the hosted documents at its own coordinate and lets accepted edits settle after revocation", async () => {
  const f = await fixture();
  const update = blob("settled update");
  await f.upload(update);
  const outside: Array<[string, Record<string, unknown>]> = [
    ["moment.append", write("object-private", "private/secret.md", update)],
    ["ydoc.update", ydoc("object-private", "private/secret.md", update)],
    ["moment.append", rename(binding.objectId, "docs/a.md", "docs/moved.md", A)],
    ["moment.append", { ...write(binding.objectId, "docs/a.md", update), operation: "delete" }],
    [
      "moment.append",
      write(binding.objectId, "docs/a.md", update, { beforeObjectId: "object-private" }),
    ],
    ["ydoc.update", { ...ydoc(binding.objectId, "docs/a.md", update), path: "docs/b.md" }],
    ["workspace.init", {}],
    ["chat.channel.create", { wireId: "general", kind: "channel" }],
    ["version.create", { versionId: "branch", forkSnapshots: [] }],
  ];
  const edit = ["ydoc.update", ydoc(binding.objectId, "docs/a.md", update)] satisfies [
    string,
    Record<string, unknown>,
  ];
  const response = await f.push([...outside.slice(0, 4), edit, ...outside.slice(4)]);
  expect(response.status).toBe(200);
  const body = (await response.json()) as PushAnswer;
  expect(body).toMatchObject({ accepted: 10, inserted: 10, skipped: 0, currentMaxOriginSeq: 9 });
  const refusedSeqs = [0, 1, 2, 3, 5, 6, 7, 8, 9];
  expect(body.refusals).toEqual(
    refusedSeqs.map((originSeq, index) => ({
      originId: HOST_ORIGIN,
      originSeq,
      opKind: outside[index]![0],
      reason: "outside-hosted-documents",
    })),
  );
  for (const [index, originSeq] of refusedSeqs.entries()) {
    const [opKind, payload] = outside[index]!;
    expect(f.hostCoordinate(originSeq)).toMatchObject({
      opKind: "relay.refused",
      payloadJson: stableJsonStringify({
        opKind,
        payloadSha256: sha256Hex(stableJsonStringify(payload)),
        reason: "outside-hosted-documents",
      }),
    });
  }
  expect(f.hostCoordinate(4)).toMatchObject({ opKind: "ydoc.update" });

  f.setGrant(scope.shareId, "status='revoked',revoked_at_ms=20");
  expect(f.objects(await f.read())).toEqual(["workspace"]);
  expect(await f.blobStatus(A.sha256)).toBe(404);
  expect(await f.blobStatus(update.sha256)).toBe(200);
  // Still enrolled: work the relay accepted before revocation can settle.
  expect(await (await f.push([edit], 10)).json()).toMatchObject({
    inserted: 1,
    currentMaxOriginSeq: 10,
  });
  expect(
    f.storage.releaseServiceHostEnrollment({
      workspaceId: ws,
      objectId: binding.objectId,
      nowMs: 30,
    }),
  ).toMatchObject({ enabled: false, retired: true });
  expect((await f.push([edit], 11)).status).toBe(404);
});

it("returns each coordinate's original decision when a batch is retried after its scope changed", async () => {
  const f = await fixture();
  const update = blob("retried update");
  await f.upload(update);
  const batch: Array<[string, Record<string, unknown>]> = [
    ["ydoc.update", ydoc(binding.objectId, "docs/a.md", update)],
    ["ydoc.update", ydoc("object-private", "private/secret.md", update)],
    ["ydoc.update", ydoc("object-b", "docs/b.md", update)],
  ];
  const first = (await (await f.push(batch)).json()) as PushAnswer;
  expect(first).toMatchObject({ inserted: 3, currentMaxOriginSeq: 2 });
  expect(first.refusals!.map((refusal) => refusal.originSeq)).toEqual([1, 2]);
  // Two decisions would now differ: b joined the scope, and a left it.
  f.enroll("docs/b.md");
  f.storage.setServiceHostEnrollmentEnabled({
    workspaceId: ws,
    path: "docs/a.md",
    ownerUserId: "owner-1",
    enabled: false,
    nowMs: 30,
    guard() {},
  });
  f.storage.releaseServiceHostEnrollment({
    workspaceId: ws,
    objectId: binding.objectId,
    nowMs: 31,
  });
  const prepared: string[] = [];
  const prepare = f.storage.prepareLogAppend.bind(f.storage);
  f.storage.prepareLogAppend = async (input, signal) => {
    prepared.push(...input.ops.map((op) => op.opKind));
    return prepare(input, signal);
  };
  const retried = (await (await f.push(batch)).json()) as PushAnswer;
  expect(retried).toEqual({ ...first, inserted: 0, skipped: 3 });
  // A retried refusal is answered from the log, without preparing its payload again.
  expect(prepared).toEqual(["ydoc.update", "relay.refused", "relay.refused"]);
  for (const originSeq of [0, 1]) {
    expect(
      (await f.push([["ydoc.update", ydoc(binding.objectId, "docs/a.md", A)]], originSeq)).status,
    ).toBe(409);
  }
  expect(await (await f.push([batch[2]!], 3)).json()).toMatchObject({
    inserted: 1,
    currentMaxOriginSeq: 3,
  });
});

it("settles a moved or replaced document's work without taking back its old location", async () => {
  const f = await fixture();
  f.enroll("docs/b.md");
  const moved = blob("drained after move"),
    replaced = blob("drained after replace"),
    successor = blob("new b");
  f.storage.putBlob({
    workspaceId: ws,
    sha256: successor.sha256,
    content: successor.content,
    createdAtMs: 1,
  });
  // Stored directly: an upload through the route would compute each document's reach while it is still shared.
  for (const content of [moved, replaced])
    f.storage.putServiceHostBlob({
      workspaceId: ws,
      sha256: content.sha256,
      content: content.content,
      createdAtMs: 1,
    });
  f.append(
    ["moment.append", rename(binding.objectId, "docs/a.md", "private/a.md", A)],
    [
      "moment.append",
      {
        momentId: "delete-b",
        objectId: "object-b",
        versionId: "main",
        operation: "delete",
        path: "docs/b.md",
        payloadBeforePath: "docs/b.md",
        payloadBeforeBlobSha256: B.sha256,
        recordedAtMs: 2,
      },
    ],
    ["moment.append", write("object-successor", "docs/b.md", successor)],
  );
  const hostedScope = f.storage.readServiceHostFeedScope(ws)!;
  expect([...hostedScope.departed]).toEqual([binding.objectId, "object-b"]);
  expect([...hostedScope.shared.keys()]).toEqual([]);
  const placement = () => ({
    files: f.raw
      .prepare(
        "SELECT path, blob_sha256 FROM sync_relay_current_files WHERE workspace_id=? ORDER BY path",
      )
      .all(ws)
      .map((row) => [row.path, row.blob_sha256]),
    paths: f.raw
      .prepare(
        "SELECT object_id, path FROM sync_relay_object_paths WHERE workspace_id=? ORDER BY object_id",
      )
      .all(ws)
      .map((row) => [row.object_id, row.path]),
    atA: f.storage.objectIdAtPathInVersion({
      workspaceId: ws,
      versionId: "main",
      path: "docs/a.md",
    }),
    atB: f.storage.objectIdAtPathInVersion({
      workspaceId: ws,
      versionId: "main",
      path: "docs/b.md",
    }),
  });
  const before = placement();
  expect(before).toMatchObject({ atA: undefined, atB: "object-successor" });
  // Each write names its own document's earlier content, which the host can no
  // longer read, so it uploads that content first, as the engine does.
  expect(await f.blobStatus(A.sha256)).toBe(404);
  const have = await f.request(
    "POST",
    "blobs/have",
    JSON.stringify({ sha256s: [A.sha256, B.sha256, moved.sha256, replaced.sha256] }),
  );
  expect(await have.json()).toEqual({ ok: true, missing: [A.sha256, B.sha256] });
  for (const content of [A, B]) await f.upload(content);
  const response = await f.push([
    [
      "moment.append",
      write(binding.objectId, "docs/a.md", moved, {
        momentId: "drain-a",
        payloadBeforePath: "docs/a.md",
        payloadBeforeBlobSha256: A.sha256,
      }),
    ],
    [
      "moment.append",
      write("object-b", "docs/b.md", replaced, {
        momentId: "drain-b",
        payloadBeforePath: "docs/b.md",
        payloadBeforeBlobSha256: B.sha256,
      }),
    ],
    ["ydoc.update", ydoc(binding.objectId, "docs/a.md", moved)],
  ]);
  const body = (await response.json()) as PushAnswer;
  expect(body).toMatchObject({ inserted: 3, currentMaxOriginSeq: 2 });
  expect(body.refusals).toBeUndefined();
  expect(
    f.raw
      .prepare(
        "SELECT op_kind, json_extract(payload_json,'$.momentId') AS moment, relay_admission FROM sync_relay_log WHERE origin_id=? ORDER BY origin_seq",
      )
      .all(HOST_ORIGIN)
      .map((row) => [row.op_kind, row.moment, row.relay_admission]),
  ).toEqual([
    ["moment.append", "drain-a", "departed"],
    ["moment.append", "drain-b", "departed"],
    ["ydoc.update", null, "departed"],
  ]);
  expect(placement()).toEqual(before);
  expect([...f.storage.readServiceHostFeedScope(ws)!.departed]).toEqual([
    binding.objectId,
    "object-b",
  ]);
  const privateEdit = blob("edited after leaving");
  f.storage.putBlob({
    workspaceId: ws,
    sha256: privateEdit.sha256,
    content: privateEdit.content,
    createdAtMs: 1,
  });
  f.append([
    "moment.append",
    write(binding.objectId, "private/a.md", privateEdit, { momentId: "private-edit" }),
  ]);
  const answer = async (objectId: string, path: string, sha256: string) => {
    const response = await f.push(
      [
        [
          "moment.append",
          write(objectId, path, replaced, {
            momentId: "named",
            payloadBeforePath: path,
            payloadBeforeBlobSha256: sha256,
          }),
        ],
      ],
      3,
    );
    return [response.status, (await response.text()).replaceAll(sha256, "named")];
  };
  const absent = await answer(binding.objectId, "docs/a.md", "d".repeat(64));
  expect(absent[0]).toBe(422);
  expect(await answer(binding.objectId, "docs/a.md", privateEdit.sha256)).toEqual(absent);
  expect(await answer("object-b", "docs/b.md", successor.sha256)).toEqual(absent);
  expect(f.hostCoordinate(3)).toBeNull();
  openSyncRelayStorage(f.path, f.config).close();
  expect(
    f.raw
      .prepare("SELECT count(*) AS count FROM sync_relay_log WHERE relay_admission='departed'")
      .get()!.count,
  ).toBe(3);
  expect(() =>
    f.raw
      .prepare("UPDATE sync_relay_log SET relay_admission='elsewhere' WHERE origin_id=?")
      .run(HOST_ORIGIN),
  ).toThrow(/CHECK/);
});

// Proves: Stop's retirement obligation takes its document out of the host's
// reads and ordinary writes, and an early Resume does not bring it back. The
// scope names the obligation, and a sibling stays readable and writable. The
// retiring document's own write needs its bytes uploaded, and then a proof.
it("keeps a retiring document out of hosted reads and writes while its sibling stays readable", async () => {
  const f = await fixture();
  f.enroll("docs/b.md");
  const activationId = retainServiceActivation(f.raw, namespace, true);
  const stop = preparedStop(f.storage, {
    workspaceId: ws,
    path: "docs/a.md",
    ownerUserId: "owner-1",
    enabled: false,
    retire: true,
    nowMs: 20,
    guard() {},
  });
  expect(stop?.acceptedCursor).toBe(0);
  f.storage.ensureOwnedLiveDocument({
    intent: "owner-resume",
    workspaceId: ws,
    path: "docs/a.md",
    ownerUserId: "owner-1",
    nowMs: 20,
    guard() {},
  });
  expect(f.storage.readServiceHostEnrollment(ws, "docs/a.md")).toMatchObject({
    enabled: true,
    retired: false,
  });
  const current = f.storage.readServiceHostFeedScope(ws)!;
  expect([[...current.hosted.keys()], [...current.shared.keys()]]).toEqual([
    ["object-b"],
    ["object-b"],
  ]);
  expect([...current.settling]).toEqual([
    [
      binding.objectId,
      {
        relayDatabaseNamespace: namespace,
        activationId,
        workspaceId: ws,
        mainVersionId: "main",
        objectId: binding.objectId,
        lineageClaimId: binding.lineageClaimId,
        path: "docs/a.md",
        restoreFenceGeneration: 7,
        acceptedThrough: 0,
        requestedAtMs: 20,
      },
    ],
  ]);
  expect(f.objects(await f.read())).toEqual(["workspace", "object-b"]);
  const writes = (): Array<[string, Record<string, unknown>]> => [
    ["moment.append", write(binding.objectId, "docs/a.md", A, { momentId: "retiring" })],
    ["moment.append", write("object-b", "docs/b.md", B, { momentId: "sibling" })],
  ];
  expect(await (await f.push(writes())).json()).toMatchObject({ code: "blob_missing" });
  expect(await f.blobStatus(A.sha256)).toBe(404);
  await f.upload(A);
  expect(await (await f.push(writes())).json()).toMatchObject({
    inserted: 2,
    refusals: [{ originSeq: 0, reason: "unproved-retirement-output" }],
  });
  f.storage.setServiceHostEnrollmentEnabled({
    workspaceId: ws,
    path: "docs/b.md",
    ownerUserId: "owner-1",
    enabled: false,
    retire: true,
    nowMs: 30,
    guard() {},
  });
  f.storage.setServiceHostEnrollmentEnabled({
    workspaceId: ws,
    path: "docs/a.md",
    ownerUserId: "owner-1",
    enabled: false,
    retire: true,
    nowMs: 30,
    guard() {},
  });
  const stopped = f.storage.readServiceHostFeedScope(ws)!;
  expect([stopped.hosted.size, stopped.shared.size, [...stopped.settling.keys()]]).toEqual([
    0,
    0,
    [binding.objectId],
  ]);
});

// Proves: the last save a retiring note publishes reaches the stored note while the note stays at its
// path, after a Stop, a Pause or the end of its Edit access, so a share link shows that save.
it.each(["access ended", "stopped", "paused"] as const)(
  "publishes a retiring note's last save to the stored note while the note stays: %s",
  async (ending) => {
    const f = await fixture();
    retainServiceActivation(f.raw, namespace, true);
    const last = blob("last save");
    // The activation's retained source moment is a row a retirement proves without a settlement.
    f.raw
      .prepare(
        "UPDATE sync_relay_service_activations SET source_json=json_set(source_json,'$.sourceDigest',?,'$.sourceByteLength',?)",
      )
      .run(last.sha256, last.content.byteLength);
    // The save names the file it replaces, as the host's settlement does.
    for (const content of [A, last]) await f.upload(content);
    if (ending !== "access ended") {
      preparedStop(f.storage, {
        workspaceId: ws,
        path: "docs/a.md",
        ownerUserId: "owner-1",
        enabled: false,
        retire: ending === "stopped",
        nowMs: 20,
        guard() {},
      });
    } else {
      f.setGrant(scope.shareId, "status='revoked',revoked_at_ms=20");
      const storage = f.storage as unknown as StorageContext;
      storage.tx(() =>
        retireUncoveredServiceActivations(
          storage,
          [f.storage.readServiceHostEnrollment(ws, "docs/a.md")!],
          20,
        ),
      );
    }
    expect([...f.storage.readServiceHostFeedScope(ws)!.settling.keys()]).toEqual([
      binding.objectId,
    ]);
    const body = (await (
      await f.push([
        [
          "moment.append",
          write(binding.objectId, "docs/a.md", last, {
            momentId: "moment-1",
            metadata: {},
            beforePresent: true,
            payloadBeforePath: "docs/a.md",
            payloadBeforeBlobSha256: A.sha256,
          }),
        ],
      ])
    ).json()) as PushAnswer;
    expect(body).toMatchObject({ inserted: 1 });
    expect(body.refusals).toBeUndefined();
    // A note that stays keeps the save as ordinary history, which every history reader counts.
    expect(
      f.raw
        .prepare("SELECT relay_admission FROM sync_relay_log WHERE origin_id=?")
        .get(HOST_ORIGIN)!.relay_admission,
    ).toBeNull();
    expect(
      f.raw
        .prepare("SELECT blob_sha256 FROM sync_relay_current_files WHERE workspace_id=? AND path=?")
        .get(ws, "docs/a.md")!.blob_sha256,
    ).toBe(last.sha256);
    expect(
      f.raw
        .prepare(
          "SELECT count(*) AS count FROM sync_relay_object_moments m JOIN sync_relay_log l ON l.relay_seq=m.relay_seq WHERE m.workspace_id=? AND l.origin_id=?",
        )
        .get(ws, HOST_ORIGIN)!.count,
    ).toBe(1);
  },
);

const last = blob("last save"),
  owner = blob("owner save"),
  second = blob("second computer save");
it.each([
  {
    name: "the owner after a Stop",
    retire: true,
    userId: "owner-1",
    saves: [[A, owner]],
    stored: owner,
  },
  {
    name: "the owner after a Pause",
    retire: false,
    userId: "owner-1",
    saves: [[A, owner]],
    stored: last,
  },
  {
    name: "a push without the owner's account",
    retire: true,
    userId: undefined,
    saves: [[A, owner]],
    stored: last,
  },
  {
    name: "the owner's save from another file",
    retire: true,
    userId: "owner-1",
    saves: [[C, owner]],
    stored: owner,
  },
  {
    name: "a second save from the same old file",
    retire: true,
    userId: "owner-1",
    saves: [
      [A, owner],
      [A, second],
    ],
    stored: second,
  },
] as const)("lets the owner's save after a Stop replace the stored file: $name", async (input) => {
  const f = await fixture();
  retainServiceActivation(f.raw, namespace, true);
  f.raw
    .prepare(
      "UPDATE sync_relay_service_activations SET source_json=json_set(source_json,'$.sourceDigest',?,'$.sourceByteLength',?)",
    )
    .run(last.sha256, last.content.byteLength);
  for (const content of [A, last]) await f.upload(content);
  for (const content of [owner, second])
    f.storage.putBlob({ workspaceId: ws, ...content, createdAtMs: 1 });
  preparedStop(f.storage, {
    workspaceId: ws,
    path: "docs/a.md",
    ownerUserId: "owner-1",
    enabled: false,
    retire: input.retire,
    nowMs: 20,
    guard() {},
  });
  const from = (before: Blob) => ({
    beforePresent: true,
    payloadBeforePath: "docs/a.md",
    payloadBeforeBlobSha256: before.sha256,
  });
  await f.push([
    [
      "moment.append",
      write(binding.objectId, "docs/a.md", last, {
        momentId: "moment-1",
        metadata: {},
        ...from(A),
      }),
    ],
  ]);
  f.storage.appendLogBatch({
    workspaceId: ws,
    originId: "owner-laptop",
    ops: input.saves.map(([before, after], originSeq) =>
      parseLogOp({
        originSeq,
        opKind: "moment.append",
        recordedAtMs: 4,
        payload: write(binding.objectId, "docs/a.md", after, {
          momentId: `moment-owner-${originSeq}`,
          ...from(before),
        }),
      }),
    ),
    ...(input.userId === undefined
      ? {}
      : { workReferences: { userId: input.userId, references: [] } }),
  });
  expect(
    f.raw
      .prepare("SELECT blob_sha256 FROM sync_relay_current_files WHERE workspace_id=? AND path=?")
      .get(ws, "docs/a.md")!.blob_sha256,
  ).toBe(input.stored.sha256);
});

const resumed = blob("save after resume"),
  unsent = blob("owner save not yet sent"),
  later = blob("owner save after resume");
it.each([
  {
    name: "the host that resumed from the owner's computer",
    after: null,
    host: true,
    stored: resumed,
  },
  {
    name: "a host whose owner saved after the Resume",
    after: [owner, later],
    host: true,
    stored: later,
  },
  {
    name: "a host after a stale save that left the copy",
    after: [A, later],
    host: true,
    stored: resumed,
  },
  { name: "a push that is not the host's", after: null, host: false, stored: owner },
] as const)(
  "lets a save from its host's last one replace the owner's save: $name",
  async (input) => {
    const f = await fixture();
    retainServiceActivation(f.raw, namespace, true);
    for (const content of [last, owner, resumed, unsent, later])
      f.storage.putBlob({ workspaceId: ws, ...content, createdAtMs: 1 });
    const save = (originId: string, originSeq: number, before: Blob, after: Blob) =>
      f.storage.appendLogBatch({
        workspaceId: ws,
        originId,
        ops: [
          parseLogOp({
            originSeq,
            opKind: "moment.append",
            recordedAtMs: 4,
            payload: write(binding.objectId, "docs/a.md", after, {
              momentId: `moment-${originId}-${originSeq}`,
              beforePresent: true,
              payloadBeforePath: "docs/a.md",
              payloadBeforeBlobSha256: before.sha256,
            }),
          }),
        ],
      });
    save(HOST_ORIGIN, 0, A, last);
    save("owner-laptop", 0, last, owner);
    const ownerSeq = Number(
      f.raw
        .prepare("SELECT MAX(relay_seq) AS seq FROM sync_relay_log WHERE workspace_id=?")
        .get(ws)!.seq,
    );
    f.raw
      .prepare(
        "UPDATE sync_relay_service_activations SET source_json=json_set(source_json,'$.sourceDigest',?,'$.committedCursor',?)",
      )
      .run(unsent.sha256, ownerSeq);
    if (input.after) save("owner-laptop", 1, ...input.after);
    if (input.host) {
      save(HOST_ORIGIN, 1, unsent, unsent);
      save(HOST_ORIGIN, 2, unsent, resumed);
    } else save("other-laptop", 0, unsent, resumed);
    expect(
      f.raw
        .prepare("SELECT blob_sha256 FROM sync_relay_current_files WHERE workspace_id=? AND path=?")
        .get(ws, "docs/a.md")!.blob_sha256,
    ).toBe(input.stored.sha256);
  },
);

const ownerAuthor = [{ kind: "human", humanId: "owner-1", humanName: "Owner" }] as const;
const agentAuthor = { kind: "agent", agentId: "agent-1", agentName: "Agent" } as const;
const ownerEdit = {
  retire: true,
  ydocStart: false,
  account: true,
  clients: [42],
  base: false,
  agent: false,
  full: false,
};
it.each([
  { name: "the owner after a Stop", ...ownerEdit, takes: true },
  { name: "the owner after a Pause", ...ownerEdit, retire: false, takes: false },
  { name: "a push without the owner's name", ...ownerEdit, account: false, takes: false },
  { name: "two new editor ids", ...ownerEdit, clients: [42, 43], takes: false },
  { name: "the owner's whole note rather than an edit", ...ownerEdit, base: true, takes: false },
  { name: "an agent working for the owner", ...ownerEdit, agent: true, takes: false },
  { name: "a push that fills the workspace", ...ownerEdit, full: true, takes: false },
  {
    name: "a note whose history starts at a Y.Doc row",
    ...ownerEdit,
    ydocStart: true,
    takes: true,
  },
] as const)(
  "lets the owner's room edit build on the owner's own edit from a Stop: $name",
  async (input) => {
    const f = await fixture();
    retainServiceActivation(f.raw, namespace, true);
    preparedStop(f.storage, {
      workspaceId: ws,
      path: "docs/a.md",
      ownerUserId: "owner-1",
      enabled: false,
      retire: input.retire,
      nowMs: 20,
      guard() {},
    });
    if (input.ydocStart)
      f.raw.prepare("UPDATE sync_relay_live_documents SET baseline_moment_relay_seq=999999").run();
    const doc = new Yjs.Doc();
    const authors = [...ownerAuthor, ...(input.agent ? [agentAuthor] : [])];
    const edit = (originSeq: number, change: () => void) => {
      const sent = Yjs.encodeStateVector(doc);
      change();
      const update = { content: Yjs.encodeStateAsUpdate(doc, sent), sha256: "" };
      update.sha256 = sha256Hex(update.content);
      f.storage.putBlob({ workspaceId: ws, ...update, createdAtMs: 1 });
      const op = parseLogOp({
        originSeq,
        opKind: "ydoc.update",
        recordedAtMs: 4,
        payload: {
          ...ydoc(binding.objectId, "docs/a.md", update),
          isBaseState: input.base,
          attribution: { actorKind: "human" },
          actorOriginId: "owner-1",
        },
      });
      if (input.account) op.admittedAuthorSnapshot = authors;
      return op;
    };
    const ops = [
      edit(0, () => {
        for (const clientId of input.clients) {
          doc.clientID = clientId;
          doc.getMap("frontmatter").set(`title-${clientId}`, "Owner");
        }
      }),
    ];
    if (input.full) {
      ops.push(edit(1, () => doc.getMap("frontmatter").set("title-42", "Owner later")));
      const storage = f.storage as unknown as StorageContext;
      storage.options.workspaceQuotaBytes =
        workspaceUsageBytes(storage, ws) +
        ops.reduce(
          (bytes, op) =>
            bytes + Buffer.byteLength(op.payloadJson) + Buffer.byteLength(JSON.stringify(authors)),
          0,
        );
    }
    f.storage.appendLogBatch({
      workspaceId: ws,
      originId: "owner-laptop",
      ops,
      workReferences: { userId: "owner-1", references: [] },
    });
    doc.clientID = 42;
    const before = Yjs.encodeStateVector(doc);
    doc.getMap("frontmatter").set("title-42", "Owner again");
    expect(
      appendLiveRoomEdit(f.storage as unknown as StorageContext, {
        document: {
          workspaceId: ws,
          mainVersionId: "main",
          objectId: binding.objectId,
          lineageClaimId: binding.lineageClaimId,
        },
        sender: authors,
        authority: {
          principalKind: "owner",
          principalId: "owner-1",
          grantId: null,
          grantGeneration: null,
        },
        clients: [{ clientId: 42, inNote: true }],
        updateBytes: Yjs.encodeStateAsUpdate(doc, before),
        receivedAtMs: 30,
      }).kind,
    ).toBe(input.takes ? "written" : "refused");
  },
);

it("keeps a hosted note's stored file against the owner's later save from another file", async () => {
  const f = await fixture();
  f.storage.putBlob({ workspaceId: ws, ...owner, createdAtMs: 1 });
  f.storage.appendLogBatch({
    workspaceId: ws,
    originId: "owner-laptop",
    ops: [
      parseLogOp({
        originSeq: 0,
        opKind: "moment.append",
        recordedAtMs: 4,
        payload: write(binding.objectId, "docs/a.md", owner, {
          momentId: "moment-owner-hosted",
          recordedAtMs: 4,
          beforePresent: true,
          payloadBeforePath: "docs/a.md",
          payloadBeforeBlobSha256: C.sha256,
        }),
      }),
    ],
    workReferences: { userId: "owner-1", references: [] },
  });
  expect(
    f.raw
      .prepare("SELECT blob_sha256 FROM sync_relay_current_files WHERE workspace_id=? AND path=?")
      .get(ws, "docs/a.md")!.blob_sha256,
  ).toBe(A.sha256);
});

it("fails a write naming a blob the host never fetched or uploaded as missing, and keeps it unreadable", async () => {
  const f = await fixture();
  const replacement = blob("replacement");
  f.storage.putBlob({
    workspaceId: ws,
    sha256: replacement.sha256,
    content: replacement.content,
    createdAtMs: 1,
  });
  f.append([
    "moment.append",
    write(binding.objectId, "docs/a.md", replacement, {
      momentId: "replace",
      beforeObjectId: "object-private",
      beforePath: "private/secret.md",
      beforeBlobSha256: P.sha256,
    }),
  ]);
  expect(JSON.stringify(await f.read())).toContain(P.sha256);
  expect(await f.blobStatus(P.sha256)).toBe(404);

  const own = blob("host edit");
  await f.upload(own);
  const named = (sha256: string) =>
    [
      [
        "moment.append",
        write(binding.objectId, "docs/a.md", own, {
          payloadBeforePath: "docs/a.md",
          payloadBeforeBlobSha256: sha256,
        }),
      ],
      ["moment.append", write(binding.objectId, "docs/a.md", { sha256, content: own.content })],
      [
        "moment.append",
        write(binding.objectId, "docs/a.md", own, {
          beforePath: "docs/a.md",
          beforeBlobSha256: sha256,
        }),
      ],
      [
        "live.audit.application",
        { objectId: binding.objectId, mainVersionId: "main", updateBlobSha256: sha256 },
      ],
      [
        "live.audit.application",
        {
          objectId: binding.objectId,
          mainVersionId: "main",
          updateBlobSha256: own.sha256,
          manifest: { chunks: [{ sha256: own.sha256 }, { sha256 }] },
        },
      ],
      ["ydoc.update", ydoc(binding.objectId, "docs/a.md", { sha256 })],
      // Settlement preparation would probe this digest before final admission.
      [
        "moment.append",
        write(binding.objectId, "docs/a.md", own, {
          payloadBeforePath: "docs/a.md",
          settlementReference: { formatVersion: 1, record: { acceptedStateBlobSha256: sha256 } },
        }),
      ],
    ] satisfies Array<[string, Record<string, unknown>]>;
  // Preparation would probe a settlement's digest, so it must never see one out of reach.
  const prepared: string[] = [];
  const prepare = f.storage.prepareLogAppend.bind(f.storage);
  f.storage.prepareLogAppend = async (input, signal) => {
    prepared.push(...input.ops.map((op) => op.payloadJson));
    return prepare(input, signal);
  };
  const answer = async (op: [string, Record<string, unknown>], sha256: string) => {
    const response = await f.push([op]);
    return [response.status, (await response.text()).replaceAll(sha256, "named")];
  };
  const absentSha256 = "e".repeat(64);
  const hostedScope = f.storage.readServiceHostFeedScope(ws)!;
  for (const [index, op] of named(P.sha256).entries()) {
    // Only the blob stops it: the document, path and operation are the host's to write.
    expect(hostedWriteAllowed(hostedScope, op[0], op[1]), op[0]).toBe(true);
    const missing = await answer(op, P.sha256);
    expect(missing[0], op[0]).toBe(422);
    expect(JSON.parse(String(missing[1])), op[0]).toMatchObject({ code: "blob_missing" });
    expect(await answer(named(absentSha256)[index]!, absentSha256), op[0]).toEqual(missing);
  }
  expect(
    (await answer(["ydoc.update", ydoc(binding.objectId, "docs/a.md", YP)], YP.sha256))[0],
  ).toBe(422);
  expect(prepared).toEqual([]);
  expect(f.hostCoordinate(0)).toBeNull();
  for (const sha256 of [P.sha256, YP.sha256]) expect(await f.blobStatus(sha256)).toBe(404);

  expect(
    await (
      await f.push([
        [
          "moment.append",
          write(binding.objectId, "docs/a.md", own, {
            momentId: "host-edit",
            payloadBeforePath: "docs/a.md",
            payloadBeforeBlobSha256: replacement.sha256,
          }),
        ],
        ["ydoc.update", ydoc(binding.objectId, "docs/a.md", Y)],
      ])
    ).json(),
  ).toMatchObject({ inserted: 2 });
});

it("serves a refused row and its status without granting its blobs", async () => {
  const f = await fixture();
  const op = parseLogOp({
    originSeq: 0,
    opKind: "moment.append",
    recordedAtMs: 1,
    payload: write(binding.objectId, "docs/a.md", P, { momentId: "refused" }),
  });
  op.settlementAdmission = {
    status: "refused",
    settlementId: "settlement",
    reason: "authorship-mismatch",
  };
  f.storage.appendLogBatch({ workspaceId: ws, originId: "settling-device", ops: [op] });
  const served = (await f.read()).ops.find((row) => row.originId === "settling-device");
  expect(served).toMatchObject({
    payload: { momentId: "refused", payloadAfterBlobSha256: P.sha256 },
    settlementAdmission: { status: "refused" },
  });
  expect(await f.blobStatus(P.sha256)).toBe(404);
  const have = await f.request("POST", "blobs/have", JSON.stringify({ sha256s: [P.sha256] }));
  expect(await have.json()).toEqual({ ok: true, missing: [P.sha256] });
});

it("drops upload proof with its collected blob, and fails the write as retryable until the host uploads it again", async () => {
  const f = await fixture();
  const collected = blob("collected upload");
  await f.upload(collected);
  expect(f.uploads()).toBe(1);
  const swept = await f.storage.collectUnreferencedBlobs(ws, { nowMs: Number.MAX_SAFE_INTEGER });
  expect(swept.removedSha256s).toEqual([collected.sha256]);
  expect(f.uploads()).toBe(0);
  await expectMissingUntilUploaded(f, collected);
});

async function expectMissingUntilUploaded(f: Awaited<ReturnType<typeof fixture>>, content: Blob) {
  const edit = ["ydoc.update", ydoc(binding.objectId, "docs/a.md", content)] satisfies [
    string,
    Record<string, unknown>,
  ];
  const failed = await f.push([edit]);
  expect(failed.status).toBe(422);
  expect(await failed.json()).toMatchObject({ code: "blob_missing" });
  expect(f.hostCoordinate(0)).toBeNull();
  const have = await f.request("POST", "blobs/have", JSON.stringify({ sha256s: [content.sha256] }));
  expect(await have.json()).toEqual({ ok: true, missing: [content.sha256] });
  await f.upload(content);
  expect(f.uploads()).toBe(1);
  const landed = (await (await f.push([edit])).json()) as PushAnswer;
  expect(landed).toMatchObject({ inserted: 1, currentMaxOriginSeq: 0 });
  expect(landed.refusals).toBeUndefined();
}

it("after an epoch rotation hosts only documents enrolled again from above the floor, and serves them from there", async () => {
  const f = await fixture();
  f.storage.setServiceHostEnrollmentEnabled({
    workspaceId: ws,
    path: "docs/a.md",
    ownerUserId: "owner-1",
    enabled: false,
    retire: true,
    nowMs: 38,
    guard() {},
  });
  f.storage.releaseServiceHostEnrollment({
    workspaceId: ws,
    objectId: binding.objectId,
    nowMs: 39,
  });
  expect(
    f.storage.rotateWorkspaceIdentity({
      workspaceId: ws,
      ownerUserId: "owner-1",
      replicationEpoch: "epoch-2",
      streamIdentity: "stream-2",
      rotatedAtMs: 40,
    }),
  ).toBe("rotated");
  const floor = Number(
    f.raw.prepare("SELECT epoch_log_floor FROM sync_relay_workspaces WHERE workspace_id=?").get(ws)!
      .epoch_log_floor,
  );
  expect(floor).toBeGreaterThan(0);
  const N = blob("new document"),
    base = blob("new document base"),
    edited = blob("hosted a, edited");
  for (const { sha256, content } of [N, base, edited])
    f.storage.putBlob({ workspaceId: ws, sha256, content, createdAtMs: 1 });
  const written: Array<[string, Record<string, unknown>]> = [
    ["moment.append", write(binding.objectId, "docs/a.md", edited, { momentId: "edit-a" })],
    ["moment.append", write("object-new", "docs/new.md", N)],
    [
      "ydoc.update",
      {
        ...ydoc("object-new", "docs/new.md", base),
        isBaseState: true,
        lineageClaimId: base.sha256,
      },
    ],
  ];
  f.storage.appendLogBatch({
    workspaceId: ws,
    originId: "epoch-2-device",
    ops: written.map(([opKind, payload], originSeq) =>
      parseLogOp({ originSeq, opKind, recordedAtMs: 50, payload }),
    ),
  });
  expect(f.storage.readServiceHostFeedScope(ws)).toBeNull();
  expect(() => f.enroll("docs/a.md")).toThrow("obsolete");
  expect(() => f.enroll("docs/b.md")).toThrow("current main document");

  const enrolled = f.enroll("docs/new.md");
  expect(enrolled).toMatchObject({
    objectId: "object-new",
    replicationEpoch: "epoch-2",
    streamIdentity: "stream-2",
  });
  const bearer = deriveServiceHostBearer(enrolled, { key, namespace });
  const page = async (query: string) => {
    const response = await f.handle(
      new Request(
        `https://relay.test/sync/${ws}/hosted/log?replicationEpoch=epoch-2&streamIdentity=stream-2${query}`,
        { headers: { authorization: `Bearer ${bearer}` } },
      ),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as Page;
  };
  const { scope: current } = await page("");
  expect(f.storage.readServiceHostEnrollment(ws, "docs/a.md")).toMatchObject({
    enabled: false,
    retired: true,
    replicationEpoch: "epoch",
  });
  expect(current.documents).toEqual([{ objectId: "object-new", path: "docs/new.md" }]);
  for (const query of [
    `&scope=${current.token}`,
    `&scope=${current.token}&since=0&object=object-new`,
  ]) {
    const feed = await page(query);
    expect(
      feed.ops.map((op) => [op.originId, op.opKind, op.payload.objectId]),
      query,
    ).toEqual([
      ["epoch-2-device", "moment.append", "object-new"],
      ["epoch-2-device", "ydoc.update", "object-new"],
    ]);
    expect(
      feed.ops.every((op) => op.relaySeq > floor),
      query,
    ).toBe(true);
  }
});

it("cuts a paused document's reads at once and keeps its writes until the session host releases it, and drops a stopped one at once", async () => {
  const f = await fixture();
  f.enroll("docs/b.md");
  const set = (path: string, enabled: boolean, retire = false) =>
    enabled
      ? f.storage.ensureOwnedLiveDocument({
          intent: "owner-resume",
          workspaceId: ws,
          path,
          ownerUserId: "owner-1",
          nowMs: 30,
          guard() {},
        })
      : f.storage.setServiceHostEnrollmentEnabled({
          workspaceId: ws,
          path,
          ownerUserId: "owner-1",
          enabled,
          retire,
          nowMs: 30,
          guard() {},
        });
  const release = (objectId: string) =>
    f.storage.releaseServiceHostEnrollment({ workspaceId: ws, objectId, nowMs: 31 });
  const documents = async () => (await f.read()).scope.documents.map((row) => row.objectId);
  for (const sha256 of [A.sha256, Y.sha256, B.sha256]) expect(await f.blobStatus(sha256)).toBe(200);
  set("docs/a.md", false);
  set("docs/b.md", false, true);
  const paused = await f.read();
  expect(paused.scope.documents).toEqual([]);
  expect(f.objects(paused)).toEqual(["workspace"]);
  for (const sha256 of [A.sha256, Y.sha256, B.sha256]) expect(await f.blobStatus(sha256)).toBe(404);
  expect(
    (await f.request("GET", `log?${identity}&scope=${paused.scope.token}&since=0&object=object-b`))
      .status,
  ).toBe(400);
  expect([...f.storage.readServiceHostFeedScope(ws)!.hosted.keys()]).toEqual([binding.objectId]);
  const settling = blob("settling edit");
  await f.upload(settling);
  expect(
    await (await f.push([["ydoc.update", ydoc(binding.objectId, "docs/a.md", settling)]])).json(),
  ).toMatchObject({ inserted: 1, currentMaxOriginSeq: 0 });
  expect(f.hostCoordinate(0)).toMatchObject({ opKind: "ydoc.update" });
  expect(
    await (await f.push([["ydoc.update", ydoc("object-b", "docs/b.md", settling)]], 1)).json(),
  ).toMatchObject({ refusals: [{ originSeq: 1, reason: "outside-hosted-documents" }] });
  expect(release("object-b")).toMatchObject({ hostDrainedAtMs: 31 });
  set("docs/a.md", true);
  expect(await documents()).toEqual([binding.objectId]);
  for (const sha256 of [A.sha256, Y.sha256]) expect(await f.blobStatus(sha256)).toBe(200);
  expect(release(binding.objectId)).toBeNull();
  expect(await documents()).toEqual([binding.objectId]);
  expect(await f.blobStatus(B.sha256)).toBe(404);
  f.setGrant(scope.shareId, "status='revoked',revoked_at_ms=40");
  expect(await documents()).toEqual([binding.objectId]);
  expect(release(binding.objectId)).toBeNull();
  f.raw
    .prepare(
      "UPDATE sync_relay_service_host_enrollments SET owner_demand=0,demand_at_ms=NULL WHERE workspace_id=? AND object_id=?",
    )
    .run(ws, binding.objectId);
  expect(await documents()).toEqual([]);
  expect([...f.storage.readServiceHostFeedScope(ws)!.hosted.keys()]).toEqual([binding.objectId]);
  expect(release(binding.objectId)).toMatchObject({ enabled: false, retired: true });
  expect(f.storage.readServiceHostFeedScope(ws)).toBeNull();
  expect((await f.request("GET", `log?${identity}`)).status).toBe(404);
});

it("keeps the workspace identity while any note is live, and changes it once every note has stopped", async () => {
  const f = await fixture();
  const rotate = () =>
    f.storage.rotateWorkspaceIdentity({
      workspaceId: ws,
      ownerUserId: "owner-1",
      replicationEpoch: "epoch-2",
      streamIdentity: "stream-2",
      rotatedAtMs: 40,
    });
  expect(rotate(), "the server hosts a note").toBe("live-notes");
  f.storage.setServiceHostEnrollmentEnabled({
    workspaceId: ws,
    path: "docs/a.md",
    ownerUserId: "owner-1",
    enabled: false,
    retire: true,
    nowMs: 20,
    guard() {},
  });
  expect(rotate(), "the server has not let go of the note").toBe("live-notes");
  f.storage.releaseServiceHostEnrollment({
    workspaceId: ws,
    objectId: binding.objectId,
    nowMs: 21,
  });

  const document = [ws, "main", binding.objectId, binding.lineageClaimId];
  f.raw
    .prepare(`INSERT INTO sync_relay_live_room_edits(workspace_id,main_version_id,object_id,lineage_claim_id,
      sender_snapshot_json,update_bytes,received_at_ms,storage_bytes) VALUES (?,?,?,?,'{}',x'01',22,1)`)
    .run(...document);
  expect(rotate(), "an edit is not saved yet").toBe("live-notes");
  f.raw.prepare("DELETE FROM sync_relay_live_room_edits").run();

  f.raw
    .prepare(`INSERT INTO sync_relay_live_room_pauses(pause_id,workspace_id,main_version_id,object_id,lineage_claim_id,
      paused_at_ms,saved_cursor,cause,refusal,named_json,copy_bytes,copy_sha256,storage_bytes)
      VALUES ('pause',?,?,?,?,23,0,'failing',NULL,'[]',x'01','copy',1)`)
    .run(...document);
  expect(rotate(), "the owner has not written the paused note's copy").toBe("live-notes");
  expect(
    recordLiveRoomCopyWritten(f.storage as unknown as StorageContext, ws, "pause", "copy"),
  ).toBe("recorded");

  const close = liveEditors(f.storage).acquire({ workspaceId: ws, objectId: "object-b" });
  expect(rotate(), "someone has a note open").toBe("live-notes");
  close();
  expect(rotate()).toBe("rotated");
});

it("changes the identity past a note left live under an identity an older build replaced", async () => {
  const f = await fixture();
  f.raw
    .prepare(
      "UPDATE sync_relay_workspaces SET replication_epoch='epoch-1',stream_identity='stream-1' WHERE workspace_id=?",
    )
    .run(ws);
  expect(
    f.storage.rotateWorkspaceIdentity({
      workspaceId: ws,
      ownerUserId: "owner-1",
      replicationEpoch: "epoch-2",
      streamIdentity: "stream-2",
      rotatedAtMs: 40,
    }),
  ).toBe("rotated");
});

it("keeps the hosted credential alive for an undrained Stop and then drops it, never granting ordinary routes", async () => {
  const f = await fixture();
  const ordinary = () =>
    authorizeServiceHostReplication(f.storage, {
      key,
      namespace,
      workspaceId: ws,
      bearer: f.bearer,
      method: "GET",
      pathname: `/sync/${ws}/log`,
    });
  const hosted = () =>
    authorizeServiceHostReplication(f.storage, {
      key,
      namespace,
      workspaceId: ws,
      bearer: f.bearer,
      method: "GET",
      pathname: `/sync/${ws}/hosted/log`,
    });
  expect(ordinary()).toBeNull();
  expect(hosted()).toBe("owner-1");
  expect(
    f.storage.setServiceHostEnrollmentEnabled({
      workspaceId: ws,
      path: "docs/a.md",
      ownerUserId: "owner-1",
      enabled: false,
      retire: true,
      nowMs: 20,
      guard() {},
    }),
  ).toMatchObject({ retired: true, enabled: false, hostDrainedAtMs: null });
  expect(ordinary()).toBeNull();
  expect(hosted()).toBe("owner-1");
  const undrained = f.storage.readServiceHostFeedScope(ws);
  expect(undrained).toMatchObject({ replicationEpoch: "epoch", streamIdentity: "stream" });
  expect(undrained?.shared).toEqual(new Map());
  const empty = await f.read();
  expect(empty.scope.documents).toEqual([]);
  expect(f.objects(empty)).toEqual(["workspace"]);
  expect(await f.blobStatus(A.sha256)).toBe(404);
  const last = blob("last accepted edit");
  expect(
    await (
      await f.request("POST", "blobs/have", JSON.stringify({ sha256s: [A.sha256, last.sha256] }))
    ).json(),
  ).toEqual({ ok: true, missing: [] });
  expect(
    (await f.request("PUT", `blobs/${last.sha256}`, last.content, "application/octet-stream"))
      .status,
  ).toBe(404);
  expect(f.uploads()).toBe(0);
  expect(
    await (await f.push([["ydoc.update", ydoc(binding.objectId, "docs/a.md", last)]])).json(),
  ).toMatchObject({ refusals: [{ originSeq: 0, reason: "outside-hosted-documents" }] });
  expect(f.storage.getBlob(ws, last.sha256)).toBeNull();
  expect(await f.blobStatus(last.sha256)).toBe(404);

  expect(
    f.storage.releaseServiceHostEnrollment({
      workspaceId: ws,
      objectId: binding.objectId,
      nowMs: 21,
    }),
  ).toMatchObject({ retired: true, enabled: false, hostDrainedAtMs: 21 });
  expect(hosted()).toBeNull();
  expect(f.storage.readServiceHostFeedScope(ws)).toBeNull();

  f.storage.ensureOwnedLiveDocument({
    intent: "owner-resume",
    workspaceId: ws,
    path: "docs/a.md",
    ownerUserId: "owner-1",
    nowMs: 22,
    guard() {},
  });
  f.storage.setServiceHostEnrollmentEnabled({
    workspaceId: ws,
    path: "docs/a.md",
    ownerUserId: "owner-1",
    enabled: false,
    retire: true,
    nowMs: 23,
    guard() {},
  });
  const rotate = () =>
    f.storage.rotateWorkspaceIdentity({
      workspaceId: ws,
      ownerUserId: "owner-1",
      replicationEpoch: "epoch-2",
      streamIdentity: "stream-2",
      rotatedAtMs: 24,
    });
  expect(rotate(), "the host has not drained the Stop").toBe("live-notes");
  expect(hosted()).toBe("owner-1");
  f.storage.releaseServiceHostEnrollment({
    workspaceId: ws,
    objectId: binding.objectId,
    nowMs: 24,
  });
  expect(rotate()).toBe("rotated");
  expect(hosted()).toBeNull();
});

it("admits the engine's own settlement batch for its hosted document, both ways", () => {
  const settlement = nativeAuthoredSettlement.find((op) => op.opKind === "live.audit.settlement")!;
  const document = (
    settlement.payload as {
      record: { binding: { workspaceId: string; objectId: string; currentPath: string } };
    }
  ).record.binding;
  const held = new Map([[document.objectId, document.currentPath]]);
  const hosted = {
    workspaceId: document.workspaceId,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
    hosted: held,
    departed: new Set<string>(),
    shared: held,
    editShared: new Set(held.keys()),
    settling: new Map(),
    token: "token",
  };
  for (const op of nativeAuthoredSettlement) {
    expect(hostedWriteAllowed(hosted, op.opKind, op.payload), op.opKind).toBe(true);
    const row = {
      opKind: op.opKind,
      payloadJson: JSON.stringify(op.payload),
      recordedAtMs: op.recordedAtMs,
    };
    expect(hostedRowDecision(hosted, row), op.opKind).toEqual({
      allowed: true,
      objectId: document.objectId,
      blobSha256s: referencedBlobShas(op.opKind, row.payloadJson, {
        workspaceId: document.workspaceId,
        recordedAtMs: op.recordedAtMs,
      }),
    });
  }
  const other = { ...hosted, workspaceId: "other-workspace" };
  expect(hostedWriteAllowed(other, settlement.opKind, settlement.payload)).toBe(false);
  const unhosted = {
    ...hosted,
    hosted: new Map<string, string>(),
    shared: new Map<string, string>(),
  };
  for (const op of nativeAuthoredSettlement)
    expect(hostedWriteAllowed(unhosted, op.opKind, op.payload), op.opKind).toBe(false);
});

it("answers a push with no rows before a long history is read, and holds a blob check until it is", async () => {
  const f = await fixture();
  const read = f.storage.listServiceHostDocumentRows.bind(f.storage);
  let ended = false,
    pages = 0;
  // A history that does not end until the test says so: every page comes back full.
  vi.spyOn(f.storage, "listServiceHostDocumentRows").mockImplementation((input) => {
    if (ended) return read(input);
    pages += 1;
    const [row] = read({ ...input, afterRelaySeq: 0, limit: 1 });
    return Array.from({ length: input.limit }, (_, index) => ({
      ...row!,
      relaySeq: input.afterRelaySeq + index + 1,
    }));
  });
  try {
    // The push a host sends at each start, to confirm its origin.
    expect((await f.push([])).status).toBe(200);
    expect(pages).toBeGreaterThan(0);

    let answered = false;
    const have = f
      .request("POST", "blobs/have", JSON.stringify({ sha256s: [A.sha256] }))
      .finally(() => (answered = true));
    // The read takes one turn of the loop for each page. A check that did not wait would answer within a few.
    const sent = pages;
    await vi.waitFor(() => expect(pages).toBeGreaterThan(sent + 100));
    expect(answered).toBe(false);
    ended = true;
    expect(await (await have).json()).toEqual({ ok: true, missing: [] });
  } finally {
    ended = true;
  }
});

const note = { workspaceId: ws, objectId: binding.objectId, path: "docs/a.md" };

async function resolveFixture(change?: (payload: NoteResolvePayload) => void) {
  const f = await fixture();
  for (const { sha256, content } of Object.values(RESOLVE_BLOBS))
    f.storage.putBlob({ workspaceId: ws, sha256, content, createdAtMs: 1 });
  const payload = noteResolve({ ...note, recordedAtMs: 1 }, change);
  const originSeq = f.storage.maxOriginSeq(ws, "owner-device") + 1;
  f.append(["conflict.resolve", payload]);
  const coordinate = async () =>
    (await f.request("GET", `log/owner-device/${originSeq}?${identity}`)).json();
  return { ...f, payload, coordinate };
}

it("serves a resolve of the hosted note alone, with its sides and successor bytes", async () => {
  const f = await resolveFixture();
  const feed = await f.read();
  expect(feed.ops.filter((op) => op.opKind === "conflict.resolve").map((op) => op.payload)).toEqual(
    [f.payload],
  );
  expect((await f.read(`&object=${binding.objectId}`)).ops.map((op) => op.opKind)).toContain(
    "conflict.resolve",
  );
  expect(await f.coordinate()).toMatchObject({ status: "present", op: { payload: f.payload } });
  for (const { sha256 } of Object.values(RESOLVE_BLOBS))
    expect(await f.blobStatus(sha256)).toBe(200);
  expect(f.storage.hasServiceHostConflictEffect(note)).toBe(false);
});

it.each(WITHHELD_RESOLVES)(
  "keeps withholding a resolve with %s, and its bytes",
  async (_shape, change) => {
    const f = await resolveFixture(change);
    expect((await f.read()).ops.map((op) => op.opKind)).not.toContain("conflict.resolve");
    expect((await f.read(`&object=${binding.objectId}`)).ops.map((op) => op.opKind)).not.toContain(
      "conflict.resolve",
    );
    expect(await f.coordinate()).toEqual({ ok: true, status: "absent" });
    for (const { sha256 } of [RESOLVE_BLOBS.update, RESOLVE_BLOBS.stateVector])
      expect(await f.blobStatus(sha256)).toBe(404);
  },
);

it("names a conflict effect withheld only when the feed withholds its resolve", async () => {
  const served = await resolveFixture();
  const effect = (f: typeof served) =>
    f.append(["moment.append", resolveShadows(f.payload).at(-1)!]);
  effect(served);
  expect(served.storage.hasServiceHostConflictEffect(note)).toBe(false);
  expect(served.storage.hasServiceHostConflictEffect({ ...note, path: "docs/moved.md" })).toBe(
    true,
  );
  const withheld = await resolveFixture(WITHHELD_RESOLVES[0]![1]);
  effect(withheld);
  expect(withheld.storage.hasServiceHostConflictEffect(note)).toBe(true);
});

it("refuses a resolve the host writes, even of its own note", async () => {
  const f = await fixture();
  const payload = noteResolve({ ...note, recordedAtMs: 3 });
  const body = (await (await f.push([["conflict.resolve", payload]])).json()) as PushAnswer;
  expect(body.refusals).toEqual([
    {
      originId: HOST_ORIGIN,
      originSeq: 0,
      opKind: "conflict.resolve",
      reason: "outside-hosted-documents",
    },
  ]);
  const scope = f.storage.readServiceHostFeedScope(ws)!;
  expect(hostedWriteAllowed(scope, "conflict.resolve", payload)).toBe(false);
});
