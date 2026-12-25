import { afterEach, describe, expect, it } from "vitest";
import { hashLinkBearer } from "./linkSecurity";
import { type SyncRelayHandler } from "./server";
import { type ProposedChange } from "./shareFilter";
import type { SyncRelayStorage } from "./storage";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
  createShare,
  inspectDatabase,
  json,
  jsonBody,
  LINK_KEY,
  linkRequest,
  putBlob,
  reopenTestStorage,
  request,
  seedDependentGrant,
  seedLinkGrant,
  seedLinkSession,
  sha256,
  storagePath,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "./testing";

afterEach(closeTestStorages);

const OWNER = "owner";
const RECIPIENT = "recipient";
const WORKSPACE = "workspace-a";
const CLOCK = 7_000;
const PACKING = "trip/packing";

const SCHEMA = "name: Packing\nfields:\n  Title:\n    type: text\n";
const SCHEMA_TWO = "name: Packing\nfields:\n  Title:\n    type: text\n  Count:\n    type: number\n";
const STAMP =
  "  - id: stamp\n    name: Stamp\n    when: record-added\n    do:\n      - set:\n          Title: Packed\n";
const automations = (...items: string[]) => `version: 1\nautomations:\n${items.join("")}`;

interface Relay {
  h: SyncRelayHandler;
  storage: SyncRelayStorage;
  shareId: string;
  grantId: string;
  owner: Owner;
}

async function relay(
  options: {
    overrides?: HandlerOverrides;
    paths?: string[];
    access?: "view" | "comment" | "edit";
  } = {},
): Promise<Relay> {
  const storage = await testStorage();
  const h = testHandler(storage, { nowMs: () => CLOCK, ...options.overrides });
  await claimWorkspace(h, OWNER, WORKSPACE);
  const owner = new Owner(h);
  await owner.write("object-schema", `${PACKING}/collection.yaml`, SCHEMA);
  const shareId = await createShare(h, OWNER, WORKSPACE, {
    recipientUserId: RECIPIENT,
    paths: options.paths ?? ["trip"],
    access: options.access ?? "edit",
  });
  const grantId = storage.listActiveShareGrantsForRecipient(shareId, RECIPIENT)[0]!.grantId;
  return { h, storage, shareId, grantId, owner };
}

// The owner's own log and blobs. A write to a path the owner already has
// states the content it replaces, as the owner's engine does.
class Owner {
  private seq = 0;
  readonly moments = new Map<string, string>();
  private readonly contents = new Map<string, { text: string; contentKind: "text" | "binary" }>();

  constructor(private readonly h: SyncRelayHandler) {}

  async write(
    objectId: string,
    path: string,
    text: string,
    contentKind: "text" | "binary" = "text",
  ): Promise<string> {
    const blobSha256 = await putBlob(this.h, OWNER, WORKSPACE, text);
    const originSeq = this.seq++;
    const momentId = `owner-moment-${originSeq}`;
    const previous = this.contents.get(path);
    const before =
      previous === undefined
        ? { payloadBeforeBlobSha256: null, payloadBeforePath: null, beforePresent: "null" }
        : {
            payloadBeforeBlobSha256: sha256(previous.text),
            payloadBeforePath: path,
            payloadBeforeContentKind: previous.contentKind,
            beforePresent: "present",
            beforeObjectId: objectId,
            beforePath: path,
            beforeBlobSha256: sha256(previous.text),
            beforeLatestMomentId: this.moments.get(path),
          };
    const response = await this.h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/log`,
        jsonBody({
          originId: "origin-owner",
          ops: [
            {
              originSeq,
              opKind: "moment.append",
              recordedAtMs: 1_000 + originSeq,
              payload: {
                momentId,
                versionId: "main",
                objectId,
                path,
                recordedAtMs: 1_000 + originSeq,
                operation: "write",
                payloadAfterBlobSha256: blobSha256,
                payloadAfterPath: path,
                payloadAfterContentKind: contentKind,
                payloadAfterByteLength: new TextEncoder().encode(text).byteLength,
                metadata: { origin: "user" },
                ...before,
              },
            },
          ],
        }),
      ),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    this.moments.set(path, momentId);
    this.contents.set(path, { text, contentKind });
    return momentId;
  }

  async directMoments(): Promise<
    Array<{ originId: string; originSeq: number; payload: Record<string, unknown> }>
  > {
    const response = await this.h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=1000`));
    expect(response.status).toBe(200);
    const ops = (await json(response)).ops as Array<{
      originId: string;
      originSeq: number;
      opKind: string;
      payload: Record<string, unknown>;
    }>;
    return ops.filter((op) => op.originId.startsWith("relay:collection-file:"));
  }
}

function bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function edit(path: string, before: string, after: string): ProposedChange {
  return {
    basedOnPath: path,
    basedOnBlobSha256: sha256(before),
    operation: "write",
    afterPath: path,
    afterBlobSha256: sha256(after),
    afterContentKind: "text",
    afterByteLength: bytes(after),
    recordedAtMs: 1,
  };
}

function create(path: string, text: string): ProposedChange {
  return { ...edit(path, "", text), basedOnPath: null, basedOnBlobSha256: null };
}

async function upload(r: Relay, ...texts: string[]): Promise<void> {
  for (const text of texts) {
    const response = await r.h(
      request(RECIPIENT, `/sync/shares/${r.shareId}/blobs/${sha256(text)}`, {
        method: "PUT",
        body: new TextEncoder().encode(text),
      }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
  }
}

async function write(
  r: Relay,
  changes: unknown,
  options: { submitId?: string; as?: string } = {},
): Promise<Response> {
  return await r.h(
    request(
      options.as ?? RECIPIENT,
      `/sync/shares/${r.shareId}/collection-writes`,
      jsonBody({ submitId: options.submitId ?? "submit-1", changes }),
    ),
  );
}

async function expectCode(
  response: Response,
  status: number,
  code: string,
): Promise<Record<string, unknown>> {
  const body = await json(response);
  expect({ status: response.status, code: body.code }).toEqual({ status, code });
  return body;
}

// The answer that asks for an upload, without the hash the caller sent.
async function uploadAnswer(response: Response, text: string): Promise<string> {
  const answer = await response.text();
  expect({ status: response.status, code: JSON.parse(answer).code }, answer).toEqual({
    status: 422,
    code: "blob_missing",
  });
  return answer.replaceAll(sha256(text), "<hash>");
}

describe("direct writes to a Collection's own files", () => {
  const record = (id = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa") =>
    `---\nid: ${id}\nTitle: Socks\n---\nBring two pairs.\n`;

  it("creates one record in an existing Collection, attributes it, and replays a lost acknowledgement after restart", async () => {
    const r = await relay();
    const path = `${PACKING}/Socks.md`,
      body = record();
    await upload(r, body);
    const first = await json(await write(r, [create(path, body)]));
    expect(first).toMatchObject({ ok: true, created: true, paths: [path] });
    expect((await r.owner.directMoments())[0]?.payload).toMatchObject({
      path,
      authors: [{ kind: "named", userId: RECIPIENT, grantId: r.grantId, grantGeneration: 1 }],
    });
    const dbPath = storagePath(r.storage);
    closeTestStorage(r.storage);
    r.storage = reopenTestStorage(dbPath);
    r.h = testHandler(r.storage, { nowMs: () => CLOCK });
    expect(await json(await write(r, [create(path, body)]))).toEqual({ ...first, created: false });
    const response = await r.h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=1000`));
    const ops = (await json(response)).ops as Array<{ originId: string }>;
    expect(ops.filter((op) => op.originId.startsWith("relay:collection-file:"))).toHaveLength(1);
  });

  it("requires one create, a valid ID, a current document schema, and folder Edit", async () => {
    const r = await relay();
    const body = record();
    await upload(r, body, "---\nid: forged\n---\n");
    for (const changes of [
      [create(`${PACKING}/One.md`, body), create(`${PACKING}/Two.md`, body)],
      [edit(`${PACKING}/Socks.md`, body, body)],
      [create(`${PACKING}/Bad.md`, "---\nid: forged\n---\n")],
      [create("trip/not-a-collection/One.md", body)],
      [create("private/One.md", body)],
    ])
      await expectCode(await write(r, changes), 403, "share_op_rejected");
    await r.owner.write("object-schema", `${PACKING}/collection.yaml`, "broken: [");
    await expectCode(await write(r, [create(`${PACKING}/One.md`, body)]), 403, "share_op_rejected");
    const narrow = await relay({ paths: [`${PACKING}/collection.yaml`] });
    await upload(narrow, body);
    await expectCode(
      await write(narrow, [create(`${PACKING}/One.md`, body)]),
      403,
      "share_op_rejected",
    );
  });

  it("takes each file a person names once they have uploaded it, and answers alike until then", async () => {
    const r = await relay();
    const stored = record();
    const absent = record("rec_bbbbbbbbbbbbbbbbbbbbbbbbbb");
    const others = record("rec_cccccccccccccccccccccccccc");
    const abroad = record("rec_dddddddddddddddddddddddddd");
    await r.owner.write("object-elsewhere", "elsewhere/Socks.md", stored);
    await claimWorkspace(r.h, "neighbor", "workspace-b");
    for (const [owner, workspaceId, recipientUserId, text] of [
      [OWNER, WORKSPACE, "coeditor", others],
      ["neighbor", "workspace-b", RECIPIENT, abroad],
    ] as const) {
      const share = { recipientUserId, paths: ["trip"], access: "edit" as const };
      const shareId = await createShare(r.h, owner, workspaceId, share);
      const uploaded = await r.h(
        request(recipientUserId, `/sync/shares/${shareId}/blobs/${sha256(text)}`, {
          method: "PUT",
          body: new TextEncoder().encode(text),
        }),
      );
      expect(uploaded.status).toBe(200);
    }
    const answers = new Set<string>();
    for (const text of [absent, stored, others, abroad])
      answers.add(await uploadAnswer(await write(r, [create(`${PACKING}/Socks.md`, text)]), text));
    expect(answers.size).toBe(1);
    expect(await r.owner.directMoments()).toEqual([]);

    // Their upload counts whichever of the workspace's shares it came through.
    const another = { recipientUserId: RECIPIENT, paths: ["photos"], access: "edit" as const };
    await upload({ ...r, shareId: await createShare(r.h, OWNER, WORKSPACE, another) }, stored);
    expect((await write(r, [create(`${PACKING}/Socks.md`, stored)])).status).toBe(200);
  });

  it("rejects a forged author or owner identity on a record request", async () => {
    const r = await relay();
    const body = record(),
      change = create(`${PACKING}/One.md`, body);
    await upload(r, body);
    await expectCode(
      await write(r, [{ ...change, author: { kind: "named", userId: OWNER } }]),
      403,
      "share_op_rejected",
    );
    await expectCode(
      await r.h(
        request(
          RECIPIENT,
          `/sync/shares/${r.shareId}/collection-writes`,
          jsonBody({ submitId: "forged", changes: [change], workspaceId: WORKSPACE }),
        ),
      ),
      403,
      "share_op_rejected",
    );
    expect(await r.owner.directMoments()).toEqual([]);
  });

  it("refuses view, comment, a link-opened grant, and anyone the share does not name", async () => {
    for (const access of ["view", "comment"] as const) {
      const r = await relay({ access });
      await expectCode(
        await write(r, [edit(`${PACKING}/collection.yaml`, SCHEMA, SCHEMA_TWO)]),
        403,
        "share_read_only",
      );
    }

    const r = await relay();
    await expectCode(
      await write(r, [edit(`${PACKING}/collection.yaml`, SCHEMA, SCHEMA_TWO)], { as: "stranger" }),
      404,
      "not_found",
    );

    seedLinkGrant(r.storage, {
      grantId: "link-1",
      shareId: r.shareId,
      secretHash: sha256("secret"),
      access: "edit",
    });
    seedDependentGrant(r.storage, {
      shareId: r.shareId,
      parentGrantId: "link-1",
      grantId: "from-link",
      principalUserId: "linked",
      createdAtMs: CLOCK,
    });
    await expectCode(
      await write(r, [edit(`${PACKING}/collection.yaml`, SCHEMA, SCHEMA_TWO)], { as: "linked" }),
      403,
      "share_read_only",
    );
  });
});

describe("the owner's read of a grant's direct writes", () => {
  async function ownerRead(r: Relay, grantId: string, query = "", as = OWNER): Promise<Response> {
    return await r.h(request(as, `/sync/${WORKSPACE}/collection-writes/${grantId}${query}`));
  }

  it("refuses a recipient's write once the owner's account is being deleted", async () => {
    const r = await relay();
    const text = "---\nTitle: Tent\n---\n";
    const changes = [create(`${PACKING}/Tent.md`, text)];
    await upload(r, text);
    const context = r.storage as StorageContext;
    initializeAccountDeletion(context, "fence-test");
    fenceAccount(context, "fence-test", OWNER, `${OWNER}@dohc.test`);
    expect((await write(r, changes)).status).toBe(404);
  });

  it("answers only the workspace's owner, for a grant on one of its shares", async () => {
    const r = await relay();
    await expectCode(await ownerRead(r, r.grantId, "", RECIPIENT), 404, "not_found");
    await expectCode(await ownerRead(r, "grant-elsewhere"), 404, "not_found");
    await claimWorkspace(r.h, "stranger", "workspace-b");
    const theirs = await createShare(r.h, "stranger", "workspace-b", {
      recipientUserId: RECIPIENT,
      paths: ["x"],
      access: "edit",
    });
    const theirGrant = r.storage.listActiveShareGrantsForRecipient(theirs, RECIPIENT)[0]!.grantId;
    await expectCode(await ownerRead(r, theirGrant), 404, "not_found");
    await expectCode(await ownerRead(r, r.grantId, "?limit=0"), 400, "bad_request");
    await expectCode(await ownerRead(r, r.grantId, "?cursor=1"), 400, "bad_request");
    expect(await json(await ownerRead(r, r.grantId))).toEqual({
      writes: [],
      nextAfterOriginSeq: null,
    });
  });
});

describe("direct writes through an Edit share link", () => {
  it("creates a record with link-principal provenance and obeys the owner's pause control", async () => {
    const r = await linkRelay();
    const path = `${PACKING}/One.md`;
    const text = "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\n";
    expect((await linkWrite(r, [linkCreate(path, text)])).status).toBe(200);
    expect((await r.owner.directMoments())[0]?.payload).toMatchObject({
      path,
      authors: [
        { kind: "link", grantId: LINK_GRANT, grantGeneration: 1, principalId: expect.any(String) },
      ],
    });
    sql(
      r,
      `UPDATE sync_relay_shares SET link_writes_paused_at_ms = 1 WHERE share_id = '${r.shareId}'`,
    );
    await expectOpaque(
      await linkWrite(r, [linkCreate(`${PACKING}/Two.md`, text.replace(/a/g, "b"))], {
        submitId: "create-two",
      }),
    );
    expect(await r.owner.directMoments()).toHaveLength(1);
  });

  async function expectOpaque(response: Response) {
    expect(response.status).toBe(404);
    expect(await json(response)).toEqual({ ok: false, error: "not found" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }

  const LINK_GRANT = "grant-link";
  const TOKEN = "a".repeat(43);
  const OTHER_TOKEN = "b".repeat(43);
  const PROFILE = "c".repeat(43);
  const release: HandlerOverrides = {
    publicEditRelease: { version: 1 },
    relayExchangeKey: "link-direct-write-relay-key-at-least-32",
    namedBrowserSessionLimits: {
      maxSessions: 8,
      retentionMs: 60_000,
      maxPendingRequests: 4,
      maxRequestBytes: 8192,
      maxResponseBytes: 16384,
      timeoutMs: 1000,
    },
  };

  async function linkRelay(options: { access?: "view" | "comment" | "edit" } = {}): Promise<Relay> {
    const r = await relay({ overrides: release });
    seedLinkGrant(r.storage, {
      grantId: LINK_GRANT,
      shareId: r.shareId,
      secretHash: "link-secret-hash",
      access: options.access ?? "edit",
    });
    seedLinkSession(r.storage, {
      grantId: LINK_GRANT,
      capabilityHash: hashLinkBearer(TOKEN, LINK_KEY),
    });
    seedLinkSession(r.storage, {
      grantId: LINK_GRANT,
      sessionId: "other-session",
      capabilityHash: hashLinkBearer(OTHER_TOKEN, LINK_KEY),
    });
    return r;
  }

  const encoded = (text: string) => Buffer.from(text).toString("base64");
  function linkEdit(path: string, before: string, after: string): Record<string, unknown> {
    return {
      basedOnPath: path,
      basedOnBlobSha256: sha256(before),
      operation: "write",
      afterPath: path,
      afterContentKind: "text",
      afterContentBase64: encoded(after),
      recordedAtMs: 1,
    };
  }
  function linkCreate(path: string, text: string): Record<string, unknown> {
    return { ...linkEdit(path, "", text), basedOnPath: null, basedOnBlobSha256: null };
  }

  async function linkWrite(
    r: Relay,
    changes: unknown,
    options: {
      submitId?: string;
      token?: string;
      profile?: string;
      headers?: Record<string, string>;
      body?: BodyInit;
    } = {},
  ): Promise<Response> {
    return await r.h(
      linkRequest(options.token ?? TOKEN, "/sync/link/collection-writes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dohc-link-profile-secret": options.profile ?? PROFILE,
          ...options.headers,
        },
        body: options.body ?? JSON.stringify({ submitId: options.submitId ?? "submit-1", changes }),
        ...(options.body instanceof ReadableStream ? { duplex: "half" } : {}),
      } as RequestInit),
    );
  }

  function principals(r: Relay): number {
    const db = inspectDatabase(storagePath(r.storage));
    try {
      return Number(db.prepare("SELECT COUNT(*) AS n FROM sync_relay_link_principals").get()?.n);
    } finally {
      db.close();
    }
  }
  function sql(r: Relay, statement: string): void {
    const db = inspectDatabase(storagePath(r.storage));
    try {
      db.exec(statement);
    } finally {
      db.close();
    }
  }

  it.each(["view"] as const)(
    "refuses a %s link as a missing share, enrolling nobody",
    async (access) => {
      const r = await linkRelay({ access });
      await expectOpaque(
        await linkWrite(r, [linkCreate(`${PACKING}/automations.yaml`, automations(STAMP))]),
      );
      expect(await r.owner.directMoments()).toEqual([]);
      expect(principals(r)).toBe(0);
    },
  );

  it.each([
    [
      "the session expired",
      (r: Relay) => sql(r, `UPDATE sync_relay_link_sessions SET expires_at_ms = ${CLOCK}`),
    ],
    [
      "the owner lowered the link to View",
      (r: Relay) =>
        expect(
          r.storage.retuneShareGrant({
            shareId: r.shareId,
            grantId: LINK_GRANT,
            access: "view",
            changedAtMs: CLOCK,
            expectedDependentGrantIds: [],
            guard() {},
          }).ok,
        ).toBe(true),
    ],
  ] as const)("refuses a write and its retry once %s", async (_case, change) => {
    const r = await linkRelay();
    const one = automations(STAMP);
    expect((await linkWrite(r, [linkCreate(`${PACKING}/automations.yaml`, one)])).status).toBe(200);
    change(r);
    const two = automations(STAMP.replace("Packed", "Ready"));
    const next = [linkEdit(`${PACKING}/automations.yaml`, one, two)];
    await expectOpaque(await linkWrite(r, next, { submitId: "submit-2" }));
    await expectOpaque(await linkWrite(r, null, { body: "{" }));
    await expectOpaque(await linkWrite(r, [linkCreate(`${PACKING}/automations.yaml`, one)]));
    expect((await r.owner.directMoments()).length).toBe(1);
  });

  it("refuses authority fields beside the write, storing and enrolling nothing", async () => {
    const r = await linkRelay();
    const one = automations(STAMP);
    for (const [key, value] of [
      ["workspaceId", "workspace-b"],
      ["grantId", "grant-other"],
      ["userId", RECIPIENT],
      ["principalId", "someone"],
      ["author", { kind: "named", userId: RECIPIENT }],
    ] as const) {
      const response = await linkWrite(r, null, {
        body: JSON.stringify({
          submitId: "submit-1",
          changes: [linkCreate(`${PACKING}/automations.yaml`, one)],
          [key]: value,
        }),
      });
      await expectCode(response, 403, "share_op_rejected");
    }
    expect(await r.owner.directMoments()).toEqual([]);
    expect(principals(r)).toBe(0);
    expect(r.storage.getBlob(WORKSPACE, sha256(one))).toBeNull();
  });
});
