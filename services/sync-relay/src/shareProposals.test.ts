import { afterEach, describe, expect, it } from "vitest";
import { type SyncRelayHandler } from "./server";
// The CONTRACT's shape, not a copy of it. A local re-declaration drifts, and a
// test that proves the copy proves nothing about the route.
import type { ProposedChange } from "./shareFilter";
import type { SyncRelayStorage } from "./storage";
import {
  claimWorkspace as claim,
  closeTestStorages,
  createShare as mint,
  interceptStorage,
  json,
  jsonBody,
  request,
  sha256,
  testHandler,
  testStorage,
} from "./testing";

// The proposal lane, driven through the real routes.
//
// Every case here is HTTP: the granter appends real moments and real blobs to
// its own log, the recipient uploads and submits through its share, and the
// granter accepts or declines through its workspace. The assertions are on
// response bodies and on the granter's own log, because that log is the only
// thing that can say whether a recipient's change reached the granter.
//
// The layout every case is built on:
//   docs/in.md -> object-in inside the selector ["docs"]
//   notes/out.md -> object-out outside it

afterEach(closeTestStorages);

function handler(storage: SyncRelayStorage): SyncRelayHandler {
  return testHandler(storage, { nowMs: () => 4242 });
}

const GRANTER = "granter";
const RECIPIENT = "recipient";
const OTHER = "other";
const WORKSPACE = "workspace-a";

async function claimWorkspace(h: SyncRelayHandler): Promise<void> {
  await claim(h, GRANTER, WORKSPACE);
}

async function createShare(
  h: SyncRelayHandler,
  access: "view" | "comment" | "edit",
  options: { paths?: string[]; versionId?: string; recipient?: string } = {},
): Promise<string> {
  return mint(h, GRANTER, WORKSPACE, {
    recipientUserId: options.recipient ?? RECIPIENT,
    paths: options.paths ?? ["docs"],
    access,
    versionId: options.versionId,
  });
}

interface OwnerOp {
  originSeq: number;
  opKind: string;
  payload: Record<string, unknown>;
  recordedAtMs: number;
}

// The granter's own log and blob store. Content is real: the base rewrite
// resolves a recipient's base by content hash, so a test with fake hashes
// would prove nothing about the mechanism it exists to prove.
class Granter {
  private seq = 0;

  constructor(private readonly h: SyncRelayHandler) {}

