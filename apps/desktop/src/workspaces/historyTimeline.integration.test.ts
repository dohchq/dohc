import { readDatasetHistoryHeads } from "@dohc/app-backend-runtime/dataset-history";
import { createHash } from "node:crypto";
import { serverHistorySources } from "./historyCollectionRemote";
import { type OwnerDatasetData } from "./remoteDataset";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { createDatasetJournal, type DatasetCursor } from "@dohc/app-backend-runtime/journal";
import { createDatasetHost } from "@dohc/app-backend-runtime/dataset-host";
import { createDatasetSupervisor } from "@dohc/app-backend-runtime/supervisor";
import { createCaptureLiveStores } from "./workspaceEngineCaptureLiveStore";
import { sharedViewHistory } from "./sharedViewHistory";
import { mockLiveSessions } from "../testing/liveEngineSessions";
import { createTestScratch } from "./testTemp";
import { deferred } from "../testing/deferred";
import { neutralHistoryPresentations } from "../testing/historyPageFixture";
import {
  ListHistoryResult,
  type ListHistoryPayload,
  type TimelineEntry,
} from "../ipc/bridgeContract";
import { createHistoryTimeline, type TimelineReads } from "./historyTimeline";

const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const sha = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});
const label = (row: TimelineEntry) =>
  row.kind === "file"
    ? row.moment.id
    : row.kind === "version"
      ? row.version.id
      : row.datasetId + ":" + row.change.revision;
