import { afterEach, expect, it, vi } from "vitest";
import { RECLAIM_MIN_HOLD_MS } from "./liveHostingLimits";
import {
  discoverServiceHostDocuments,
  serviceHostEnrollmentRefusals,
  serviceHostSharePaths,
} from "./serviceHostEnrollmentRoutes";
import type { StorageContext } from "./storage/context";
import { SERVICE_HOST_ENROLLMENTS } from "./storage/serviceHostEnrollment";
import { closeTestStorages, testStorage } from "./testing";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTestStorages();
});

const OWNER = "owner-1";
const FULL = "Service host enrollment capacity is full.";
const TOO_MANY = "This server supports up to 64 live documents.";
const pages = (count: number) =>
  Array.from({ length: count }, (_, n) => `docs/${String(n).padStart(4, "0")}.md`);

/** Homes whose `docs` folder is shared with one person at Edit. */
async function server() {
  const storage = await testStorage();
  const context = storage as StorageContext;
  const add = (workspaceId: string, paths: readonly string[]) =>
    context.tx(() => {
      const moment = context.db.prepare(
        `INSERT INTO sync_relay_object_moments(workspace_id,object_id,relay_seq,moment_id,version_id,path,blob_sha256,content_kind,byte_length,recorded_at_ms)
         VALUES (?,?,?,?,'main',?,?,'text',1,1)`,
      );
      const file = context.db.prepare(
        "INSERT INTO sync_relay_current_files VALUES (?,'main',?,?,'text',?)",
      );
      const log = context.db.prepare(
        `INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms)
         VALUES (?,?,0,'moment.append','{}',1)`,
      );
      for (const path of paths) {
        const seq = Number(log.run(workspaceId, `seed:${path}`).lastInsertRowid);
        moment.run(workspaceId, `object:${path}`, seq, `moment:${path}`, path, "b".repeat(64));
        file.run(workspaceId, path, "b".repeat(64), seq);
      }
    });
  const shareDocs = (workspaceId: string, shareId = `share-${workspaceId}`) =>
    context.tx(() => {
      context.db
        .prepare(
          "INSERT INTO sync_relay_shares(share_id,workspace_id,granter_user_id,selector_json,created_at_ms) VALUES (?,?,?,?,1)",
        )
        .run(shareId, workspaceId, OWNER, JSON.stringify({ versionId: null, paths: ["docs"] }));
      context.db
        .prepare(
          "INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,access,generation,status,created_at_ms) VALUES (?,?,'user','reader-1','edit',1,'active',1)",
        )
        .run(`grant-${shareId}`, shareId);
    });
  const home = (workspaceId: string, paths: readonly string[]) => {
    context.tx(() =>
      context.db
        .prepare(
          "INSERT INTO sync_relay_workspaces(workspace_id,owner_user_id,created_at_ms,replication_epoch,stream_identity) VALUES (?,?,1,'epoch','stream')",
        )
        .run(workspaceId, OWNER),
    );
    shareDocs(workspaceId);
    add(workspaceId, paths);
  };
  const live = (workspaceId: string) =>
    storage.listServiceHostEnrollments(workspaceId).map((row) => row.path);
  const search = () => {
    const refused: string[] = [];
    expect(
      discoverServiceHostDocuments(storage, (error) => refused.push(error.message)),
    ).toBeNull();
    return refused;
  };
  const stop = (workspaceId: string, path: string) =>
    storage.setServiceHostEnrollmentEnabled({
      workspaceId,
      path,
      ownerUserId: OWNER,
      enabled: false,
      retire: true,
      nowMs: Date.now(),
      guard() {},
    });
  const share = (workspaceId: string) => ({
    workspaceId,
    ownerUserId: OWNER,
    shareId: `share-${workspaceId}`,
    missingOnly: true,
  });
  return { storage, context, add, shareDocs, home, live, search, stop, share };
}

it("asks once for a home without room, still serves later homes, and fills a freed place on the next search", async () => {
  const f = await server();
  // A server hosts live pages of up to 16 homes.
  const homes = Array.from({ length: 16 }, (_, n) => `home-${String(n).padStart(2, "0")}`);
  for (const id of homes) f.home(id, ["docs/a.md"]);
  expect(f.search()).toEqual([]);

  f.home("home-05-new", pages(3));
  f.shareDocs("home-05-new", "share-home-05-second");
  f.add("home-15", ["docs/b.md"]);
  expect(f.search()).toEqual([FULL]);
  expect(f.live("home-05-new")).toEqual([]);
  expect(f.live("home-15")).toEqual(["docs/a.md", "docs/b.md"]);

  f.stop("home-00", "docs/a.md");
  expect(f.search()).toEqual([]);
  expect(f.live("home-05-new")).toEqual(pages(3));
});

