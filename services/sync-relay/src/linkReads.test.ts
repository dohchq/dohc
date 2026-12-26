import { randomUUID } from "node:crypto";
import { createReceivedIdentity } from "./receivedIdentity";
import { TokenBucketLimiter } from "@dohc/service-http";
import { newCanvas, print } from "@dohc/workspace-contracts/canvas";

import { filesFromAccumulator, foldLogOps, type RelayOp } from "../../share-web/viewer/src/model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscussionActivityHub } from "./discussionActivity";
import { LINK_SESSION_TTL_MS, LinkEgressRateLimiter } from "./linkSecurity";
import { type SyncRelayHandler } from "./server";
import { type SyncRelayStorage } from "./storage";

import {
  appendLog,
  closeTestStorages,
  createShare,
  denialBytes,
  json,
  jsonBody,
  LINK_KEY,
  linkRequest,
  linkSecret,
  moment as buildMoment,
  putBlob as upload,
  request,
  testHandler,
  testStorage as newStorage,
  type HandlerOverrides,
} from "./testing";

const OWNER = "owner";
const RECIPIENT = "recipient";
const WORKSPACE = "workspace-link-reads";
const receivedIdentity = createReceivedIdentity(LINK_KEY);
const EXCHANGE_KEY = "link-read-preflight-relay-key-at-least-32";
const UNKNOWN_CAPABILITY = "z".repeat(43);

