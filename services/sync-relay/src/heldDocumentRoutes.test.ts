import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DRAIN_TIMEOUT_HEADER } from "@dohc/service-http";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { fixture as ticketFixture, scope } from "./liveTickets.test-helper";
import { createSyncRelayHandler } from "./server";
import {
  releasedLineageBindingDigest,
  type ReleasedLineageBinding,
} from "@dohc/workspace-engine-client/relay-wire";
import {
  MAX_HELD_BODY_BYTES,
  withStreamedContributions,
  type HeldDocumentHost,
  type HeldDocumentInspection,
  type HeldDocumentsPage,
  type StreamedBlob,
} from "./heldDocumentRoutes";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const binding: ReleasedLineageBinding = {
  version: 3,
  workspaceId: scope.workspaceId,
  mainVersionId: "main",
  objectId: "object-1",
  lineageClaimId: "a".repeat(64),
  currentPath: "docs/a.md",
  restoreGeneration: 0,
  incoming: {
    relayNamespace: "relay",
    replicationEpoch: "epoch",
    streamIdentity: "stream",
    originId: "desktop",
    originSeq: 1,
    relaySeq: 3,
  },
  headDigest: "b".repeat(64),
  tails: [
    {
      namespace: "relay",
      activationId: "activation",
      release: { path: "docs/a.md", restoreGeneration: 0 },
      unproven: { count: 1, digest: "c".repeat(64) },
    },
  ],
};
const held: HeldDocumentsPage["documents"][number] = {
  objectId: binding.objectId,
  path: binding.currentPath!,
  bindingDigest: releasedLineageBindingDigest(binding),
  continuation: "frozen",
  bindingStale: false,
};
const page: HeldDocumentsPage = { documents: [held], hasMore: false };
const inspection: HeldDocumentInspection = {
  ...held,
  status: "stale",
  preservation: null,
  resolution: null,
};
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const blob = (
  bytes: Uint8Array,
  announced: { sha256?: string; totalBytes?: number } = {},
): StreamedBlob => ({ bytes, sha256: sha256(bytes), totalBytes: bytes.length, ...announced });
// Preserved text past the engine's in-band limit, as the session host answers it whole.
const markdown = "# Plan\n\n" + "Kept paragraph with ünïcode.\n\n".repeat(4096);
const contributions = Buffer.from(
  JSON.stringify({ binding, coveredContributions: [], mergedContributionIds: [], version: 1 }),
);
const preserved: HeldDocumentInspection = {
  ...held,
  status: "current",
  resolution: null,
  preservation: {
    status: "complete",
    reasons: [],
    mergedContributions: { count: 0, digest: "e".repeat(64) },
    contributionsSha256: sha256(contributions),
    contributionsByteLength: contributions.length,
    contributionsTooLarge: false,
    markdown,
    markdownSha256: sha256(markdown),
    markdownByteLength: Buffer.byteLength(markdown),
    inbandLimitBytes: 48 * 1024,
  },
};
const markdownPath =
  `${scope.workspaceId}/held-documents/${held.objectId}/markdown` +
  `?bindingDigest=${held.bindingDigest}&sha256=${sha256(markdown)}`;
const contributionsPath =
  `${scope.workspaceId}/held-documents/${held.objectId}/contributions` +
  `?bindingDigest=${held.bindingDigest}&sha256=${sha256(contributions)}`;

const accounts: Record<string, string> = {
  "Bearer owner": "owner-1",
  "Bearer editor": scope.userId,
  "Bearer viewer": "viewer-1",
  "Bearer stranger": "owner-2",
  "Bearer third": "owner-3",
};