async function fixture() {
  const root = await createTestScratch("history-merge-");
  const db = new DatabaseSync(":memory:");
  let transactions = 0;
  const transaction = <T>(work: () => T): T => {
    transactions++;
    db.exec("BEGIN");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const journal = createDatasetJournal({ db, transaction });
  const supervisor = await createDatasetSupervisor({ journal, directory: async () => root });
  cleanups.push(async () => {
    await supervisor.close();
    db.close();
  });
  const host = createDatasetHost({
    db,
    transaction,
    journal,
    supervisor,
    resolveAuthority(_caller: string, request) {
      if (request.workspaceId !== "workspace") throw Error("wrong workspace");
      return { principalKey: "owner", caller: { kind: "owner" as const, userId: "owner" } };
    },
  });
  const heads = new Map<string, DatasetCursor>();
  const initialize = (n: number) => {
    const datasetId = uuid(n),
      hash = sha(datasetId),
      scope = { workspaceId: "workspace", datasetId };
    const cursor = journal.initialize({
      scope,
      hostEpoch: "epoch",
      approvedRevisionHash: hash,
      source: "source",
      schemaSql: "schema",
      definitionJson: "{}",
      checkpoint: new Uint8Array([1]),
      authorize() {},
    });
    db.prepare("INSERT INTO dohc_dataset_catalog VALUES(?,?,?,?)").run(
      "workspace",
      datasetId,
      JSON.stringify({ definition: { name: "Collection " + n } }),
      "{}",
    );
    heads.set(datasetId, cursor);
    return datasetId;
  };
  const event = (datasetId: string, recordedAtMs: number) => {
    const expected = heads.get(datasetId)!,
      changeset = new Uint8Array([1]);
    const result = journal.commitOperation({
      expected,
      proposalId: "proposal-" + expected.revision,
      operation: "Add record",
      callerKey: sha("owner"),
      idempotencyKey: "request-" + expected.revision,
      payloadSha256: sha("payload"),
      resultJson: '{"private":"undo receipt"}',
      changeset,
      changesetSha256: sha(changeset),
      attachedFileIds: [],
      recordedAtMs,
      authorize() {},
    });
    if (result.kind !== "committed") throw new Error("Expected a new journal event");
    heads.set(datasetId, result.event.cursor);
  };
  let clock = 1;
  const sessions = mockLiveSessions(
    new VersionedLoopbackEngine(),
    undefined,
    undefined,
    (request) => {
      if (request.method === "versionedText.write")
        (request.params as Record<string, unknown>).nowMs = clock;
    },
  );
  const store = createCaptureLiveStores(
    { workspaceId: "workspace", rootPath: root, attachmentId: Symbol() },
    sessions,
  ).store;
  await store.ensureMainVersion({ workspaceId: "workspace" });
  const write = async (id: string, time: number, path = "notes.md") => {
    clock = time;
    return store.writeTextFile({
      workspaceId: "workspace",
      versionId: "main",
      path,
      text: id,
      momentId: id,
      metadata: { origin: "api" },
    });
  };
  const local: TimelineReads["local"] = (positions, limit) => {
    const pages = transaction(() =>
      readDatasetHistoryHeads(db, { workspaceId: "workspace", positions, limit }),
    );
    return {
      pages,
      sourceIds: pages.map((page) => page.datasetId),
      transferred: [],
      sourceCount: Number(
        db
          .prepare("SELECT count(*) AS count FROM dohc_dataset_catalog WHERE workspace_id=?")
          .get("workspace")?.count,
      ),
    };
  };
  const reads: TimelineReads = {
    scope: "test",
    signal: new AbortController().signal,
    assertCurrent() {},
    engine: sharedViewHistory(store, "workspace"),
    local,
    remote: async () => {
      throw new Error("unexpected remote");
    },
    names: {
      agent: () => undefined,
      person: () => undefined,
      automation: () => null,
      accountPerson: () => null,
      named: (a) => a.userId,
      presentations: neutralHistoryPresentations,
    },
  };
  const list = createHistoryTimeline();
  const page = async (input: Partial<ListHistoryPayload> = {}) => {
    const result = ListHistoryResult.parse(
      await list({ workspaceId: "workspace", ...input }, reads),
    );
    if (!("entries" in result)) throw new Error("Expected ready History");
    return result;
  };
  return {
    db,
    host,
    initialize,
    event,
    reads,
    page,
    write,
    transactions: () => transactions,
  };
}

it("merges file and Collection streams with deterministic equal-time order and one metadata transaction", async () => {
  const f = await fixture(),
    a = f.initialize(1),
    b = f.initialize(2);
  f.event(a, 400);
  f.event(a, 600);
  f.event(b, 600);
  await f.write("file", 500);
  const before = f.transactions(),
    prepare = vi.spyOn(f.db, "prepare");
  const first = await f.page({ limit: 4 });
  expect(first.entries.map(label)).toEqual([a + ":2", b + ":1", "file", a + ":1"]);
  expect(f.transactions() - before).toBe(2);
  expect(prepare.mock.calls.every(([sql]) => !String(sql).includes("e.result_json"))).toBe(true);
  expect(JSON.stringify(first)).not.toContain("undo receipt");
});

it("rejects a stale workspace reply after an asynchronous source returns", async () => {
  const f = await fixture(),
    entered = deferred<void>(),
    reply = deferred<Awaited<ReturnType<TimelineReads["remote"]>>>();
  f.reads.local = () => ({
    pages: [],
    transferred: [uuid(8)],
    sourceIds: [uuid(8)],
    sourceCount: 1,
  });
  f.reads.remote = async () => {
    entered.resolve();
    return reply.promise;
  };
  let current = true;
  f.reads.assertCurrent = () => {
    if (!current) throw new Error("workspace changed");
  };
  const pending = expect(f.page()).rejects.toThrow("workspace changed");
  await entered.promise;
  current = false;
  reply.resolve({
    datasetId: uuid(8),
    headRevision: 0,
    lineage: sha("remote"),
    entries: [],
    nextBeforeRevision: null,
  });
  await pending;
});

it("reads the Collections a server lists, on a computer that doesn't keep the workspace's own", async () => {
  const f = await fixture(),
    a = f.initialize(1),
    b = f.initialize(2);
  f.event(a, 400);
  f.event(b, 600);
  await f.write("file", 500);
  const described = (datasetId: string) => ({ datasetId }) as unknown as DatasetDescription;
  const list = vi.fn<OwnerDatasetData["list"]>(async ({ after }) =>
    after === undefined
      ? { datasets: [described(a)], nextCursor: a }
      : { datasets: [described(b)], nextCursor: null },
  );
  let current = true;
  f.reads.local = serverHistorySources({ list }, () => {
    if (!current) throw new Error("workspace changed");
  });
  f.reads.remote = async (datasetId, before) =>
    f.host.history("owner", {
      workspaceId: "workspace",
      datasetId,
      beforeRevision: before,
      limit: 51,
      metadataOnly: true,
    });
  const first = await f.page({ limit: 2 });
  expect(first.entries.map(label)).toEqual([b + ":1", "file"]);
  expect(first).toMatchObject({ completeness: "complete", omittedSources: 0 });
  expect((await f.page({ cursor: first.nextCursor! })).entries.map(label)).toEqual([
    a + ":1",
    "main",
  ]);
  expect(list).toHaveBeenCalledTimes(2);
  list.mockRejectedValue(new Error("offline"));
  const files = await f.page();
  expect(files.entries.map(label)).toEqual(["file", "main"]);
  expect(files).toMatchObject({ completeness: "complete", unavailableSources: [] });
  current = false;
  await expect(f.page()).rejects.toThrow("workspace changed");
});

it("keeps an incoming move in History without offering to quote its previous folder", async () => {
  const { reads, page, write } = await fixture();
  await write("incoming", 12, "canvas-shop/Plan.md");
  const list = reads.engine.listMoments;
  reads.engine.listMoments = async (input) => {
    const result = await list(input);
    return {
      ...result,
      moments: result.moments.map((m) => ({
        ...m,
        operation: "rename" as const,
        beforePath: "elsewhere/Plan.md",
      })),
    };
  };
  const scoped = await page({ pathPrefix: "canvas-shop" });
  expect(scoped.entries).toMatchObject([
    { kind: "file", moment: { id: "incoming", fromOutsideFolder: true } },
  ]);
  expect(JSON.stringify(scoped.entries)).not.toContain("elsewhere");
});