it.each(["view"] as const)(
  "current-only %s links and their agents refuse History before and after a wake",
  async (access) => {
    const storage = await newStorage(),
      activity = new DiscussionActivityHub();
    const h = handler(storage, { discussionActivity: activity });
    const link = await seed(h, access);
    const agent = await json(
      await h(request(null, "/sync/link-exchange", jsonBody({ secret: link.secret }))),
    );
    const latest = "current body",
      latestSha = await putBlob(h, latest);
    await appendMoments(h, [
      moment(3, "docs/shared.md", latest, 2000, {
        objectId: "object-shared",
        beforePath: "docs/shared.md",
        beforeContent: "# shared\n",
      }),
    ]);
    for (const capability of [link.capability, String(agent.capabilityToken)]) {
      expect((await h(linkRequest(capability, `/sync/link/blobs/${link.sharedSha}`))).status).toBe(
        404,
      );
      expect((await h(linkRequest(capability, "/sync/link/log?since=0"))).status).toBe(404);
      const current = await json(await h(linkRequest(capability, "/sync/link/current")));
      expect(current.files).toEqual([expect.objectContaining({ blobSha256: latestSha })]);
      expect(await (await h(linkRequest(capability, `/sync/link/blobs/${latestSha}`))).text()).toBe(
        latest,
      );
      const changes = await json(
        await h(linkRequest(capability, "/sync/link/log?current=true&since=0")),
      );
      expect(JSON.stringify(changes)).not.toMatch(/payloadBefore|forkSnapshots|recordedAtMs/);
      expect(JSON.stringify(changes)).not.toContain(link.sharedSha);
      expect(changes.ops).toContainEqual(
        expect.objectContaining({
          opKind: "file.current",
          payload: expect.objectContaining({
            file: expect.objectContaining({ blobSha256: latestSha }),
          }),
        }),
      );
      const pending = h(
        linkRequest(
          capability,
          `/sync/link/log?current=true&since=${current.nextCursor}&hold=30000`,
        ),
      );
      expect(activity.stats().waiters).toBe(1);
      const next = `wake-${capability}`,
        nextSha = await putBlob(h, next);
      const seq = capability === link.capability ? 4 : 5;
      await appendMoments(h, [
        moment(seq, "docs/shared.md", next, 8000 + seq * 1000, {
          objectId: "object-shared",
          beforePath: "docs/shared.md",
          beforeContent: latest,
        }),
      ]);
      const woke = await json(await pending);
      expect(JSON.stringify(woke)).not.toMatch(/payloadBefore|forkSnapshots|recordedAtMs/);
      expect(JSON.stringify(woke)).not.toContain(latestSha);
      expect(woke.ops).toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({
            file: expect.objectContaining({ blobSha256: nextSha }),
          }),
        }),
      );
      expect((await h(linkRequest(capability, `/sync/link/blobs/${latestSha}`))).status).toBe(404);
      // Restore the current body before the next independent holder follows it.
      if (capability === link.capability)
        await appendMoments(
          h,
          [
            moment(0, "docs/shared.md", latest, 12500, {
              objectId: "object-shared",
              beforePath: "docs/shared.md",
              beforeContent: next,
            }),
          ],
          { originId: "restore" },
        );
    }
  },
);
it("serves one link-grant identity to browser and agent holders, separated from other grants and named users", async () => {
  const storage = await newStorage(),
    h = handler(storage);
  const first = await seed(h);
  const second = await createLink(h, { paths: ["docs"], access: "view" });
  const exchange = await json(
    await h(request(null, "/sync/link-exchange", jsonBody({ secret: first.secret }))),
  );
  const read = async (capability: string) => {
    const meta = await json(await h(linkRequest(capability, "/sync/link/share")));
    const current = await json(await h(linkRequest(capability, "/sync/link/current")));
    const log = await json(
      await h(linkRequest(capability, "/sync/link/log?current=true&since=0&limit=100")),
    );
    const files = new Map();
    foldLogOps(files, log.ops as RelayOp[]);
    expect(filesFromAccumulator(files)).toEqual(current.files);
    return { receivedSource: meta.receivedSource, files: current.files };
  };
  const browser = await read(first.capability),
    agent = await read(String(exchange.capabilityToken));
  expect(agent).toEqual(browser);
  expect(browser).toEqual({
    receivedSource: receivedIdentity.source(["link", first.grantId], WORKSPACE),
    files: [
      {
        path: "docs/shared.md",
        blobSha256: first.sharedSha,
        contentKind: "text",
        objectId: receivedIdentity.object(["link", first.grantId], WORKSPACE, "object-shared"),
      },
    ],
  });
  const other = await read(second.capability);
  expect(other.receivedSource).not.toBe(browser.receivedSource);
  expect(other.files).not.toEqual(browser.files);
  const shareId = await createShare(h, OWNER, WORKSPACE, {
    recipientUserId: RECIPIENT,
    paths: ["docs"],
  });
  const named = await json(await h(request(RECIPIENT, "/sync/shares/" + shareId)));
  expect(named.receivedSource).toMatch(/^share-source:v1:[0-9a-f]{64}$/u);
  expect(named.receivedSource).not.toBe(browser.receivedSource);
  for (const body of [browser, agent, other]) expect(JSON.stringify(body)).not.toContain(WORKSPACE);
});
it("lets a link's page follow a file moved out of the share, and one moved in", async () => {
  const storage = await newStorage(),
    h = handler(storage, {
      relayExchangeKey: EXCHANGE_KEY,
      publicEditRelease: { version: 1 },
      namedBrowserSessionLimits: {
        maxSessions: 8,
        retentionMs: 60_000,
        maxPendingRequests: 4,
        maxRequestBytes: 8192,
        maxResponseBytes: 16384,
        timeoutMs: 1000,
      },
    });
  await seed(h);
  await putBlob(h, "arriving");
  await putBlob(h, "leaving");
  const { capability } = await createLink(h, { paths: ["docs"], access: "edit" });
  const files = new Map();
  let since = 0;
  const follow = async () => {
    const log = await json(
      await h(linkRequest(capability, `/sync/link/log?since=${since}&limit=100`)),
    );
    expect(log.ok, JSON.stringify(log)).toBe(true);
    since = Number(log.nextCursor);
    foldLogOps(files, log.ops as RelayOp[]);
    const current = await json(await h(linkRequest(capability, "/sync/link/current")));
    expect(filesFromAccumulator(files)).toEqual(current.files);
    return filesFromAccumulator(files).map((file) => file.path);
  };
  await appendMoments(h, [
    moment(3, "docs/leaving.md", "leaving", 1_300, { objectId: "object-leaving" }),
    moment(4, "private/arriving.md", "arriving", 1_400, { objectId: "object-arriving" }),
  ]);
  expect(await follow()).toEqual(["docs/leaving.md", "docs/shared.md"]);
  await appendMoments(h, [
    moment(5, "private/left.md", "leaving", 1_500, {
      objectId: "object-leaving",
      operation: "rename",
      beforePath: "docs/leaving.md",
      beforeContent: "leaving",
    }),
    moment(6, "docs/arrived.md", "arriving", 1_600, {
      objectId: "object-arriving",
      operation: "rename",
      beforePath: "private/arriving.md",
      beforeContent: "arriving",
    }),
  ]);
  expect(await follow()).toEqual(["docs/arrived.md", "docs/shared.md"]);
  // The server refuses each: the first is outdated, and the others find their name in use.
  await putBlob(h, "outdated");
  const arrived = { objectId: "object-arriving", beforePath: "docs/arrived.md" };
  await appendMoments(h, [
    moment(7, "docs/arrived.md", "outdated", 1_700, {
      ...arrived,
      operation: "delete",
      beforeContent: "outdated",
    }),
    moment(8, "docs/shared.md", "arriving", 1_800, {
      ...arrived,
      operation: "rename",
      beforeContent: "arriving",
    }),
    moment(9, "private/left.md", "arriving", 1_900, {
      ...arrived,
      operation: "rename",
      beforeContent: "arriving",
    }),
  ]);
  expect(await follow()).toEqual(["docs/arrived.md", "docs/shared.md"]);
});
const LINK_REFUSAL_BODY = '{"ok":false,"error":"not found"}';