async function relay(host: HeldDocumentHost | undefined) {
  const f = await ticketFixture();
  cleanups.push(f.close);
  f.raw
    .prepare(`INSERT INTO sync_relay_share_grants (grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
    VALUES ('view-1', ?, 'user', 'viewer-1', NULL, 'view', 1, 'active', 0, NULL, NULL)`)
    .run(scope.shareId);
  f.raw
    .prepare(
      "INSERT INTO sync_relay_workspaces (workspace_id, owner_user_id, created_at_ms) VALUES ('workspace-2', 'owner-2', 0)",
    )
    .run();
  const resolveActor = vi.fn(async (request: Request, workspaceId: string) => {
    const userId = accounts[request.headers.get("authorization") ?? ""];
    if (!userId) throw new UnauthorizedError();
    return { userId, workspaceId };
  });
  let current = host;
  const handler = createSyncRelayHandler({
    storage: f.storage,
    resolveActor,
    heldDocumentHost: () => current,
  });
  const get = (
    path: string,
    headers: Record<string, string> = { authorization: "Bearer owner" },
    method = "GET",
  ) => handler(new Request(`http://relay.test/sync/${path}`, { method, headers }));
  return {
    ...f,
    get,
    resolveActor,
    replaceHost(next: HeldDocumentHost | undefined) {
      current = next;
    },
  };
}

function fakeHost(
  overrides: Partial<HeldDocumentHost> = {},
): HeldDocumentHost & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    heldDocuments:
      overrides.heldDocuments ??
      (async (...args) => {
        calls.push(["list", ...args.slice(0, 2)]);
        return page;
      }),
    heldDocument:
      overrides.heldDocument ??
      (async (...args) => {
        calls.push(["one", ...args.slice(0, 3)]);
        return inspection;
      }),
    heldContributions:
      overrides.heldContributions ??
      (async (...args) => {
        calls.push(["contributions", ...args.slice(0, 2)]);
        return { inspected: inspection, contributions: null };
      }),
  };
}

function streaming(
  inspected: HeldDocumentInspection,
  asked: string[] = [],
): HeldDocumentHost["heldContributions"] {
  return async () => {
    asked.push("contributions");
    return withStreamedContributions(
      inspected,
      inspected.preservation ? blob(contributions) : undefined,
    );
  };
}

/** A host answering `inspected` as the session host does: text above the in-band limit only when asked for. */
function answering(
  inspected: HeldDocumentInspection,
  asked: boolean[] = [],
): HeldDocumentHost["heldDocument"] {
  return async (_workspaceId, _objectId, read) => {
    asked.push(read.markdown);
    const preservation = inspected.preservation;
    if (
      read.markdown ||
      preservation?.markdown == null ||
      preservation.markdownByteLength! <= preservation.inbandLimitBytes
    )
      return inspected;
    return { ...inspected, preservation: { ...preservation, markdown: null } };
  };
}

describe("held document routes", () => {
  it("answer the workspace's owner, and an agent with the owner's credential, from the host", async () => {
    const host = fakeHost(),
      f = await relay(host);
    const list = await f.get(`${scope.workspaceId}/held-documents?after=a&limit=2`);
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("private, no-store");
    expect(await list.json()).toEqual(page);
    const one = await f.get(`${scope.workspaceId}/held-documents/${held.objectId}`);
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual(inspection);
    expect(await (await f.get(`${scope.workspaceId}/held-documents`)).json()).toEqual(page);
    expect(host.calls).toEqual([
      ["list", scope.workspaceId, { afterObjectId: "a", limit: 2 }],
      ["one", scope.workspaceId, held.objectId, { markdown: false }],
      ["list", scope.workspaceId, { limit: 50 }],
    ]);
  });

  it.each([
    ["a named Edit recipient", { authorization: "Bearer editor" }, 404],
    ["another workspace's owner", { authorization: "Bearer stranger" }, 404],
    ["an ambient browser cookie", { authorization: "Bearer owner", cookie: "session=owner" }, 404],
  ])(
    "refuse %s as they refuse elsewhere, naming nothing, and never ask the host",
    async (_case, headers, status) => {
      const host = fakeHost(),
        f = await relay(host);
      for (const path of [
        `${scope.workspaceId}/held-documents`,
        `${scope.workspaceId}/held-documents/${held.objectId}`,
        markdownPath,
        contributionsPath,
      ]) {
        const refused = await f.get(path, headers);
        expect(refused.status).toBe(status);
        expect(JSON.stringify(await refused.json())).not.toContain(held.objectId);
      }
      expect(host.calls).toEqual([]);
    },
  );

  it("answer the contribution artifact whole from its own route, streaming only it there", async () => {
    const markdownAsked: boolean[] = [],
      contributionsAsked: string[] = [];
    const f = await relay(
      fakeHost({
        heldDocument: answering(preserved, markdownAsked),
        heldContributions: streaming(preserved, contributionsAsked),
      }),
    );
    const artifact = await f.get(contributionsPath);
    expect(artifact.status).toBe(200);
    expect(artifact.headers.get("content-type")).toBe("application/json");
    expect(artifact.headers.get("cache-control")).toBe("private, no-store");
    expect(artifact.headers.get("content-length")).toBe(String(contributions.length));
    expect(
      artifact.headers.has(DRAIN_TIMEOUT_HEADER),
      "a client that stops taking it loses it",
    ).toBe(true);
    expect(Buffer.from(await artifact.arrayBuffer())).toEqual(contributions);
    expect([markdownAsked, contributionsAsked]).toEqual([[], ["contributions"]]);
    const text = await f.get(markdownPath);
    expect(text.status).toBe(200);
    await text.arrayBuffer();
    expect((await f.get(`${scope.workspaceId}/held-documents/${held.objectId}`)).status).toBe(200);
    expect([markdownAsked, contributionsAsked]).toEqual([[true, false], ["contributions"]]);
  });
});

