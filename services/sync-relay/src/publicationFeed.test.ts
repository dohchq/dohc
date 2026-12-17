import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import { PUBLICATION_FEED_KEY_HEADER } from "./publicationFeedRoutes";
import { startRelay } from "./relay";
import { openSyncRelayStorage, type SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";

const KEY = "publication-feed-test-key-".repeat(2);
const limits = { maxFiles: 10, maxMetadataBytes: 16_384, maxBundleBytes: 4096 };
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const script = Buffer.from("document.body.textContent='Trip poll';");
const style = Buffer.from("body { color: red }");
const link = { workspaceId: "w", shareId: "s", grantId: "g", generation: 1, ownerUserId: "owner" };

function candidate(root: string, revision = "1"): AppPublicationCandidate {
  const value = parseAppPublicationCandidate(
    {
      versionId: "main",
      appRoot: root,
      entryPath: `${root}/index.ts`,
      packageMap: {},
      sourceRevision: revision.repeat(64),
      sourceDigest: "2".repeat(64),
      dependencyLockDigest: "6".repeat(64),
      bundleDigest: "7".repeat(64),
      buildDigest: "8".repeat(64),
      compilerIdentity: {
        recipe: "closed-esbuild",
        version: "0.28.1",
        binarySha256: "3".repeat(64),
      },
      inputs: [{ path: `${root}/index.ts`, sha256: "4".repeat(64), byteLength: 20 }],
      dependencies: [`${root}/index.ts`],
      files: [
        {
          path: "bundle.js",
          sha256: digest(script),
          byteLength: script.byteLength,
          contentType: "text/javascript; charset=utf-8",
        },
        {
          path: "bundle.css",
          sha256: digest(style),
          byteLength: style.byteLength,
          contentType: "text/css; charset=utf-8",
        },
      ],
      capabilities: [],
    },
    limits,
  );
  const record = (domain: string, input: unknown) => digest(JSON.stringify([domain, input]));
  value.sourceDigest = record("dohc-app-source-v2", {
    entry: value.entryPath,
    files: value.inputs,
    packages: Object.entries(value.packageMap),
  });
  value.dependencyLockDigest = record("dohc-app-dependencies-v1", value.inputs);
  value.bundleDigest = record("dohc-app-bundle-v1", value.files);
  value.buildDigest = record("dohc-app-build-v1", {
    sourceDigest: value.sourceDigest,
    dependencyLockDigest: value.dependencyLockDigest,
    compiler: value.compilerIdentity,
    bundleDigest: value.bundleDigest,
  });
  return value;
}
const publish = (
  storage: SyncRelayStorage,
  owner: object,
  root: string,
  nowMs: number,
  revision?: string,
) =>
  storage.publishAppPublication({
    ...(owner as typeof link),
    // An Owner Publication names the version it replaces on the owner's phones.
    ...("shareId" in owner ? {} : { expectedCurrentPublicationId: null }),
    candidate: candidate(root, revision),
    limits,
    nowMs,
    blobs: [
      { sha256: digest(script), bytes: script },
      { sha256: digest(style), bytes: style },
    ],
  });

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function seededStorage() {
  const directory = mkdtempSync(join(tmpdir(), "publication-feed-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "relay.sqlite");
  const storage = openSyncRelayStorage(path, { blobGraceMs: 0 });
  cleanups.push(() => {
    if (!closed) storage.close();
  });
  let closed = false;
  storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
  storage.createShare({
    share: {
      shareId: "s",
      workspaceId: "w",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: ["app", "poll", "own"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId: "g",
      shareId: "s",
      principalKind: "user",
      principalUserId: "reader",
      principalEmail: null,
      access: "view",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  const raw = (storage as StorageContext).db;
  // An anyone-with-the-link grant, as the link enrollment leaves it.
  raw
    .prepare(
      "UPDATE sync_relay_share_grants SET principal_kind='link', principal_user_id=NULL WHERE grant_id='g'",
    )
    .run();
  return {
    storage,
    path,
    raw,
    close() {
      closed = true;
      storage.close();
    },
  };
}

async function relayFor(storage: SyncRelayStorage, publicationFeedKey?: string) {
  const relay = await startRelay({
    storage,
    accounts: { actor: () => Promise.reject(new Error("This test signs no one in.")) },
    ...(publicationFeedKey ? { publicationFeedKey } : {}),
  });
  cleanups.push(() => relay.close());
  return (path: string, key: string | null = KEY) =>
    fetch(`${relay.url}${path}`, {
      headers: key === null ? {} : { [PUBLICATION_FEED_KEY_HEADER]: key },
    });
}

it("lists public link apps by a sequence that never skips a change, and nothing private", async () => {
  const { storage, raw } = seededStorage();
  const read = (publicationId: string) => ({
    workspaceId: "w",
    publicationId,
    ownerUserId: "owner",
  });
  // Two apps at the same millisecond still get their own place in the feed.
  const app = publish(storage, link, "app", 10);
  const poll = publish(storage, link, "poll", 10);
  // An app sent only to the owner's phones never reaches the feed.
  const own = publish(storage, { workspaceId: "w", ownerUserId: "owner" }, "own", 11);
  // Nor does a member's app, even one whose change the feed recorded before it became one.
  raw.exec(
    `INSERT INTO sync_relay_member_apps VALUES('${poll.publicationId}','w','reader','member','poll',5)`,
  );
  storage.withdrawAppPublication({ ...read(app.publicationId), expectedAuthorityRevision: 1 });
  storage.reactivateAppPublication({
    ...read(app.publicationId),
    limits,
    expectedAuthorityRevision: 2,
    nowMs: 20,
  });
  const app2 = publish(storage, link, "app", 30, "9");
  storage.disableAppPublication({
    publicationId: app2.publicationId,
    reason: "Malware",
    nowMs: 40,
  });
  storage.disableAppPublication({ publicationId: own.publicationId, reason: "Malware", nowMs: 41 });

  const ask = await relayFor(storage, KEY);
  const page = async (query: string) => {
    const response = await ask(`/internal/app-publications/changes${query}`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return (await response.json()) as {
      items: Record<string, unknown>[];
      nextAfter: number;
    };
  };
  const all = await page("");
  expect(all.items.map((item) => [item.seq, item.eventType, item.publicationId])).toEqual([
    [1, "published", app.publicationId],
    [3, "withdrawn", app.publicationId],
    [4, "reactivated", app.publicationId],
    [5, "published", app2.publicationId],
    [6, "withdrawn", app.publicationId],
    [7, "taken_down", app2.publicationId],
  ]);
  expect(all.nextAfter).toBe(7);
  expect(all.items[0]).toEqual({
    seq: 1,
    eventType: "published",
    occurredAtMs: 10,
    publicationId: app.publicationId,
    versionId: "main",
    entryPath: "app/index.ts",
    active: false,
    takenDown: false,
    files: [
      { path: "bundle.css", sha256: digest(style), byteLength: style.byteLength },
      { path: "bundle.js", sha256: digest(script), byteLength: script.byteLength },
    ],
  });
  expect(all.items.at(-1)).toMatchObject({ active: false, takenDown: true });
  const text = JSON.stringify(all);
  for (const secret of ["owner", '"w"', '"s"', '"g"', own.publicationId, poll.publicationId])
    expect(text).not.toContain(secret);

  const first = await page("?after=0&limit=3");
  expect(first.items.map((item) => item.seq)).toEqual([1, 3, 4]);
  const rest = await page(`?after=${first.nextAfter}&limit=100`);
  expect(rest.items.map((item) => item.seq)).toEqual([5, 6, 7]);
  expect(await page("?after=7")).toEqual({ ok: true, items: [], nextAfter: 7 });
  for (const query of [
    "?after=-1",
    "?after=x",
    "?limit=0",
    "?limit=101",
    "?after=99999999999999999",
  ])
    expect((await ask(`/internal/app-publications/changes${query}`)).status, query).toBe(400);
});

it("serves only the files a public app's manifest lists, and only with the key", async () => {
  const { storage, raw } = seededStorage();
  const app = publish(storage, link, "app", 10);
  const own = publish(storage, { workspaceId: "w", ownerUserId: "owner" }, "own", 11);
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
  const ask = await relayFor(storage, KEY);
  const file = (publicationId: string, sha256: string) =>
    `/internal/app-publications/${publicationId}/files/${sha256}`;

  const served = await ask(file(app.publicationId, digest(script)));
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("application/octet-stream");
  expect(served.headers.get("cache-control")).toBe("no-store");
  expect(Buffer.from(await served.arrayBuffer())).toEqual(script);

  const manifest = String(
    raw
      .prepare("SELECT manifest_sha256 FROM sync_relay_app_publications WHERE publication_id=?")
      .get(app.publicationId)!.manifest_sha256,
  );
  // A workspace blob the manifest doesn't list, an Owner Publication, and an unknown publication.
  for (const path of [
    file(app.publicationId, manifest),
    file(own.publicationId, digest(script)),
    file("f".repeat(64), digest(script)),
  ])
    expect((await ask(path)).status, path).toBe(404);
  raw.exec(
    `INSERT INTO sync_relay_member_apps VALUES('${app.publicationId}','w','reader','member','app',5)`,
  );
  expect((await ask(file(app.publicationId, digest(script)))).status).toBe(404);
  raw.exec(`DELETE FROM sync_relay_member_apps`);

  for (const key of [null, "", "wrong", KEY.slice(1)]) {
    expect((await ask(file(app.publicationId, digest(script)), key)).status).toBe(404);
    expect((await ask("/internal/app-publications/changes", key)).status).toBe(404);
  }
  const logged = lines.join("\n");
  expect(logged).toContain("GET /internal/app-publications/:publicationId/files/:sha256 200");
  expect(logged).toContain("GET /internal/app-publications/changes 404");
  for (const id of [app.publicationId, digest(script), manifest]) expect(logged).not.toContain(id);
});

it("answers 404 on every feed route while no key is set", async () => {
  const { storage } = seededStorage();
  const app = publish(storage, link, "app", 10);
  const ask = await relayFor(storage);
  expect((await ask("/internal/app-publications/changes")).status).toBe(404);
  expect(
    (await ask(`/internal/app-publications/${app.publicationId}/files/${digest(script)}`)).status,
  ).toBe(404);
});

it("lists the live public apps of a relay that published before the feed existed, once", () => {
  const { storage, raw, path, close } = seededStorage();
  const app = publish(storage, link, "app", 10);
  const withdrawn = publish(storage, link, "poll", 11);
  storage.withdrawAppPublication({
    workspaceId: "w",
    publicationId: withdrawn.publicationId,
    ownerUserId: "owner",
    expectedAuthorityRevision: 1,
  });
  publish(storage, { workspaceId: "w", ownerUserId: "owner" }, "own", 12);
  raw.exec(`DROP TABLE sync_relay_publication_events;
    DELETE FROM sync_relay_migrations WHERE migration_id='publication-feed-v1'`);
  close();
  const reopen = () => {
    const reopened = openSyncRelayStorage(path, { blobGraceMs: 0 });
    const rows = (reopened as StorageContext).db
      .prepare(
        "SELECT seq,publication_id,event_type,occurred_at_ms FROM sync_relay_publication_events",
      )
      .all();
    reopened.close();
    return rows;
  };
  const backfilled = [
    { seq: 1, publication_id: app.publicationId, event_type: "published", occurred_at_ms: 10 },
  ];
  expect(reopen()).toEqual(backfilled);
  expect(reopen()).toEqual(backfilled);
});

it("excludes named-reader share grants from changes, files, and backfill, and records move withdrawals", async () => {
  const { storage, raw, path, close } = seededStorage();
  storage.createShare({
    share: {
      shareId: "s-named",
      workspaceId: "w",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: ["private-app"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId: "g-named",
      shareId: "s-named",
      principalKind: "user",
      principalUserId: "reader",
      principalEmail: null,
      access: "view",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  const named = publish(
    storage,
    {
      workspaceId: "w",
      shareId: "s-named",
      grantId: "g-named",
      generation: 1,
      ownerUserId: "owner",
    },
    "private-app",
    10,
  );
  const moved = publish(storage, link, "app", 15);
  storage.moveSharePath(
    "s",
    "owner",
    "app",
    "moved-app",
    JSON.stringify({ paths: ["app", "poll", "own"], versionId: null }),
    new Map(),
    25,
  );

  const ask = await relayFor(storage, KEY);
  const feed = (await (await ask("/internal/app-publications/changes")).json()) as {
    items: Array<{ seq: number; eventType: string; occurredAtMs: number; publicationId: string }>;
    nextAfter: number;
  };
  expect(feed.items.map((item) => [item.eventType, item.occurredAtMs, item.publicationId])).toEqual(
    [
      ["published", 15, moved.publicationId],
      ["withdrawn", 25, moved.publicationId],
    ],
  );
  expect(
    (await ask(`/internal/app-publications/${named.publicationId}/files/${digest(script)}`)).status,
  ).toBe(404);

  // Re-run backfill migration and confirm named-reader publication is never seeded.
  raw.exec(`DROP TABLE sync_relay_publication_events;
    DELETE FROM sync_relay_migrations WHERE migration_id='publication-feed-v1'`);
  close();
  const reopened = openSyncRelayStorage(path, { blobGraceMs: 0 });
  cleanups.push(() => reopened.close());
  const rows = (reopened as StorageContext).db
    .prepare("SELECT publication_id FROM sync_relay_publication_events")
    .all();
  expect(rows).toEqual([]);
});