type TestWorkspaceIdentity = {
  replicationEpoch: string;
  streamIdentity: string;
};

afterEach(closeTestStorages);

function handler(storage: SyncRelayStorage, options: HandlerOverrides = {}): SyncRelayHandler {
  return testHandler(storage, {
    resolveUserIdByEmail: undefined,
    lookupUserEmail: undefined,
    lookupVerifiedUserEmail: undefined,
    ...options,
  });
}

async function putBlob(h: SyncRelayHandler, content: string): Promise<string> {
  return upload(h, OWNER, WORKSPACE, content);
}

type MomentOptions = Omit<
  NonNullable<Parameters<typeof buildMoment>[2]>,
  "originSeq" | "recordedAtMs"
>;

function moment(
  originSeq: number,
  path: string,
  content: string,
  recordedAtMs: number,
  options: MomentOptions = {},
) {
  return buildMoment(path, content, { ...options, originSeq, recordedAtMs });
}

async function appendMoments(
  h: SyncRelayHandler,
  ops: ReturnType<typeof moment>[],
  options: {
    originId?: string;
    identity?: TestWorkspaceIdentity;
  } = {},
): Promise<void> {
  await appendLog(h, OWNER, WORKSPACE, ops, {
    originId: options.originId ?? "origin-a",
    ...options.identity,
  });
}

async function createLink(
  h: SyncRelayHandler,
  input: {
    paths: string[];
    versionId?: string;
    access: "view" | "comment" | "edit";
  },
): Promise<{
  capability: string;
  exchange: Record<string, unknown>;
  grantId: string;
  secret: string;
  shareId: string;
}> {
  const share = await json(
    await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/shares`,
        jsonBody({
          recipientUserId: `link-seed-${randomUUID()}`,
          paths: input.paths,
          access: input.access,
          ...(input.versionId === undefined ? {} : { versionId: input.versionId }),
        }),
      ),
    ),
  );
  const link = await json(
    await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/shares/${String(share.shareId)}/links`,
        jsonBody({ access: input.access }),
      ),
    ),
  );
  const secret = linkSecret(link.url);
  const exchange = await json(
    await h(
      request(null, "/sync/link-exchange", {
        ...jsonBody({ secret }),
        headers: {
          "content-type": "application/json",
          "x-dohc-relay-exchange-key": EXCHANGE_KEY,
        },
      }),
    ),
  );
  return {
    capability: String(exchange.capabilityToken),
    exchange,
    grantId: String(link.grantId),
    secret,
    shareId: String(share.shareId),
  };
}

