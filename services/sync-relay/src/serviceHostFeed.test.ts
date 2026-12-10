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
import { hostedWriteAllowed } from "./serviceHostFeed";
import { parseLogOp, SERVICE_HOST_ORIGIN_PREFIX, type LogAuthorNameLookup } from "./relayLogInputs";
import { stableJsonStringify } from "./canonicalJson";
import { noteResolve } from "./singleNoteResolve.test-helper";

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

const note = { workspaceId: ws, objectId: binding.objectId, path: "docs/a.md" };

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