  async putBlob(text: string): Promise<string> {
    const digest = sha256(text);
    const response = await this.h(
      request(GRANTER, `/sync/${WORKSPACE}/blobs/${digest}`, {
        method: "PUT",
        body: new TextEncoder().encode(text),
      }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return digest;
  }

  async write(
    objectId: string,
    path: string,
    text: string,
    overrides: Record<string, unknown> = {},
  ): Promise<{ momentId: string; blobSha256: string }> {
    const blobSha256 = await this.putBlob(text);
    const originSeq = this.seq++;
    const momentId = `granter-moment-${originSeq}`;
    const payload: Record<string, unknown> = {
      momentId,
      versionId: "main",
      objectId,
      path,
      recordedAtMs: 1000 + originSeq,
      operation: "write",
      payloadBeforeBlobSha256: null,
      payloadBeforePath: null,
      payloadAfterBlobSha256: blobSha256,
      payloadAfterPath: path,
      payloadAfterContentKind: "text",
      payloadAfterByteLength: text.length,
      metadata: { origin: "user" },
      beforePresent: "null",
      ...overrides,
    };
    await this.append({
      originSeq,
      opKind: "moment.append",
      payload,
      recordedAtMs: 1000 + originSeq,
    });
    return { momentId, blobSha256 };
  }

  private async append(...ops: OwnerOp[]): Promise<void> {
    const response = await this.h(
      request(GRANTER, `/sync/${WORKSPACE}/log`, jsonBody({ originId: "origin-a", ops })),
    );
    expect(response.status, await response.clone().text()).toBe(200);
  }

  async log(identity = ""): Promise<
    Array<{
      originId: string;
      originSeq: number;
      opKind: string;
      payload: Record<string, unknown>;
    }>
  > {
    const response = await this.h(
      request(GRANTER, `/sync/${WORKSPACE}/log?since=0&limit=500${identity}`),
    );
    expect(response.status).toBe(200);
    const body = await json(response);
    return body.ops as Array<{
      originId: string;
      originSeq: number;
      opKind: string;
      payload: Record<string, unknown>;
    }>;
  }

  // Only what a share put there. The granter's own ops are noise for every
  // assertion about what a recipient's change became.
  async sharedMoments(shareId: string, identity = ""): Promise<Array<Record<string, unknown>>> {
    return (await this.log(identity))
      .filter((op) => op.originId.startsWith(`share:${shareId}:`) && op.opKind === "moment.append")
      .map((op) => op.payload);
  }
}

function change(overrides: Partial<ProposedChange> = {}): ProposedChange {
  return {
    basedOnPath: "docs/in.md",
    basedOnBlobSha256: sha256("granter one"),
    operation: "write",
    afterPath: "docs/in.md",
    afterBlobSha256: sha256("recipient two"),
    afterContentKind: "text",
    afterByteLength: "recipient two".length,
    recordedAtMs: 9000,
    ...overrides,
  };
}

// The recipient's blob upload, through its own route. A change cannot be
// accepted until the granter's workspace holds its content.
async function uploadShareBlob(
  h: SyncRelayHandler,
  shareId: string,
  text: string,
  as = RECIPIENT,
): Promise<Response> {
  return await h(
    request(as, `/sync/shares/${shareId}/blobs/${sha256(text)}`, {
      method: "PUT",
      body: new TextEncoder().encode(text),
    }),
  );
}

async function submit(
  h: SyncRelayHandler,
  shareId: string,
  ops: ProposedChange[],
  options: { submitId?: string; as?: string } = {},
): Promise<Response> {
  return await h(
    request(
      options.as ?? RECIPIENT,
      `/sync/shares/${shareId}/proposals`,
      jsonBody({ submitId: options.submitId ?? "submit-1", ops }),
    ),
  );
}

async function settle(
  h: SyncRelayHandler,
  proposalId: string,
  decision: "accept" | "decline",
  as = GRANTER,
): Promise<Response> {
  return await h(
    request(as, `/sync/${WORKSPACE}/proposals/${proposalId}/${decision}`, { method: "POST" }),
  );
}

async function reviewRows(h: SyncRelayHandler): Promise<Array<Record<string, unknown>>> {
  const response = await h(request(GRANTER, `/sync/${WORKSPACE}/proposals`));
  expect(response.status, await response.clone().text()).toBe(200);
  return (await json(response)).proposals as Array<Record<string, unknown>>;
}

// One proposal, with its file rows. The listing above states counts, so a test
// that asserts on what a review shows opens the proposal the way the granter's
// client does.
async function reviewProposal(
  h: SyncRelayHandler,
  proposalId: string,
): Promise<Record<string, unknown>> {
  const response = await h(request(GRANTER, `/sync/${WORKSPACE}/proposals/${proposalId}`));
  expect(response.status, await response.clone().text()).toBe(200);
  return (await json(response)).proposal as Record<string, unknown>;
}

async function onlyReview(h: SyncRelayHandler): Promise<Record<string, unknown>> {
  const rows = await reviewRows(h);
  expect(rows.length, "one open proposal").toBe(1);
  return await reviewProposal(h, String(rows[0]!.proposalId));
}

// The whole response, byte for byte. Anti-fingerprinting is a claim about
// bytes, so comparing status codes alone would not test it.
async function denialBytes(response: Response): Promise<string> {
  return `${response.status} ${await response.text()}`;
}

describe("the proposal route's level gate", () => {
  it("accepts a submit at edit and refuses every other level with the same bytes", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    await granter.write("object-in", "docs/in.md", "granter one");

    const view = await createShare(h, "view");
    const comment = await createShare(h, "comment");
    const version = await createShare(h, "edit", { paths: [], versionId: "v1" });
    const edit = await createShare(h, "edit");

    const refusals = await Promise.all(
      [view, comment, version].map(
        async (shareId) => await denialBytes(await submit(h, shareId, [change()])),
      ),
    );
    expect(
      new Set(refusals).size,
      "a level-specific refusal would tell a probing recipient the level",
    ).toBe(1);
    expect(refusals[0], "the refusal must be the shared read-only code").toContain(
      "share_read_only",
    );
    expect(refusals[0]).toContain("403");

    await uploadShareBlob(h, edit, "recipient two");
    const accepted = await submit(h, edit, [change()]);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
  });
});

describe("what a proposal may name", () => {
  it("refuses a change whose base or destination leaves the selector", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    await granter.write("object-in", "docs/in.md", "granter one");
    await granter.write("object-out", "notes/out.md", "outside");
    const shareId = await createShare(h, "edit");
    await uploadShareBlob(h, shareId, "recipient two");

    for (const [label, op] of [
      ["base outside", change({ basedOnPath: "notes/out.md" })],
      ["destination outside", change({ afterPath: "notes/out.md" })],
      ["escaping destination", change({ afterPath: "docs/../notes/out.md" })],
    ] as const) {
      const refused = await submit(h, shareId, [op], { submitId: `s-${label}` });
      expect(refused.status, `${label} must be refused`).toBe(403);
      expect(await refused.text()).toContain("share_op_rejected");
    }
    expect((await reviewRows(h)).length, "nothing may be stored").toBe(0);
  });
});