async function seed(
  h: SyncRelayHandler,
  access: "view" | "comment" | "edit" = "view",
  selector: {
    paths?: string[];
    versionId?: string;
    sharedVersionId?: string;
    sharedObjectId?: string | null;
  } = {},
  identity?: TestWorkspaceIdentity,
): Promise<{
  capability: string;
  grantId: string;
  hiddenSha: string;
  secret: string;
  sharedSha: string;
}> {
  expect(
    (await h(request(OWNER, "/sync/workspaces", jsonBody({ workspaceId: WORKSPACE })))).status,
  ).toBe(200);
  const sharedSha = await putBlob(h, "# shared\n");
  const hiddenSha = await putBlob(h, "hidden\n");
  expect(
    (
      await h(
        request(
          OWNER,
          `/sync/${WORKSPACE}/log`,
          jsonBody({
            originId: "origin-a",
            ops: [
              {
                originSeq: 0,
                opKind: "workspace.init",
                payload: { private: true },
                recordedAtMs: 900,
              },
              moment(1, "docs/shared.md", "# shared\n", 1_100, {
                versionId: selector.sharedVersionId,
                objectId:
                  selector.sharedObjectId === undefined ? "object-shared" : selector.sharedObjectId,
              }),
              moment(2, "private/hidden.md", "hidden\n", 1_200),
            ],
            ...identity,
          }),
        ),
      )
    ).status,
  ).toBe(200);
  const link = await createLink(h, {
    paths: selector.paths ?? ["docs"],
    ...(selector.versionId === undefined ? {} : { versionId: selector.versionId }),
    access,
  });
  return {
    ...link,
    sharedSha,
    hiddenSha,
  };
}

async function capabilityRefusalBody(response: Response): Promise<string> {
  expect(response.status).toBe(404);
  const body = await response.text();
  expect(body).toBe(LINK_REFUSAL_BODY);
  return body;
}