describe("streamed held document contributions", () => {
  it("refuses a stream that is missing or not the artifact the inspection names", () => {
    expect(() => withStreamedContributions(preserved, undefined)).toThrow();
    expect(() =>
      withStreamedContributions(preserved, blob(Buffer.concat([contributions, Buffer.from(" ")]))),
    ).toThrow();
    const swapped = Buffer.from(contributions);
    swapped[swapped.length - 2] = 0x21;
    expect(() => withStreamedContributions(preserved, blob(swapped))).toThrow();
  });
});

describe("held document read admission", () => {
  function owned(
    f: Awaited<ReturnType<typeof relay>>,
    ownerUserId: string,
    ...workspaceIds: string[]
  ) {
    for (const workspaceId of workspaceIds) {
      f.raw
        .prepare(
          "INSERT INTO sync_relay_workspaces (workspace_id, owner_user_id, created_at_ms) VALUES (?, ?, 0)",
        )
        .run(workspaceId, ownerUserId);
    }
    return workspaceIds.map((workspaceId) => `${workspaceId}/held-documents/${held.objectId}`);
  }

  it("answer an owner's held bodies past half the byte budget 429, after the ownership check, and admit another owner", async () => {
    // Two artifacts that fit the budget together, but not one owner's share of it.
    const large = Buffer.alloc(Math.floor(MAX_HELD_BODY_BYTES / 3));
    const asked: string[] = [];
    let answer!: () => void;
    const answering = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const f = await relay(
      fakeHost({
        heldContributions: async (workspaceId) => {
          asked.push(workspaceId);
          await answering;
          return { inspected: preserved, contributions: large };
        },
      }),
    );
    owned(f, "owner-1", "workspace-3", "workspace-4");
    const artifact = (workspaceId: string, authorization = "Bearer owner") =>
      f.get(
        `${workspaceId}/held-documents/${held.objectId}/contributions?bindingDigest=${held.bindingDigest}&sha256=${sha256(contributions)}`,
        { authorization },
      );
    // Both reads fit before the host answers; the second answered is refused on its actual bytes.
    const both = [artifact(scope.workspaceId), artifact("workspace-3")];
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    answer();
    const [answered, refused] = (await Promise.all(both)).sort((a, b) => a.status - b.status);
    expect([answered!.status, refused!.status]).toEqual([200, 429]);
    expect(await refused!.json()).toMatchObject({ code: "held_read_busy" });
    const early = await artifact("workspace-4");
    expect(early.status).toBe(429);
    expect(await early.json()).toMatchObject({ code: "held_read_busy" });
    expect(asked).toHaveLength(2);
    expect((await artifact("workspace-4", "Bearer editor")).status).toBe(404);
    const other = await artifact("workspace-2", "Bearer stranger");
    expect(other.status).toBe(200);
    await other.body!.cancel();
    expect((await answered!.arrayBuffer()).byteLength).toBe(large.length);
    const freed = await artifact("workspace-4");
    expect(freed.status).toBe(200);
    await freed.body!.cancel();
  });
});