describe("the version a share exposes", () => {
  it("never takes a base from a version this share does not expose", async () => {
    // A share exposes exactly one version. The same content can sit under the
    // same object in another one, and a base taken from there names a moment
    // the shared version never held — so the granter's engine would compare
    // its head against a stranger and either conflict for the wrong reason or
    // fast-forward onto lineage it does not have.
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    const main = await granter.write("object-in", "docs/in.md", "granter one");
    // The same content again, later, in another version: an unscoped base
    // lookup takes the latest match, so this is the moment it would choose.
    const side = await granter.write("object-in", "docs/in.md", "granter one", {
      versionId: "version-2",
    });
    expect(side.momentId).not.toBe(main.momentId);
    // And a later moment still, with other content: an unscoped HEAD lookup
    // would read this one and call a current file drifted.
    await granter.write("object-in", "docs/in.md", "version two moves on", {
      versionId: "version-2",
    });
    const shareId = await createShare(h, "edit");
    await uploadShareBlob(h, shareId, "recipient two");

    const submitted = await submit(h, shareId, [change({ basedOnBlobSha256: main.blobSha256 })]);
    const proposalId = (await json(submitted)).proposalId as string;

    const row = await onlyReview(h);
    expect(
      (row.ops as Array<Record<string, unknown>>)[0]!.drifted,
      "drift read across versions calls a current file drifted",
    ).toBe(false);

    expect((await settle(h, proposalId, "accept")).status).toBe(200);
    const moment = (await granter.sharedMoments(shareId))[0]!;
    expect(
      moment.beforeLatestMomentId,
      "an unscoped base lookup takes the LATEST match, which is the side version's moment",
    ).toBe(main.momentId);
    expect(moment.versionId).toBe("main");
  });
});

describe("accept, decline, and withdraw", () => {
  it("settles exactly once, whichever mover arrives second", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    const head = await granter.write("object-in", "docs/in.md", "granter one");
    const shareId = await createShare(h, "edit");
    await uploadShareBlob(h, shareId, "recipient two");
    const submitted = await submit(h, shareId, [change({ basedOnBlobSha256: head.blobSha256 })]);
    const proposalId = (await json(submitted)).proposalId as string;

    expect((await settle(h, proposalId, "accept")).status).toBe(200);
    const twice = await settle(h, proposalId, "accept");
    expect(twice.status, "a second accept must not release the changes again").toBe(409);
    expect((await settle(h, proposalId, "decline")).status).toBe(409);
    const withdrawn = await h(
      request(RECIPIENT, `/sync/shares/${shareId}/proposals/${proposalId}/withdraw`, {
        method: "POST",
      }),
    );
    expect(withdrawn.status).toBe(409);
    expect(
      (await granter.sharedMoments(shareId)).length,
      "the changes must be in the log exactly once",
    ).toBe(1);
  });
});