async function readRemainingBytes(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  firstChunk: Uint8Array,
): Promise<Uint8Array> {
  const chunks = [firstChunk];
  let byteLength = firstChunk.byteLength;
  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    chunks.push(read.value);
    byteLength += read.value.byteLength;
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

describe("relay capability reads", () => {
  it("refuses a list longer than the reader asked for before the work on each file", async () => {
    const storage = await newStorage();
    const h = handler(storage);
    const { capability } = await seed(h);
    // The folder marker is hidden from the link, so it doesn't count.
    await putBlob(h, "rule\n");
    await putBlob(h, "# second\n");
    await appendMoments(h, [
      moment(3, "docs/.dohc-access", "rule\n", 1_300, { objectId: "object-rule" }),
      moment(4, "docs/second.md", "# second\n", 1_400, { objectId: "object-second" }),
    ]);
    const perFile = vi.spyOn(storage, "currentFileObjectId");
    const list = (query: string) => h(linkRequest(capability, `/sync/link/current${query}`));
    const long = await list("?maxFiles=1");
    expect(long.status).toBe(413);
    expect(await json(long)).toMatchObject({ code: "link_too_many_files" });
    expect(perFile).not.toHaveBeenCalled();
    const whole = await (await list("")).text();
    expect(JSON.parse(whole).files).toHaveLength(2);
    expect(await (await list("?maxFiles=2")).text()).toBe(whole);
  });

  it("keeps a folder marker out of a link's listing, blobs and current feed", async () => {
    const storage = await newStorage();
    const h = handler(storage);
    const seeded = await seed(h);
    const rule = `rule fr_${"7".repeat(32)}\n`;
    const ruleSha = await putBlob(h, rule);
    // A draft renamed into place: its earlier moment is in the share, and the
    // current feed must not name what the object became.
    await appendMoments(h, [
      moment(3, "docs/draft.md", rule, 1_300, { objectId: "object-rule" }),
      moment(4, "docs/.dohc-access", rule, 1_400, {
        objectId: "object-rule",
        operation: "rename",
        beforePath: "docs/draft.md",
        beforeContent: rule,
      }),
    ]);

    const current = await h(linkRequest(seeded.capability, "/sync/link/current"));
    expect(current.status).toBe(200);
    expect(
      ((await json(current)).files as Array<{ path: string }>).map((file) => file.path),
    ).toEqual(["docs/shared.md"]);
    expect(
      await denialBytes(await h(linkRequest(seeded.capability, `/sync/link/blobs/${ruleSha}`))),
    ).toBe(`404:${LINK_REFUSAL_BODY}`);
    const feed = await json(
      await h(linkRequest(seeded.capability, "/sync/link/log?since=0&limit=500&current=true")),
    );
    const served = JSON.stringify(feed);
    for (const secret of [".dohc-access", ruleSha, "fr_7777"]) expect(served).not.toContain(secret);
    expect(
      (feed.ops as RelayOp[]).some(
        (op) => op.opKind === "file.current" && (op.payload as { file: unknown }).file === null,
      ),
    ).toBe(true);
  });

  it.each([
    [
      "keyed revocation",
      async (h: SyncRelayHandler, shareId: string, grantId: string, _storage: SyncRelayStorage) =>
        await h(
          request(
            OWNER,
            `/sync/shares/${shareId}/revoke`,
            jsonBody({
              grantId,
              workspaceId: WORKSPACE,
              expectedDependentGrantIds: [],
            }),
          ),
        ),
    ],
  ] as const)(
    "terminates an open link blob stream after %s without affecting another grant",
    async (_transitionName, transition) => {
      const storage = await newStorage();
      const h = handler(storage);
      const content = `${"a".repeat(64 * 1024)}${"b".repeat(64 * 1024)}${"c".repeat(64 * 1024)}`;
      expect(
        (await h(request(OWNER, "/sync/workspaces", jsonBody({ workspaceId: WORKSPACE })))).status,
      ).toBe(200);
      const blobSha = await putBlob(h, content);
      await appendMoments(h, [moment(0, "docs/large.bin", content, 1_100)]);
      const target = await createLink(h, { paths: ["docs"], access: "view" });
      const untouched = await createLink(h, { paths: ["docs"], access: "view" });

      const targetResponse = await h(linkRequest(target.capability, `/sync/link/blobs/${blobSha}`));
      const untouchedResponse = await h(
        linkRequest(untouched.capability, `/sync/link/blobs/${blobSha}`),
      );
      expect(targetResponse.status).toBe(200);
      expect(untouchedResponse.status).toBe(200);
      expect(targetResponse.headers.get("content-length")).toBe(String(Buffer.byteLength(content)));
      expect(untouchedResponse.headers.get("content-length")).toBe(
        String(Buffer.byteLength(content)),
      );
      const targetReader = targetResponse.body!.getReader();
      const untouchedReader = untouchedResponse.body!.getReader();
      const targetFirst = await targetReader.read();
      const untouchedFirst = await untouchedReader.read();
      expect(targetFirst.done).toBe(false);
      expect(untouchedFirst.done).toBe(false);
      if (targetFirst.done || untouchedFirst.done) return;
      expect(targetFirst.value.byteLength).toBe(64 * 1024);
      expect(untouchedFirst.value.byteLength).toBe(64 * 1024);

      const changed = await transition(h, target.shareId, target.grantId, storage);
      expect(changed.status).toBe(200);

      const targetOutcome = await targetReader.read().then(
        () => ({ kind: "delivered" as const }),
        (error: unknown) => ({
          kind: "terminated" as const,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      expect(targetOutcome).toEqual({
        kind: "terminated",
        message: "link grant changed during stream",
      });
      const untouchedBytes = await readRemainingBytes(untouchedReader, untouchedFirst.value);
      expect(new TextDecoder().decode(untouchedBytes)).toBe(content);
    },
  );

  it("makes revoked, rotated, expired, and unknown capability refusals byte-identical", async () => {
    let now = 2_000;
    const storage = await newStorage();
    const h = handler(storage, { nowMs: () => now });
    const first = await seed(h);
    const unknown = await capabilityRefusalBody(
      await h(linkRequest(UNKNOWN_CAPABILITY, "/sync/link/share")),
    );

    expect(
      (
        await h(
          request(
            OWNER,
            `/sync/shares/share-0/links/${first.grantId}/rotate`,
            jsonBody({ workspaceId: WORKSPACE, expectedDependentGrantIds: [] }),
          ),
        )
      ).status,
    ).toBe(200);
    expect(
      await capabilityRefusalBody(await h(linkRequest(first.capability, "/sync/link/current"))),
    ).toBe(unknown);

    const secondLink = await json(
      await h(
        request(OWNER, `/sync/${WORKSPACE}/shares/share-0/links`, jsonBody({ access: "view" })),
      ),
    );
    const secondExchange = await json(
      await h(
        request(null, "/sync/link-exchange", {
          ...jsonBody({ secret: linkSecret(secondLink.url) }),
        }),
      ),
    );
    expect(
      (
        await h(
          request(
            OWNER,
            "/sync/shares/share-0/revoke",
            jsonBody({
              grantId: secondLink.grantId,
              workspaceId: WORKSPACE,
              expectedDependentGrantIds: [],
            }),
          ),
        )
      ).status,
    ).toBe(200);
    expect(
      await capabilityRefusalBody(
        await h(linkRequest(String(secondExchange.capabilityToken), "/sync/link/current")),
      ),
    ).toBe(unknown);

    const thirdLink = await json(
      await h(
        request(OWNER, `/sync/${WORKSPACE}/shares/share-0/links`, jsonBody({ access: "view" })),
      ),
    );
    const thirdExchange = await json(
      await h(
        request(null, "/sync/link-exchange", {
          ...jsonBody({ secret: linkSecret(thirdLink.url) }),
        }),
      ),
    );
    now += LINK_SESSION_TTL_MS;
    expect(
      await capabilityRefusalBody(
        await h(
          linkRequest(String(thirdExchange.capabilityToken), `/sync/link/blobs/${first.sharedSha}`),
        ),
      ),
    ).toBe(unknown);
  });

  it("rate-limits only after capability authentication", async () => {
    const storage = await newStorage();
    const limiter = new TokenBucketLimiter(1, 0.000_001, 10);
    const h = handler(storage, { linkReadRateLimiter: limiter });
    const seeded = await seed(h);
    expect((await h(linkRequest(UNKNOWN_CAPABILITY, "/sync/link/share"))).status).toBe(404);
    expect((await h(linkRequest(seeded.capability, "/sync/link/share"))).status).toBe(200);
    const limited = await h(linkRequest(seeded.capability, "/sync/link/share"));
    expect(limited.status).toBe(429);
    expect(await json(limited)).toMatchObject({ code: "link_read_rate_limited" });
  });

  it("supports weak-aware ETag/304 on link share, current, and blob reads and fails closed after revoke or change", async () => {
    const storage = await newStorage();
    const h = handler(storage);
    const seeded = await seed(h, "comment");
    const blobPath = `/sync/link/blobs/${seeded.sharedSha}`;

    const share200 = await h(linkRequest(seeded.capability, "/sync/link/share"));
    expect(share200.status).toBe(200);
    expect(share200.headers.get("cache-control")).toBe("private, no-cache");
    const shareEtag = share200.headers.get("etag")!;
    expect(shareEtag).toMatch(/^"[0-9a-f]{64}"$/u);

    const current200 = await h(linkRequest(seeded.capability, "/sync/link/current"));
    expect(current200.status).toBe(200);
    expect(current200.headers.get("cache-control")).toBe("private, no-cache");
    const currentEtag = current200.headers.get("etag")!;
    expect(currentEtag).toMatch(/^"[0-9a-f]{64}"$/u);

    const blob200 = await h(linkRequest(seeded.capability, blobPath));
    expect(blob200.status).toBe(200);
    expect(blob200.headers.get("cache-control")).toBe("private, no-cache");
    const blobEtag = blob200.headers.get("etag")!;
    expect(blobEtag).toBe(`"${seeded.sharedSha}"`);
    expect(await blob200.text()).toBe("# shared\n");

    // Both strong and weak If-None-Match match per RFC 9110 weak comparison.
    for (const [path, etag] of [
      ["/sync/link/share", shareEtag],
      ["/sync/link/current", currentEtag],
      [blobPath, blobEtag],
    ] as const) {
      for (const inm of [etag, `W/${etag}`]) {
        const res304 = await h(
          linkRequest(seeded.capability, path, { headers: { "if-none-match": inm } }),
        );
        expect(res304.status, `${path} ${inm}`).toBe(304);
        expect(res304.headers.get("etag")).toBe(etag);
        expect(res304.headers.get("cache-control")).toBe("private, no-cache");
        expect(await res304.text()).toBe("");
      }
    }

    // Access downgrade invalidates both /sync/link/share and /sync/link/current ETags.
    expect(
      (
        await h(
          request(
            OWNER,
            `/sync/shares/share-0/links/${seeded.grantId}/retune`,
            jsonBody({ workspaceId: WORKSPACE, access: "view", expectedDependentGrantIds: [] }),
          ),
        )
      ).status,
    ).toBe(200);
    const shareAfterDowngrade = await h(
      linkRequest(seeded.capability, "/sync/link/share", {
        headers: { "if-none-match": shareEtag },
      }),
    );
    expect(shareAfterDowngrade.status).toBe(200);
    const downgradedShareEtag = shareAfterDowngrade.headers.get("etag")!;
    expect(downgradedShareEtag).not.toBe(shareEtag);
    expect((await json(shareAfterDowngrade)).access).toBe("view");

    const currentAfterDowngrade = await h(
      linkRequest(seeded.capability, "/sync/link/current", {
        headers: { "if-none-match": currentEtag },
      }),
    );
    expect(currentAfterDowngrade.status).toBe(200);
    const downgradedCurrentEtag = currentAfterDowngrade.headers.get("etag")!;
    expect(downgradedCurrentEtag).not.toBe(currentEtag);
    expect((await json(currentAfterDowngrade)).access).toBe("view");

    // File edit changes /sync/link/current and /sync/link/share ETags.
    const editedBody = "# edited\n";
    const editedSha = await putBlob(h, editedBody);
    await appendMoments(h, [
      moment(3, "docs/shared.md", editedBody, 3_000, {
        objectId: "object-shared",
        beforePath: "docs/shared.md",
        beforeContent: "# shared\n",
      }),
    ]);
    const currentAfterEdit = await h(
      linkRequest(seeded.capability, "/sync/link/current", {
        headers: { "if-none-match": downgradedCurrentEtag },
      }),
    );
    expect(currentAfterEdit.status).toBe(200);
    const editedCurrentEtag = currentAfterEdit.headers.get("etag")!;
    expect(editedCurrentEtag).not.toBe(downgradedCurrentEtag);
    expect((await json(currentAfterEdit)).files).toEqual([
      expect.objectContaining({ blobSha256: editedSha }),
    ]);

    const shareAfterEdit = await h(
      linkRequest(seeded.capability, "/sync/link/share", {
        headers: { "if-none-match": downgradedShareEtag },
      }),
    );
    expect(shareAfterEdit.status).toBe(200);
    const editedShareEtag = shareAfterEdit.headers.get("etag")!;
    expect(editedShareEtag).not.toBe(downgradedShareEtag);

    // Revoking the share fails closed with 404 even when If-None-Match matches the latest ETag.
    expect(
      (
        await h(
          request(
            OWNER,
            "/sync/shares/share-0/revoke",
            jsonBody({
              grantId: seeded.grantId,
              workspaceId: WORKSPACE,
              expectedDependentGrantIds: [],
            }),
          ),
        )
      ).status,
    ).toBe(200);
    for (const [path, etag] of [
      ["/sync/link/share", editedShareEtag],
      ["/sync/link/current", editedCurrentEtag],
      [`/sync/link/blobs/${editedSha}`, `"${editedSha}"`],
    ] as const) {
      const revoked = await h(
        linkRequest(seeded.capability, path, { headers: { "if-none-match": etag } }),
      );
      expect(revoked.status, `revoked ${path}`).toBe(404);
    }
  });
});

describe("a link's visitor who already holds the file", () => {
  // Three stream chunks, so a download can stop partway.
  const PHOTO = "x".repeat(3 * 64 * 1024);
  const held = (sha: string, tag = `"${sha}"`) =>
    [`/sync/link/blobs/${sha}`, { headers: { "if-none-match": tag } }] as const;
  const usedUp = () => new LinkEgressRateLimiter(1, 0.000_001, 10);
  const status = async (response: Promise<Response>) => (await response).status;

  it("is told so with the download allowance used up, and nothing is read or charged", async () => {
    const storage = await newStorage();
    const h = handler(storage, {
      linkGrantEgressRateLimiter: new LinkEgressRateLimiter(PHOTO.length, 0.000_001, 10),
    });
    const { capability } = await seed(h);
    const sha = await putBlob(h, PHOTO);
    await appendMoments(h, [moment(3, "docs/photo.txt", PHOTO, 1_300)]);
    const blobReads = vi.spyOn(storage, "getBlob");
    const reopen = async () => {
      blobReads.mockClear();
      for (const tag of [`"${sha}"`, `W/"${sha}"`]) {
        const response = await h(linkRequest(capability, ...held(sha, tag)));
        expect(response.status).toBe(304);
        expect(response.headers.get("etag")).toBe(`"${sha}"`);
        expect(response.headers.get("cache-control")).toBe("private, no-cache");
      }
      expect(blobReads).not.toHaveBeenCalled();
    };
    const download = () => h(linkRequest(capability, `/sync/link/blobs/${sha}`));

    await reopen();
    // A download that stops gives back what it didn't send, and one that never started gives back everything.
    await (await download()).body!.cancel();
    const whole = await download();
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe(PHOTO);

    expect(await status(download())).toBe(429);
    await reopen();
    // Someone with another version still needs the bytes.
    expect(await status(h(linkRequest(capability, ...held(sha, `"${"0".repeat(64)}"`))))).toBe(429);
  });

  it("learns nothing about a file outside the share, or once the link is revoked", async () => {
    const storage = await newStorage();
    const h = handler(storage, { linkGrantEgressRateLimiter: usedUp() });
    const { capability, sharedSha, hiddenSha } = await seed(h);
    const missing = "0".repeat(64);
    const refused = async (sha: string) => {
      for (const tag of [`"${sha}"`, "*"])
        await capabilityRefusalBody(await h(linkRequest(capability, ...held(sha, tag))));
    };
    await refused(hiddenSha);
    await refused(missing);
    expect(await status(h(linkRequest(capability, ...held(sharedSha))))).toBe(304);

    // Revoked after the file was found and before the answer.
    const readShareTx = storage.readShareTx.bind(storage);
    vi.spyOn(storage, "readShareTx").mockImplementationOnce((read) => {
      const found = readShareTx(read);
      expect(storage.revokeShare("share-0", Date.now())).toBe(true);
      return found;
    });
    await refused(sharedSha);
  });

  it("gets no answer about a canvas layout before the file it is made from is read", async () => {
    const storage = await newStorage();
    const h = handler(storage);
    const canvas = newCanvas("Shop");
    const folder = `canvas-${canvas.id}`;
    const { capability } = await seed(h, "view", { paths: [folder] });
    const layout = print(canvas);
    await putBlob(h, layout);
    await appendMoments(h, [moment(3, `${folder}/canvas.dohc.json`, layout, 1_300)]);
    const { files } = await json(await h(linkRequest(capability, "/sync/link/current")));
    const [{ blobSha256 }] = files as [{ blobSha256: string }];
    const blobReads = vi.spyOn(storage, "getBlob");
    expect(await status(h(linkRequest(capability, ...held(blobSha256))))).toBe(304);
    expect(blobReads).toHaveBeenCalledOnce();
  });

  it("needs Edit for an earlier revision", async () => {
    const h = handler(await newStorage(), {
      publicEditRelease: { version: 1 },
      relayExchangeKey: EXCHANGE_KEY,
      namedBrowserSessionLimits: {
        maxSessions: 8,
        retentionMs: 60_000,
        maxPendingRequests: 4,
        maxRequestBytes: 8192,
        maxResponseBytes: 16384,
        timeoutMs: 1000,
      },
      linkGrantEgressRateLimiter: usedUp(),
    });
    const { capability, grantId, sharedSha } = await seed(h, "edit");
    const editedSha = await putBlob(h, "# edited\n");
    await appendMoments(h, [
      moment(3, "docs/shared.md", "# edited\n", 1_300, {
        objectId: "object-shared",
        beforePath: "docs/shared.md",
        beforeContent: "# shared\n",
      }),
    ]);
    expect(await status(h(linkRequest(capability, ...held(sharedSha))))).toBe(304);
    const retuned = await h(
      request(
        OWNER,
        `/sync/shares/share-0/links/${grantId}/retune`,
        jsonBody({ workspaceId: WORKSPACE, access: "view", expectedDependentGrantIds: [] }),
      ),
    );
    expect(retuned.status).toBe(200);
    for (const tag of [`"${sharedSha}"`, "*"])
      await capabilityRefusalBody(await h(linkRequest(capability, ...held(sharedSha, tag))));
    expect(await status(h(linkRequest(capability, ...held(editedSha))))).toBe(304);
  });

  it.each(["linkReadRateLimiter", "linkGrantReadRateLimiter"] as const)(
    "still counts against the request limit in %s",
    async (limiter) => {
      const h = handler(await newStorage(), {
        [limiter]: new TokenBucketLimiter(1, 0.000_001, 10),
      });
      const { capability, sharedSha } = await seed(h);
      expect(await status(h(linkRequest(capability, ...held(sharedSha))))).toBe(304);
      expect(await status(h(linkRequest(capability, ...held(sharedSha))))).toBe(429);
    },
  );
});
