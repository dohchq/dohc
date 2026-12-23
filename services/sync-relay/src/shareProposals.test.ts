import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscussionActivityHub } from "./discussionActivity";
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
import { holdLogReaders } from "./testing/logWakes";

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

function handler(
  storage: SyncRelayStorage,
  activity = new DiscussionActivityHub(),
): SyncRelayHandler {
  return testHandler(storage, { nowMs: () => 4242, discussionActivity: activity });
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

    const view = await createShare(h, "view", { paths: ["docs", "view"] });
    const comment = await createShare(h, "comment", { paths: ["docs", "comment"] });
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

  // A share of one version is a fixed copy of its files, not a way to change
  // the live ones, so it takes no proposed change even at Edit.
  it("takes a proposed change only through a share of main", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    await granter.write("object-in", "docs/in.md", "granter one");
    await granter.write("object-in", "docs/in.md", "granter one", { versionId: "v1" });
    const pinned = await createShare(h, "edit", { versionId: "v1" });
    const live = await createShare(h, "edit");

    const upload = await uploadShareBlob(h, pinned, "recipient two");
    expect(upload.status, await upload.clone().text()).toBe(403);
    expect((await json(upload)).code).toBe("share_read_only");
    const refused = await submit(h, pinned, [change()]);
    expect(refused.status, await refused.clone().text()).toBe(403);
    expect((await json(refused)).code).toBe("share_read_only");
    expect((await reviewRows(h)).length, "nothing may be stored").toBe(0);

    expect((await uploadShareBlob(h, live, "recipient two")).status).toBe(200);
    const accepted = await submit(h, live, [change()]);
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

describe("the content a proposal names", () => {
  it("takes each file once its proposer has uploaded it, and answers alike until then", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    await granter.write("object-in", "docs/in.md", "granter one");
    await granter.write("object-out", "notes/out.md", "granter only");
    const shareId = await createShare(h, "edit");
    const otherShare = await createShare(h, "edit", { recipient: OTHER });
    expect((await uploadShareBlob(h, otherShare, "from another", OTHER)).status).toBe(200);

    const answers = new Set<string>();
    for (const text of ["never stored", "granter only", "from another"]) {
      const named = change({ afterBlobSha256: sha256(text), afterByteLength: text.length });
      const refused = await submit(h, shareId, [named]);
      expect(refused.status, await refused.clone().text()).toBe(422);
      answers.add((await denialBytes(refused)).replaceAll(sha256(text), "<hash>"));
    }
    expect(answers.size).toBe(1);
    expect(await reviewRows(h)).toEqual([]);

    expect((await uploadShareBlob(h, shareId, "granter only")).status).toBe(200);
    const taken = await submit(h, shareId, [
      change({ afterBlobSha256: sha256("granter only"), afterByteLength: "granter only".length }),
    ]);
    expect(taken.status, await taken.clone().text()).toBe(200);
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

describe("who hears an accept", () => {
  it("wakes every held log reader when accepted changes land", async () => {
    const activity = new DiscussionActivityHub();
    const h = handler(await testStorage(), activity);
    await claimWorkspace(h);
    const head = await new Granter(h).write("object-in", "docs/in.md", "granter one");
    const shareId = await createShare(h, "edit");
    await uploadShareBlob(h, shareId, "recipient two");
    const submitted = await submit(h, shareId, [change({ basedOnBlobSha256: head.blobSha256 })]);
    const accepted = holdLogReaders(activity, WORKSPACE);
    expect((await settle(h, (await json(submitted)).proposalId as string, "accept")).status).toBe(
      200,
    );
    await accepted.expectAllAnswered();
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
  it("stores nothing for an upload whose share ends while it is sent", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const shareId = await createShare(h, "edit");
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          storage.revokeShare(shareId, 6000);
          controller.enqueue(new TextEncoder().encode("recipient two"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const path = `/sync/shares/${shareId}/blobs/${sha256("recipient two")}`;
    const init = { method: "PUT", body, duplex: "half" } as RequestInit;
    expect((await h(request(RECIPIENT, path, init))).status).toBe(404);
    expect(storage.getBlob(WORKSPACE, sha256("recipient two"))).toBeNull();
  });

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
  it("refuses to accept changes to a file edited live, naming each such file", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    const headA = await granter.write("object-a", "docs/a.md", "a1");
    const headB = await granter.write("object-b", "docs/b.md", "b1");
    const shareId = await createShare(h, "edit");
    await uploadShareBlob(h, shareId, "a2");
    await uploadShareBlob(h, shareId, "b2");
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
    ]);
    const proposalId = (await json(sent)).proposalId as string;
    vi.spyOn(storage, "isHostedForLiveEditing").mockImplementation(
      (workspaceId, objectId) => workspaceId === WORKSPACE && objectId === "object-b",
    );

    const refused = await settle(h, proposalId, "accept");
    expect(refused.status).toBe(409);
    expect(await json(refused)).toEqual({
      ok: false,
      code: "proposal-file-live",
      error:
        "dohc could not accept these changes because docs/b.md is being edited live. Stop live editing for it with dohc document stop, or ask your agent to, then accept them.",
      files: [{ objectId: "object-b", path: "docs/b.md" }],
    });
  });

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
});

describe("an app offered to the granter", () => {
  const created = (path: string, text: string) =>
    change({
      basedOnPath: null,
      basedOnBlobSha256: null,
      afterPath: path,
      afterBlobSha256: sha256(text),
      afterByteLength: text.length,
    });
  const board = ["docs/board/app.publish.json", "docs/board/main.ts"];
  async function offered(owned: string[], paths = board) {
    const storage = await testStorage();
    const h = handler(storage);
    await claimWorkspace(h);
    const granter = new Granter(h);
    for (const path of owned) await granter.write(`object-${path}`, path, `owned ${path}`);
    const shareId = await createShare(h, "edit");
    await uploadShareBlob(h, shareId, "{}");
    await uploadShareBlob(h, shareId, "run()");
    const send = () =>
      submit(
        h,
        shareId,
        paths.map((path, index) => created(path, index === 0 ? "{}" : "run()")),
      );
    const sent = await send();
    expect(sent.status, await sent.clone().text()).toBe(200);
    const proposalId = String((await json(sent)).proposalId);
    const acceptOnly = (opIndices: number[]) =>
      h(
        request(GRANTER, `/sync/${WORKSPACE}/proposals/${proposalId}/accept-selected`, {
          method: "POST",
          ...jsonBody({ opIndices }),
        }),
      );
    return { h, granter, shareId, proposalId, send, acceptOnly };
  }

  it.each([
    ["the same file", ["docs/board/main.ts"], "docs/board/main.ts"],
    ["a file that differs by case", ["docs/board/Main.ts"], "docs/board/main.ts"],
    ["a folder where a file goes", ["docs/board/main.ts/old.md"], "docs/board/main.ts"],
    ["a folder that differs by case", ["docs/Board/notes.md"], "docs/board"],
    ["a file where the folder goes", ["docs/board"], "docs/board"],
  ])("lands nothing while the granter has %s", async (_name, owned, taken) => {
    const { h, granter, shareId, proposalId } = await offered(["docs/in.md", ...owned]);
    const refused = await settle(h, proposalId, "accept");
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await json(refused))).toContain(`because ${taken} is already taken`);
    expect(await granter.sharedMoments(shareId)).toEqual([]);
    expect((await onlyReview(h)).proposalId).toBe(proposalId);
    expect((await settle(h, proposalId, "decline")).status).toBe(200);
  });

  it.each([
    ["two files differ by case", ["docs/board/main.ts", "docs/board/Main.ts"]],
    ["two folders differ by case", ["docs/board/lib/a.ts", "docs/board/Lib/b.ts"]],
    ["a file is where another needs a folder", ["docs/board/lib", "docs/board/lib/a.ts"]],
    ["the declaration is spelled another way", ["docs/board/main.ts", "docs/board/MAIN.ts"]],
  ])("lands nothing when %s inside the offer", async (name, paths) => {
    const manifest = name.startsWith("the declaration") ? "App.publish.json" : "app.publish.json";
    const { h, granter, shareId, proposalId } = await offered(
      ["docs/in.md"],
      [`docs/board/${manifest}`, ...paths],
    );
    expect((await settle(h, proposalId, "accept")).status).toBe(409);
    expect(await granter.sharedMoments(shareId)).toEqual([]);
  });

  // Someone can turn a folder that's already there into an app.
  it("lands beside other files in that folder", async () => {
    const { h, granter, shareId, proposalId } = await offered([
      "docs/in.md",
      "docs/board/index.html",
      "docs/board/a/notes.md",
      "docs/board.md",
    ]);
    const accepted = await settle(h, proposalId, "accept");
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    expect((await granter.sharedMoments(shareId)).map((moment) => moment.path)).toEqual(board);
  });

  it("lands in parts, and says what happened to it when it is sent again", async () => {
    const { h, granter, shareId, proposalId, send, acceptOnly } = await offered(["docs/in.md"]);
    const first = await acceptOnly([0]);
    expect(first.status, await first.clone().text()).toBe(200);
    const rest = await settle(h, proposalId, "accept");
    expect(rest.status, await rest.clone().text()).toBe(200);
    expect((await granter.sharedMoments(shareId)).map((moment) => moment.path)).toEqual([
      "docs/board/app.publish.json",
      "docs/board/main.ts",
    ]);
    expect(await json(await send())).toEqual({
      ok: true,
      proposalId,
      state: "accepted",
      ops: 2,
      created: false,
    });
  });
});