it("fills all 64 places, then refuses each remaining home once", async () => {
  const f = await server();
  f.home("home-a", pages(40));
  f.home("home-b", pages(40));
  f.home("home-c", pages(5));
  expect(f.search()).toEqual([FULL, FULL]);
  expect([f.live("home-a"), f.live("home-b"), f.live("home-c")]).toEqual([
    pages(40),
    pages(24),
    [],
  ]);
  f.stop("home-a", pages(1)[0]!);
  expect(f.search()).toEqual([FULL, FULL]);
  expect(f.live("home-b")).toEqual(pages(25));
});

it("doesn't give a later home the place of a page that turns idle during the search", async () => {
  const f = await server();
  f.home("home-a", [...pages(63), "notes/own.md"]);
  expect(f.search()).toEqual([]);
  const opened = Date.now();
  f.storage.ensureOwnedLiveDocument({
    intent: "owner-open",
    workspaceId: "home-a",
    ownerUserId: OWNER,
    path: "notes/own.md",
    nowMs: opened,
    guard() {},
  });
  f.context.db.exec(`UPDATE ${SERVICE_HOST_ENROLLMENTS} SET state='live'`);
  f.home("home-b", ["docs/a.md", "docs/b.md"]);
  f.home("home-c", ["docs/a.md"]);

  // The owner's page turns idle after home-b was refused and before home-c is tried.
  let clock = opened + RECLAIM_MIN_HOLD_MS - 1;
  vi.spyOn(Date, "now").mockImplementation(() => clock++);
  expect(f.search()).toEqual([FULL, FULL]);
  expect([f.live("home-b"), f.live("home-c")]).toEqual([[], []]);

  clock = opened + RECLAIM_MIN_HOLD_MS + 1;
  expect(f.search()).toEqual([FULL, FULL]);
  expect([f.live("home-b"), f.live("home-c")]).toEqual([["docs/a.md"], []]);
});

it("keeps asking for a home's other pages after its storage quota refuses one", async () => {
  const f = await server();
  const long = `docs/a${"a".repeat(200)}.md`;
  f.home("home-a", [long, "docs/b.md"]);
  // Room for the short page's record, not the long one's. Both refusals carry `quota_exceeded`.
  f.context.tx(() =>
    f.context.db
      .prepare("UPDATE sync_relay_workspace_usage SET usage_bytes=? WHERE workspace_id='home-a'")
      .run(f.context.options.workspaceQuotaBytes - 300),
  );
  expect(f.search()).toEqual([expect.stringContaining("workspace storage quota exceeded")]);
  expect(f.live("home-a")).toEqual(["docs/b.md"]);
});

it("enrolls 64 pages that are not live yet, and refuses more without reading them all", async () => {
  const f = await server();
  f.home("home-a", pages(64));
  f.home("home-b", pages(400));
  expect(serviceHostSharePaths(f.storage, f.share("home-a"))).toEqual(pages(64));
  const kept = vi.spyOn(f.storage, "hasKeptServiceHostEnrollment");
  expect(() => serviceHostSharePaths(f.storage, f.share("home-b"))).toThrow(TOO_MANY);
  expect(kept).toHaveBeenCalledTimes(65);
  // The owner's list gives the same answer as the search.
  expect(serviceHostEnrollmentRefusals(f.storage, "home-a", OWNER).refusals).toEqual([]);
  expect(serviceHostEnrollmentRefusals(f.storage, "home-b", OWNER).refusals).toEqual([
    { shareId: "share-home-b", paths: ["docs"], code: "bad_request", message: TOO_MANY },
  ]);
  expect(f.search()).toEqual([TOO_MANY]);
  expect(f.live("home-a")).toEqual(pages(64));

  // One page more than fits is refused, however many are live already.
  f.add("home-a", pages(129).slice(64));
  expect(() => serviceHostSharePaths(f.storage, f.share("home-a"))).toThrow(TOO_MANY);
});

it("refuses a share of more than 5,000 files as too many files", async () => {
  const f = await server();
  f.home("home-a", pages(5_001));
  expect(() => serviceHostSharePaths(f.storage, f.share("home-a"))).toThrow(
    "This share has too many files for live editing.",
  );
});