describe("what an open proposal survives", () => {
  it("is settled as declined when the granter ends the share", async () => {
    // Ending a share settles what it was still carrying. An open proposal
    // outlives the grant it arrived through: the recipient can no longer
    // withdraw it, and its content stays pinned out of the blob sweep for as
    // long as it stays open. Declined is the honest state — the granter ended
    // the share instead of answering, and the recipient's own copy still has
    // the changes.
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    const head = await granter.write("object-in", "docs/in.md", "granter one");
    const shareId = await createShare(h, "edit");
    await uploadShareBlob(h, shareId, "recipient two");
    const submitted = await submit(h, shareId, [change({ basedOnBlobSha256: head.blobSha256 })]);
    const proposalId = (await json(submitted)).proposalId as string;

    expect(
      (await h(request(GRANTER, `/sync/shares/${shareId}/revoke`, { method: "POST" }))).status,
    ).toBe(200);
    expect(
      (await reviewRows(h)).length,
      "an ended share leaves nothing waiting for the granter to answer",
    ).toBe(0);
    expect(
      (await settle(h, proposalId, "accept")).status,
      "a settled proposal cannot be accepted afterwards",
    ).toBe(409);
    expect((await granter.sharedMoments(shareId)).length).toBe(0);

    const swept = await storage.collectUnreferencedBlobs(WORKSPACE, {
      nowMs: 4242 + 365 * 24 * 60 * 60 * 1000,
    });
    expect(
      swept.removedSha256s,
      "content held for a proposal nobody can answer is held forever",
    ).toContain(sha256("recipient two"));

    expect(
      (
        await submit(h, shareId, [change({ basedOnBlobSha256: head.blobSha256 })], {
          submitId: "after-revoke",
        })
      ).status,
    ).toBe(404);
  });
});

describe("who may do what", () => {
  it("keeps one recipient's changes invisible to another recipient", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    const head = await granter.write("object-in", "docs/in.md", "granter one");
    const mine = await createShare(h, "edit");
    const theirs = await createShare(h, "edit", { recipient: OTHER });
    await uploadShareBlob(h, mine, "recipient two");
    const submitted = await submit(h, mine, [change({ basedOnBlobSha256: head.blobSha256 })]);
    const proposalId = (await json(submitted)).proposalId as string;

    const listed = await h(request(OTHER, `/sync/shares/${theirs}/proposals`));
    expect(listed.status).toBe(200);
    expect(
      ((await json(listed)).proposals as unknown[]).length,
      "an overlapping share must not surface another recipient's changes",
    ).toBe(0);

    const stolen = await h(
      request(OTHER, `/sync/shares/${theirs}/proposals/${proposalId}/withdraw`, {
        method: "POST",
      }),
    );
    expect(stolen.status, "a proposal of another share is the generic 404").toBe(404);
  });

  it("loses a submit to a revoke or a downgrade that lands at the last instant", async () => {
    // The TOCTOU window the entry checks cannot cover: the grant changes after
    // every route-level check and immediately before the transactional insert.
    // Only the guard running inside the insert's own BEGIN IMMEDIATE can still
    // stop it, so this is the only case that drives the guard itself.
    for (const [label, sabotage, expected] of [
      ["revoke", (storage: SyncRelayStorage) => storage.revokeShare("share-0", 6000), 404],
      ["downgrade", (storage: SyncRelayStorage) => narrowToComment(storage, "share-0"), 403],
    ] as const) {
      const storage = await testStorage();
      const raced = interceptStorage(storage, {
        insertShareProposal: (target, input) => {
          sabotage(target);
          return target.insertShareProposal(input);
        },
      });
      const h = handler(raced);
      await claimWorkspace(h);
      const granter = new Granter(h);
      const head = await granter.write("object-in", "docs/in.md", "granter one");
      const shareId = await createShare(h, "edit");
      expect(shareId).toBe("share-0");
      await uploadShareBlob(h, shareId, "recipient two");

      const raced2 = await submit(h, shareId, [change({ basedOnBlobSha256: head.blobSha256 })]);
      expect(
        raced2.status,
        `a ${label} landing inside the write lock must roll the submit back`,
      ).toBe(expected);
      expect(
        storage.listShareProposalsForShare(shareId, RECIPIENT).length,
        `a lost ${label} race must store nothing`,
      ).toBe(0);
    }
  });
});

function narrowToComment(storage: SyncRelayStorage, shareId: string): void {
  (storage as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
    .prepare(
      `UPDATE sync_relay_share_grants
       SET access = 'comment', generation = generation + 1
       WHERE share_id = ?`,
    )
    .run(shareId);
}

describe("the recipient's blob route", () => {
  it("gates the single-proposal route exactly as the listing is gated", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    await granter.write("object-in", "docs/in.md", "granter one");
    const shareId = await createShare(h, "edit");
    expect((await uploadShareBlob(h, shareId, "recipient two")).status).toBe(200);
    const sent = await submit(h, shareId, [change()]);
    const proposalId = (await json(sent)).proposalId as string;
    const one = (id: string, as: string) => h(request(as, `/sync/${WORKSPACE}/proposals/${id}`));

    const mine = await one(proposalId, GRANTER);
    expect(mine.status, await mine.clone().text()).toBe(200);
    const proposal = (await json(mine)).proposal as Record<string, unknown>;
    expect((proposal.ops as unknown[]).length).toBe(1);
    expect(proposal.proposalId).toBe(proposalId);

    const denied = await Promise.all([
      one(proposalId, RECIPIENT),
      one(proposalId, OTHER),
      one("proposal-absent", GRANTER),
    ]).then((responses) => Promise.all(responses.map(denialBytes)));
    expect(
      new Set(denied).size,
      "a per-failure answer turns this route into a probe for what a workspace holds",
    ).toBe(1);
    expect(
      await denialBytes(await h(request(OTHER, `/sync/${WORKSPACE}/proposals`))),
      "a per-proposal route denying differently from the listing leaks which proposals exist",
    ).toBe(denied[0]);

    expect((await settle(h, proposalId, "decline")).status).toBe(200);
    expect(
      await denialBytes(await one(proposalId, GRANTER)),
      "serving a settled proposal keeps a closed review readable",
    ).toBe(denied[0]);
  });
});

describe("partial file acceptance (accept-selected)", () => {
  it("accepts chosen files atomically, keeps the rest open, and tracks accepted/open counts cleanly", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    const headA = await granter.write("object-a", "docs/a.md", "a1");
    const headB = await granter.write("object-b", "docs/b.md", "b1");
    const headC = await granter.write("object-c", "docs/c.md", "c1");
    const shareId = await createShare(h, "edit");
    await uploadShareBlob(h, shareId, "a2");
    await uploadShareBlob(h, shareId, "b2");
    await uploadShareBlob(h, shareId, "c2");

    const sent = await submit(h, shareId, [
      change({
        basedOnPath: "docs/a.md",
        basedOnBlobSha256: headA.blobSha256,
        afterPath: "docs/a.md",
        afterBlobSha256: sha256("a2"),
        afterByteLength: 2,
      }),
      change({
        basedOnPath: "docs/b.md",
        basedOnBlobSha256: headB.blobSha256,
        afterPath: "docs/b.md",
        afterBlobSha256: sha256("b2"),
        afterByteLength: 2,
      }),
      change({
        basedOnPath: "docs/c.md",
        basedOnBlobSha256: headC.blobSha256,
        afterPath: "docs/c.md",
        afterBlobSha256: sha256("c2"),
        afterByteLength: 2,
      }),
    ]);
    const proposalId = (await json(sent)).proposalId as string;

    // Accept only opIndex 1 (`docs/b.md`).
    const first = await h(
      request(GRANTER, `/sync/${WORKSPACE}/proposals/${proposalId}/accept-selected`, {
        method: "POST",
        ...jsonBody({ opIndices: [1] }),
      }),
    );
    expect(first.status, await first.clone().text()).toBe(200);
    expect(await json(first)).toEqual({
      ok: true,
      proposalId,
      state: "open",
      inserted: 1,
      remainingOps: 2,
    });

    // Accepting the same opIndex again fails with 409 conflict.
    const dup = await h(
      request(GRANTER, `/sync/${WORKSPACE}/proposals/${proposalId}/accept-selected`, {
        method: "POST",
        ...jsonBody({ opIndices: [1] }),
      }),
    );
    expect(dup.status).toBe(409);

    // Review listing and single-op route only serve remaining open ops (0 and 2).
    const detail = await json(
      await h(request(GRANTER, `/sync/${WORKSPACE}/proposals/${proposalId}`)),
    );
    expect(
      ((detail.proposal as Record<string, unknown>).ops as Array<{ opIndex: number }>).map(
        (row) => row.opIndex,
      ),
    ).toEqual([0, 2]);
    expect(
      (await h(request(GRANTER, `/sync/${WORKSPACE}/proposals/${proposalId}/ops/1`))).status,
    ).toBe(404);

    // Owner summary counts only remaining open ops; sender sees total, open, and accepted counts.
    const ownerList = await json(await h(request(GRANTER, `/sync/${WORKSPACE}/proposals`)));
    expect(ownerList.proposals).toMatchObject([{ proposalId, ops: 2 }]);
    const senderList = await json(await h(request(RECIPIENT, `/sync/shares/${shareId}/proposals`)));
    expect(senderList.proposals).toMatchObject([
      { proposalId, state: "open", ops: 3, openOps: 2, acceptedOps: 1 },
    ]);

    // Accepting the rest via `/accept` only appends the remaining 2 ops and settles the proposal.
    const rest = await settle(h, proposalId, "accept");
    expect(rest.status, await rest.clone().text()).toBe(200);
    expect(await json(rest)).toEqual({
      ok: true,
      proposalId,
      state: "accepted",
      inserted: 2,
    });
    const finalSender = await json(
      await h(request(RECIPIENT, `/sync/shares/${shareId}/proposals`)),
    );
    expect(finalSender.proposals).toMatchObject([
      { proposalId, state: "accepted", ops: 3, openOps: 0, acceptedOps: 3 },
    ]);
  });

  it("refuses splitting a newly created Collection across partial accepts, and preserves acceptedOps on decline and share-removal Undo", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const shareId = await createShare(h, "edit");
    await uploadShareBlob(h, shareId, '{"formatVersion":2}');
    await uploadShareBlob(h, shareId, "CREATE TABLE t (id TEXT PRIMARY KEY);");
    await uploadShareBlob(h, shareId, "standalone");

    const sent = await submit(h, shareId, [
      change({
        basedOnPath: null,
        basedOnBlobSha256: null,
        afterPath: "docs/tasks/dataset.json",
        afterBlobSha256: sha256('{"formatVersion":2}'),
        afterByteLength: 19,
      }),
      change({
        basedOnPath: null,
        basedOnBlobSha256: null,
        afterPath: "docs/tasks/schema.sql",
        afterBlobSha256: sha256("CREATE TABLE t (id TEXT PRIMARY KEY);"),
        afterByteLength: 38,
      }),
      change({
        basedOnPath: null,
        basedOnBlobSha256: null,
        afterPath: "docs/note.md",
        afterBlobSha256: sha256("standalone"),
        afterByteLength: 10,
      }),
    ]);
    const proposalId = (await json(sent)).proposalId as string;

    // Selecting only dataset.json without schema.sql fails with 400.
    const split = await h(
      request(GRANTER, `/sync/${WORKSPACE}/proposals/${proposalId}/accept-selected`, {
        method: "POST",
        ...jsonBody({ opIndices: [0] }),
      }),
    );
    expect(split.status).toBe(400);

    // Accepting the standalone note succeeds while keeping the Collection open.
    const noteOnly = await h(
      request(GRANTER, `/sync/${WORKSPACE}/proposals/${proposalId}/accept-selected`, {
        method: "POST",
        ...jsonBody({ opIndices: [2] }),
      }),
    );
    expect(noteOnly.status, await noteOnly.clone().text()).toBe(200);
    expect(await json(noteOnly)).toMatchObject({ state: "open", inserted: 1, remainingOps: 2 });

    // Revoking and undoing the share reopens only the two Collection ops, never re-opening op 2.
    const removed = await h(request(GRANTER, `/sync/shares/${shareId}/revoke`, { method: "POST" }));
    expect(removed.status, await removed.clone().text()).toBe(200);
    const undoId = ((await json(removed)).undo as { undoId: string }).undoId;
    const undone = await h(
      request(GRANTER, `/sync/shares/${shareId}/undo`, {
        method: "POST",
        ...jsonBody({ undoId }),
      }),
    );
    expect(undone.status, await undone.clone().text()).toBe(200);

    const reopened = await json(
      await h(request(GRANTER, `/sync/${WORKSPACE}/proposals/${proposalId}`)),
    );
    expect(
      ((reopened.proposal as Record<string, unknown>).ops as Array<{ opIndex: number }>).map(
        (row) => row.opIndex,
      ),
    ).toEqual([0, 1]);

    // Declining the remaining ops keeps acceptedOps === 1 for the sender.
    expect((await settle(h, proposalId, "decline")).status).toBe(200);
    const sender = await json(await h(request(RECIPIENT, `/sync/shares/${shareId}/proposals`)));
    expect(sender.proposals).toMatchObject([
      { proposalId, state: "declined", ops: 3, openOps: 0, acceptedOps: 1 },
    ]);
  });

  it("groups root and nested new Collections atomically and preserves acceptedOps on withdraw", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const rootShare = await createShare(h, "edit", { paths: ["dataset.json", "schema.sql"] });
    await uploadShareBlob(h, rootShare, '{"formatVersion":2}');
    await uploadShareBlob(h, rootShare, "CREATE TABLE r (id TEXT PRIMARY KEY);");
    const rootSent = await submit(h, rootShare, [
      change({
        basedOnPath: null,
        basedOnBlobSha256: null,
        afterPath: "dataset.json",
        afterBlobSha256: sha256('{"formatVersion":2}'),
        afterByteLength: 19,
      }),
      change({
        basedOnPath: null,
        basedOnBlobSha256: null,
        afterPath: "schema.sql",
        afterBlobSha256: sha256("CREATE TABLE r (id TEXT PRIMARY KEY);"),
        afterByteLength: 38,
      }),
    ]);
    const rootProposal = (await json(rootSent)).proposalId as string;
    expect(
      (
        await h(
          request(GRANTER, `/sync/${WORKSPACE}/proposals/${rootProposal}/accept-selected`, {
            method: "POST",
            ...jsonBody({ opIndices: [0] }),
          }),
        )
      ).status,
    ).toBe(400);

    // Nested Collection creates under docs/outer + docs/outer/inner collapse to one group,
    // while an unrelated file can be accepted and the rest withdrawn cleanly.
    const nestedShare = await createShare(h, "edit", { paths: ["docs"] });
    await uploadShareBlob(h, nestedShare, "name: outer\n");
    await uploadShareBlob(h, nestedShare, '{"formatVersion":2}');
    await uploadShareBlob(h, nestedShare, "CREATE TABLE n (id TEXT PRIMARY KEY);");
    await uploadShareBlob(h, nestedShare, "other");
    const nestedSent = await submit(h, nestedShare, [
      change({
        basedOnPath: null,
        basedOnBlobSha256: null,
        afterPath: "docs/outer/collection.yaml",
        afterBlobSha256: sha256("name: outer\n"),
        afterByteLength: 12,
      }),
      change({
        basedOnPath: null,
        basedOnBlobSha256: null,
        afterPath: "docs/outer/inner/dataset.json",
        afterBlobSha256: sha256('{"formatVersion":2}'),
        afterByteLength: 19,
      }),
      change({
        basedOnPath: null,
        basedOnBlobSha256: null,
        afterPath: "docs/outer/inner/schema.sql",
        afterBlobSha256: sha256("CREATE TABLE n (id TEXT PRIMARY KEY);"),
        afterByteLength: 38,
      }),
      change({
        basedOnPath: null,
        basedOnBlobSha256: null,
        afterPath: "docs/loose.md",
        afterBlobSha256: sha256("other"),
        afterByteLength: 5,
      }),
    ]);
    const nestedProposal = (await json(nestedSent)).proposalId as string;
    // Selecting only the inner Collection without outer fails with 400.
    expect(
      (
        await h(
          request(GRANTER, `/sync/${WORKSPACE}/proposals/${nestedProposal}/accept-selected`, {
            method: "POST",
            ...jsonBody({ opIndices: [1, 2] }),
          }),
        )
      ).status,
    ).toBe(400);
    // Accepting loose.md succeeds, then sender withdraws the rest while keeping acceptedOps === 1.
    expect(
      (
        await h(
          request(GRANTER, `/sync/${WORKSPACE}/proposals/${nestedProposal}/accept-selected`, {
            method: "POST",
            ...jsonBody({ opIndices: [3] }),
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h(
          request(RECIPIENT, `/sync/shares/${nestedShare}/proposals/${nestedProposal}/withdraw`, {
            method: "POST",
          }),
        )
      ).status,
    ).toBe(200);
    const withdrawnList = await json(
      await h(request(RECIPIENT, `/sync/shares/${nestedShare}/proposals`)),
    );
    expect(withdrawnList.proposals).toMatchObject([
      { proposalId: nestedProposal, state: "withdrawn", ops: 4, openOps: 0, acceptedOps: 1 },
    ]);
  });
});
