import { createHash } from "node:crypto";
import { openedLocalState } from "../testing/preparedLocalState";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareAppCollectionPaths } from "@dohc/security-contract/app-collection-checks";
import { OwnerAppPublicationResult } from "@dohc/cli/app-publication";
import type { MomentWriteAuthor } from "@dohc/workspace-contracts/engine";
import { openAppSession } from "../testing/openAppSession";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { canAutoUpdateApp } from "./liveReloadPolicy";
import { compileClosedApp } from "./closedAppCompiler";
import { createLocalAppLaunchHost, LocalAppUnavailableError } from "./localAppLaunch";
import {
  LocalCollectionRefusal,
  type Envelope,
  type LocalCollectionEngine,
} from "./localCollectionApps";
import {
  createLocalDatasetHost,
  readLocalAppApproval,
  readLocalAppApprovals,
  type LocalDatasetHost,
} from "./localDatasetHost";
import { prepareLocalAppPublication } from "./ownerAppPublication";
import { unguardedCollections } from "../testing/collectionsHolder";

const compileFixture = createDatasetFixtureCompiler();
const schema =
  "version: 1\nfields:\n  name:\n    type: text\n  destination:\n    type: select\n    options: [Tokyo, Manila]\n  note:\n    type: text\n";
const person: MomentWriteAuthor = { kind: "human", humanId: "person-local" };
const roots: string[] = [],
  hosts: LocalDatasetHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const signal = () => new AbortController().signal;

function fakeEngine() {
  const versions = new Map<string, Map<string, string>>([
    ["main", new Map([["trip/responses/collection.yaml", schema]])],
  ]);
  const moments = new Map<
    string,
    {
      workspaceId: string;
      versionId: string;
      objectId: string;
      path: string;
      operation: string;
      text: string;
    }
  >();
  // down: nothing answers. writeDown: writes fail before committing. failAfterCommit: the next write commits, then its answer is lost.
  // afterCommit: runs once a write commits, before the engine answers.
  const state = {
    active: "main",
    down: false,
    writeDown: false,
    failAfterCommit: false,
    afterCommit: null as (() => void) | null,
    writes: [] as Envelope[],
  };
  const check = () => {
    if (state.down) throw new Error("The engine stopped.");
  };
  const api: LocalCollectionEngine = {
    async listFiles({ versionId, folder, afterPath, limit }) {
      check();
      const paths = [...versions.get(versionId)!.keys()]
        .filter(
          (path) =>
            path.startsWith(folder + "/") &&
            (afterPath === undefined || compareAppCollectionPaths(path, afterPath) > 0),
        )
        .sort(compareAppCollectionPaths);
      return {
        files: paths.slice(0, limit).map((path) => ({
          path,
          contentKind: "text",
          byteLength: Buffer.byteLength(versions.get(versionId)!.get(path)!),
          sha256: versions.get(versionId)!.get(path)!,
          latestMomentId: path,
        })),
        more: paths.length > limit,
      };
    },
    async readText({ versionId, path }) {
      check();
      return versions.get(versionId)?.get(path) ?? null;
    },
    async create(envelope) {
      check();
      if (state.writeDown) throw new Error("The engine connection closed.");
      state.writes.push(structuredClone(envelope));
      const prior = moments.get(envelope.momentId);
      if (prior) return { objectId: prior.objectId, momentId: envelope.momentId };
      if (envelope.versionId !== state.active)
        throw new LocalCollectionRefusal("The saved version is no longer active.");
      const files = versions.get(envelope.versionId)!;
      if (files.has(envelope.path))
        throw new LocalCollectionRefusal(`File already exists: ${envelope.path}`);
      files.set(envelope.path, envelope.text);
      moments.set(envelope.momentId, {
        workspaceId: "w",
        versionId: envelope.versionId,
        objectId: `object-${moments.size}`,
        path: envelope.path,
        operation: "write",
        text: envelope.text,
      });
      state.afterCommit?.();
      if (state.failAfterCommit) {
        state.failAfterCommit = false;
        throw new Error("The engine connection closed.");
      }
      return { objectId: moments.get(envelope.momentId)!.objectId, momentId: envelope.momentId };
    },
    async moment(momentId) {
      check();
      return moments.get(momentId) ?? null;
    },
  };
  return {
    api,
    state,
    moments,
    files: () => versions.get(state.active)!,
  };
}
async function fixture(options: { readFields?: string[] } = {}) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "dohc-collection-app-"));
  roots.push(workspaceRoot);
  const engine = fakeEngine();
  const open = async () => {
    // Workers and exports live in .dohc/local, which an engine open prepares.
    await openedLocalState({ workspaceId: "w", rootPath: workspaceRoot });
    const host = await createLocalDatasetHost({
      holder: unguardedCollections,
      localPersonId: () => "person-local",
      workspaceId: "w",
      workspaceRoot,
      capacityBytes: 1024 * 1024,
      compile: compileFixture,
      collectionEngine: () => {
        if (engine.state.down) throw new Error("The engine is not running.");
        return engine.api;
      },
      collectionAuthor: async () => person,
    });
    hosts.push(host);
    return host;
  };
  const host = await open();
  const sources = new Map<string, string>([
    ["trip/main.ts", "document.body.textContent = 'Trip';"],
    ["trip/responses/collection.yaml", schema],
  ]);
  const collectionApp = () => {
    sources.set(
      "trip/app.publish.json",
      JSON.stringify({
        version: 1,
        entryPath: "main.ts",
        inputs: ["main.ts"],
        packageMap: {},
        collection: {
          kind: "collection-create",
          collectionPath: "responses",
          allowedFields: ["destination", "name"],
          requiredFields: ["destination"],
          readFields: options.readFields ?? ["destination", "name"],
        },
      }),
    );
    return prepareLocalAppPublication(
      { workspaceId: "w", appRoot: "trip", versionId: "main" },
      {
        deferredWrites: [],
        adapter: sourceCaptureAdapter(sources),
        compile: compileClosedApp,
        signal: signal(),
        assertCurrent() {},
      },
    );
  };
  const unconnectedApp = (workSummary = false) => {
    sources.set(
      "trip/app.publish.json",
      JSON.stringify({
        version: 1,
        entryPath: "main.ts",
        inputs: ["main.ts"],
        packageMap: {},
        ...(workSummary ? { workSummary: true } : {}),
      }),
    );
    return prepareLocalAppPublication(
      { workspaceId: "w", appRoot: "trip", versionId: "main" },
      {
        deferredWrites: [],
        adapter: sourceCaptureAdapter(sources),
        compile: compileClosedApp,
        signal: signal(),
        assertCurrent() {},
      },
    );
  };
  const prepared = await collectionApp();
  const published = await host.apps.activate(prepared, signal(), { window: true });
  const create = (
    fields: Record<string, unknown>,
    idempotencyKey = "response-1",
    target = host,
    revision = published.authorityRevision,
  ) =>
    target.apps.request(published.publicationId, "create", {
      authorityRevision: revision,
      idempotencyKey,
      fields,
    }) as Promise<{
      kind: "accepted";
      acceptanceId: string;
      objectId: string;
      path: string;
      momentId: string;
      acceptedAtMs: number;
    }>;
  const list = (
    input: { limit: number; afterPath?: string } = { limit: 50 },
    target = host,
    revision = published.authorityRevision,
  ) =>
    target.apps.request(published.publicationId, "list", {
      authorityRevision: revision,
      ...input,
    }) as Promise<{
      records: Array<{ path: string; recordId: string | null; fields: Record<string, unknown> }>;
      nextPath: string | null;
    }>;
  const inspect = <T>(work: (db: DatabaseSync) => T) => {
    const db = new DatabaseSync(join(workspaceRoot, ".dohc/local/datasets/state.sqlite"));
    try {
      return work(db);
    } finally {
      db.close();
    }
  };
  return {
    host,
    engine,
    workspaceRoot,
    open,
    prepared,
    published,
    collectionApp,
    unconnectedApp,
    create,
    list,
    inspect,
    sources,
  };
}

describe("local document Collection apps", () => {
  it("pages records and scans file metadata past the same nested folder", async () => {
    const f = await fixture();
    const files = f.engine.files();
    const listFiles = vi.spyOn(f.engine.api, "listFiles");
    const first = "trip/responses/a.md",
      last = "trip/responses/b0.md";
    const text = "---\ndestination: Tokyo\nnote: private\n---\n";
    for (let i = 0; i < 500; i++) files.set(`trip/responses/0-${i}.txt`, "");
    files.set(first, text);
    files.set("trip/responses/b/nested.md", text);
    files.set(last, text);
    files.set("trip/responses/z/nested.md", text);
    const page = await f.list({ limit: 1 });
    expect(page).toEqual({
      records: [{ path: first, recordId: null, fields: { destination: "Tokyo" } }],
      nextPath: first,
    });
    expect(listFiles).toHaveBeenCalledTimes(2);
    listFiles.mockClear();
    expect(await f.list({ limit: 1, afterPath: first })).toMatchObject({
      records: [{ path: last }],
      nextPath: null,
    });
    expect(listFiles).toHaveBeenCalledTimes(1);
    listFiles.mockClear();
    const { publicationId, authorityRevision } = f.published;
    expect(await f.host.apps.collectionFiles(publicationId, authorityRevision)).toEqual(
      [first, last].map((path) => ({ path, latestMomentId: path, sha256: text })),
    );
    expect(listFiles).toHaveBeenCalledTimes(2);
  });

  it("seeks past only the trailing subtree of a shortened metadata page in byte order", async () => {
    const f = await fixture();
    const files = f.engine.files();
    const folder = "trip/responses";
    const records = ["a0.md", "folder0.md", "\uE000.md", "😀.MD"].map(
      (name) => `${folder}/${name}`,
    );
    for (const path of records) files.set(path, "");
    files.set(`${folder}/a/nested.md`, "");
    files.set(`${folder}/folder0`, "");
    for (let i = 0; i < 1_000; i++) files.set(`${folder}/folder/sub/${i}.md`, "");
    const list = f.engine.api.listFiles;
    // a/nested.md, a0.md, collection.yaml, then the first entry in folder/.
    const pages = vi
      .spyOn(f.engine.api, "listFiles")
      .mockImplementationOnce((input) => list({ ...input, limit: 4 }));
    const { publicationId, authorityRevision } = f.published;
    const found = await f.host.apps.collectionFiles(publicationId, authorityRevision);
    expect(found.map((file) => file.path)).toEqual(records);
    expect(pages.mock.calls.map(([input]) => input)).toEqual([
      { folder, versionId: "main", limit: 500 },
      { folder, versionId: "main", limit: 500, afterPath: `${folder}/folder0` },
    ]);
  });

  it("reads the first overflowing record but leaves later engine failures for the next page", async () => {
    const f = await fixture();
    const paths = Array.from({ length: 9 }, (_, i) => `trip/responses/${i + 1}.md`);
    const name = "é".repeat(4_075);
    for (const path of paths) f.engine.files().set(path, `---\nname: ${name}\n---\n`);
    const read = f.engine.api.readText;
    let dropped = paths[8];
    const reads: string[] = [];
    f.engine.api.readText = async (input) => {
      if (input.path.endsWith(".md")) reads.push(input.path);
      if (input.path === dropped) throw new Error("The engine connection closed.");
      return read(input);
    };
    expect(await f.list({ limit: 100 })).toEqual({
      records: paths.slice(0, 7).map((path) => ({ path, recordId: null, fields: { name } })),
      nextPath: paths[6],
    });
    expect(reads).toEqual(paths.slice(0, 8));
    await expect(f.list({ limit: 100, afterPath: paths[6]! })).rejects.toBeInstanceOf(
      LocalAppUnavailableError,
    );
    dropped = paths[7];
    await expect(f.list()).rejects.toBeInstanceOf(LocalAppUnavailableError);
  });

  it("advances past unreadable rows after an exact fit and resumes at the overflowing record", async () => {
    const f = await fixture();
    const files = f.engine.files();
    const records = Array.from({ length: 8 }, (_, i) => {
      const path = `trip/responses/${i}.md`;
      const record = { path, recordId: null, fields: { name: "" } };
      record.fields.name = "x".repeat(8_192 - Buffer.byteLength(JSON.stringify(record)));
      files.set(path, `---\nname: ${record.fields.name}\n---\n`);
      return record;
    });
    files.set("trip/responses/a.md", "malformed");
    files.set("trip/responses/b.md", "---\nnote: hidden\n---\n");
    files.set("trip/responses/c.md", "x".repeat(16_385));
    files.set("trip/responses/d.md", "---\nname: Sam\n---\n");
    const nextPath = "trip/responses/c.md";
    expect(await f.list({ limit: 10 })).toEqual({ records, nextPath: "trip/responses/b.md" });
    expect(await f.list()).toEqual({ records, nextPath });
    expect(await f.list({ limit: 1, afterPath: nextPath })).toEqual({
      records: [{ path: "trip/responses/d.md", recordId: null, fields: { name: "Sam" } }],
      nextPath: null,
    });
  });

  it("refuses reads without approved read fields, foreign actions, and stale authority", async () => {
    const f = await fixture({ readFields: [] });
    await expect(f.list()).rejects.toThrow(/cannot read/);
    await expect(
      f.host.apps.request(f.published.publicationId, "invoke", {
        authorityRevision: f.published.authorityRevision,
        operation: "submit",
        idempotencyKey: "k",
        input: {},
      }),
    ).rejects.toThrow(/not approved/);
    // Only a Dataset app runs as a share link's visitor.
    await expect(
      f.host.apps.request(
        f.published.publicationId,
        "list",
        { authorityRevision: f.published.authorityRevision, limit: 1 },
        undefined,
        false,
        { user: null },
      ),
    ).rejects.toThrow(/runs as a visitor/);
    await expect(
      f.host.apps.readBrowserFile(f.published.publicationId, {
        authorityRevision: f.published.authorityRevision,
        fileId: "f".repeat(16),
        operation: "x",
        input: {},
      }),
    ).rejects.toThrow(/cannot read/);
    await expect(f.list({ limit: 1 }, f.host, f.published.authorityRevision + 1)).rejects.toThrow(
      /approval changed/,
    );
  });

  it("keeps document forms on manual live reload from first open through later saves", async () => {
    const f = await fixture();
    for (const prepared of [await f.unconnectedApp(), await f.collectionApp()]) {
      const expected = prepared.candidate.capabilities.length === 0;
      await f.host.apps.activate(prepared, signal(), { window: true });
      const result = OwnerAppPublicationResult.parse({
        kind: "localListed",
        publications: f.host.apps.list("trip", "main"),
      });
      if (result.kind !== "localListed") throw Error("Expected a local app listing");
      expect(canAutoUpdateApp(result.publications.find((app) => app.active)!)).toBe(expected);
      expect(canAutoUpdateApp(prepared.candidate)).toBe(expected);
    }
  });

  it("reads back what was approved, with or without a list", async () => {
    const f = await fixture();
    for (const [prepared, targets] of [
      [await f.unconnectedApp(), []],
      [await f.collectionApp(), ["collection:trip/responses"]],
    ] as const) {
      await f.host.apps.activate(prepared, signal(), { window: true });
      expect(await readLocalAppApprovals(f.workspaceRoot)).toEqual([
        expect.objectContaining({
          appRoot: "trip",
          versionId: "main",
          sourceRevision: prepared.candidate.sourceRevision,
          targets,
        }),
      ]);
      expect(await readLocalAppApproval(f.workspaceRoot, "trip")).toMatchObject({
        candidate: prepared.candidate,
      });
      expect(await readLocalAppApproval(f.workspaceRoot, "elsewhere")).toBeNull();
    }
  }, 60_000);

  it("removes archived bundle files when their app version becomes active again", async () => {
    const f = await fixture();
    const { publicationId } = f.published;
    const archivedFiles = () =>
      f.inspect((db) =>
        db
          .prepare("SELECT path FROM local_app_history_artifacts WHERE publication_id=?")
          .all(publicationId),
      );
    await f.host.apps.activate(await f.unconnectedApp(), signal(), { window: true });
    expect(archivedFiles().length).toBeGreaterThan(0);
    const stored = f.host.apps.readHistory(publicationId)!;
    const restored = await f.host.apps.activate(
      stored.prepared,
      signal(),
      { window: true },
      stored.rootRevision,
    );
    expect(restored.publicationId).toBe(publicationId);
    expect(archivedFiles()).toEqual([]);
  });

  it("validates creates against the pinned schema and approved fields", async () => {
    const f = await fixture();
    for (const [index, fields] of [
      { name: "No destination" },
      { destination: "Paris" },
      { destination: "Tokyo", note: "unapproved" },
      { destination: "Tokyo", created_by: "forged" },
      { destination: "Tokyo", name: { nested: true } },
      { destination: ["Tokyo"] },
    ].entries()) {
      await expect(f.create(fields, `invalid-${index}`)).rejects.toThrow(/collection/i);
    }
    await expect(
      f.host.apps.request(f.published.publicationId, "create", {
        authorityRevision: f.published.authorityRevision,
        idempotencyKey: "k",
        fields: { destination: "Tokyo" },
        path: "elsewhere.md",
      }),
    ).rejects.toThrow(/Invalid collection request/);
    await expect(
      f.host.apps.request(f.published.publicationId, "create", {
        authorityRevision: f.published.authorityRevision,
        idempotencyKey: "k",
        fields: { destination: "Tokyo" },
        activated: true,
      }),
    ).rejects.toThrow(/Invalid collection request/);
    expect(f.engine.state.writes).toEqual([]);
    f.inspect((db) =>
      expect(db.prepare("SELECT count(*) AS n FROM local_collection_creates").get()!.n).toBe(0),
    );
  });

  it("keeps a reservation through an engine outage and completes it on restart without a second write", async () => {
    const f = await fixture();
    f.engine.state.failAfterCommit = true;
    await expect(f.create({ destination: "Tokyo" })).rejects.toBeInstanceOf(
      LocalAppUnavailableError,
    );
    expect(f.host.apps.list("trip", "main")[0]).toMatchObject({ pendingCreates: 1 });
    const createdAt = f.inspect((db) =>
      Number(db.prepare("SELECT created_at_ms FROM local_collection_creates").get()!.created_at_ms),
    );
    f.engine.state.down = true;
    await f.host.close();
    const restarted = await f.open();
    expect(restarted.apps.list("trip", "main")[0]).toMatchObject({ pendingCreates: 1 });
    f.engine.state.down = false;
    f.engine.state.writes.length = 0;
    restarted.apps.reconcile();
    await expect
      .poll(() => restarted.apps.list("trip", "main")[0])
      .toMatchObject({ pendingCreates: 0 });
    expect(f.engine.state.writes).toEqual([]);
    const receipt = await f.create({ destination: "Tokyo" }, "response-1", restarted);
    expect(receipt).toMatchObject({ acceptedAtMs: createdAt, objectId: "object-0" });
    expect([...f.engine.files().keys()].filter((path) => path.endsWith(".md"))).toEqual([
      receipt.path,
    ]);
  });

  it("reports an unconfirmed withdrawal while the engine is down and confirms it at the same revision later", async () => {
    const f = await fixture();
    f.engine.state.writeDown = true;
    await expect(f.create({ destination: "Tokyo" })).rejects.toBeInstanceOf(
      LocalAppUnavailableError,
    );
    f.engine.state.down = true;
    const unconfirmed = await f.host.apps.withdraw(
      f.published.publicationId,
      f.published.authorityRevision,
    );
    expect(unconfirmed).toEqual({
      kind: "withdrawalUnconfirmed",
      publicationId: f.published.publicationId,
      authorityRevision: f.published.authorityRevision + 1,
      unresolvedCreates: 1,
    });
    await expect(
      f.host.apps.withdraw(f.published.publicationId, f.published.authorityRevision),
    ).rejects.toThrow(/approval changed/);
    expect(
      await f.host.apps.withdraw(f.published.publicationId, unconfirmed.authorityRevision),
    ).toMatchObject({
      kind: "withdrawalUnconfirmed",
      authorityRevision: unconfirmed.authorityRevision,
    });
    expect(f.host.apps.list("trip", "main")[0]).toMatchObject({
      approved: false,
      pendingCreates: 1,
      authorityRevision: unconfirmed.authorityRevision,
    });
    await f.host.close();
    const restarted = await f.open();
    expect(restarted.apps.list("trip", "main")[0]).toMatchObject({ pendingCreates: 1 });
    f.engine.state.down = false;
    f.engine.state.writeDown = false;
    restarted.apps.reconcile();
    await expect
      .poll(() => restarted.apps.list("trip", "main")[0])
      .toMatchObject({ pendingCreates: 0 });
    expect(
      await restarted.apps.withdraw(f.published.publicationId, unconfirmed.authorityRevision),
    ).toEqual({
      kind: "withdrawn",
      publicationId: f.published.publicationId,
      authorityRevision: unconfirmed.authorityRevision,
    });
    f.inspect((db) =>
      expect(
        db.prepare("SELECT revision FROM local_app_roots WHERE app_root='trip'").get()!.revision,
      ).toBe(unconfirmed.authorityRevision),
    );
  });

  it("charges Collection storage outside Dataset usage, so an older build refuses the store", async () => {
    const f = await fixture();
    await f.create({ destination: "Tokyo" });
    await f.host.close();
    f.inspect((db) => {
      const budget = Number(db.prepare("SELECT bytes FROM local_dataset_budget").get()!.bytes);
      const datasets = Number(
        db.prepare("SELECT coalesce(sum(bytes),0) AS bytes FROM local_dataset_usage").get()!.bytes,
      );
      const collections = Number(
        db.prepare("SELECT bytes FROM local_collection_app_usage").get()!.bytes,
      );
      const stored = Number(
        db
          .prepare(
            "SELECT (SELECT sum(storage_bytes) FROM local_collection_apps)+(SELECT sum(storage_bytes) FROM local_collection_creates) AS bytes",
          )
          .get()!.bytes,
      );
      expect(collections).toBe(stored);
      expect(budget).toBe(datasets + collections);
      expect(budget).not.toBe(datasets);
    });
    const reopened = await f.open();
    expect(reopened.apps.list("trip", "main")[0]).toMatchObject({ active: true });
  });

  it("turns the work summary on at approval, preserves explicit off across updates, and ends it with the approval", async () => {
    const f = await fixture();
    // A committed approval stays approved when its work mark can't be stored.
    const markApp = vi.spyOn(f.host.workSummary, "markApp").mockImplementationOnce(() => {
      throw new Error("disk I/O error");
    });
    vi.spyOn(console, "warn").mockImplementationOnce(() => {});
    await f.host.apps.activate(await f.unconnectedApp(), signal(), { window: true });
    expect(markApp).toHaveBeenCalledWith(expect.any(Number), "person", "trip");
    expect(f.host.apps.list("trip", "main").find((value) => value.active)).toBeDefined();
    expect(() => f.host.apps.setWorkSummary("trip", true)).toThrow(/doesn't ask/);
    const prepared = await f.unconnectedApp(true);
    expect(prepared.candidate.workSummary).toBe(true);
    const app = await f.host.apps.activate(prepared, signal(), { window: true });
    const active = () => f.host.apps.list("trip", "main").find((value) => value.active);
    expect(active()?.workSummary).toEqual({ on: true });
    // A read admitted before a count records can't mark the new arrival seen with a cursor past it.
    const waiting = f.host.apps.workSummary(app.publicationId, app.authorityRevision);
    const [root] = f.host.workSummary.pending();
    const arrival = { kind: "page", by: "person", first: true } as const;
    expect(f.host.workSummary.record(root!, root!.day, root!.day, [arrival])).toBe(true);
    expect(waiting?.(100)).toEqual([{ id: 1, ...arrival }]);
    expect(f.host.apps.workSummary(app.publicationId, app.authorityRevision)?.(1)).toEqual([]);
    expect(f.host.apps.workSummary(app.publicationId, app.authorityRevision)?.(0)).toEqual([]);
    markApp.mockClear();
    expect(await f.host.apps.activate(prepared, signal(), { window: true })).toEqual(app);
    expect(markApp).not.toHaveBeenCalled();
    f.sources.set("trip/main.ts", "document.body.textContent = 'Trip, again';");
    const next = await f.host.apps.activate(await f.unconnectedApp(true), signal(), {
      window: true,
    });
    expect(next.publicationId).not.toBe(app.publicationId);
    expect(markApp).toHaveBeenCalledWith(expect.any(Number), "person", "trip");
    expect(active()?.workSummary).toEqual({ on: true });
    expect(() => f.host.apps.workSummary(app.publicationId, app.authorityRevision)).toThrow(
      /approval changed/,
    );
    // Explicitly turning work summary off persists across a subsequent update that keeps the key.
    f.host.apps.setWorkSummary("trip", false);
    expect(active()?.workSummary).toEqual({ on: false });
    expect(f.host.apps.workSummary(next.publicationId, next.authorityRevision)).toBeNull();
    f.sources.set("trip/main.ts", "document.body.textContent = 'Trip, stayed off';");
    const stayedOff = await f.host.apps.activate(await f.unconnectedApp(true), signal(), {
      window: true,
    });
    expect(active()?.workSummary).toEqual({ on: false });
    let ended = await f.host.apps.withdraw(stayedOff.publicationId, stayedOff.authorityRevision);
    if (ended.kind !== "withdrawn")
      ended = await f.host.apps.withdraw(stayedOff.publicationId, ended.authorityRevision);
    expect(f.host.workSummary.isOn("trip")).toBe(false);
    // A fresh approval after withdrawal turns work summary back on.
    const again = await f.host.apps.activate(await f.unconnectedApp(true), signal(), {
      window: true,
    });
    expect(active()?.publicationId).toBe(again.publicationId);
    expect(active()?.workSummary).toEqual({ on: true });
  });

  it("runs an app that reaches no workspace data on this device, refusing its every data request", async () => {
    const f = await fixture(),
      lifetime = new AbortController();
    const agent = { kind: "agent", label: "Builder", labelSource: "agent-declared" } as const;
    const prepared = await f.unconnectedApp();
    expect(prepared.candidate.capabilities).toEqual([]);
    const app = await f.host.apps.activate(prepared, signal(), { agent });
    expect(app.authorityRevision).toBeGreaterThan(f.published.authorityRevision);
    expect(() =>
      f.host.apps.assertBrowserPublication(
        f.published.publicationId,
        f.published.authorityRevision,
      ),
    ).toThrow(/approval changed/);
    const listed = f.host.apps.list("trip", "main");
    expect(listed).toEqual(
      expect.arrayContaining([
        {
          publicationId: app.publicationId,
          authorityRevision: app.authorityRevision,
          appRoot: "trip",
          sourceRevision: prepared.candidate.sourceRevision,
          approved: true,
          active: true,
          versionId: "main",
          // An agent opened it within what the person had given, so that stays theirs.
          accessApproval: { by: "person", atMs: expect.any(Number) },
        },
        expect.objectContaining({
          publicationId: f.published.publicationId,
          approved: false,
          active: false,
        }),
      ]),
    );
    expect(OwnerAppPublicationResult.parse({ kind: "localListed", publications: listed })).toEqual({
      kind: "localListed",
      publications: listed,
    });
    f.inspect((db) => {
      expect(
        db
          .prepare(
            "SELECT revision,active_kind,active_publication_id FROM local_app_roots WHERE app_root='trip'",
          )
          .get(),
      ).toEqual({
        revision: app.authorityRevision,
        active_kind: "unconnected",
        active_publication_id: app.publicationId,
      });
      const provenance = JSON.parse(
        String(
          db
            .prepare("SELECT provenance FROM local_app_approval_provenance WHERE publication_id=?")
            .get(app.publicationId)!.provenance,
        ),
      );
      expect(provenance).toEqual({
        agent,
        access: { window: true, agent: null, atMs: expect.any(Number) },
        committedCandidateDigest: createHash("sha256")
          .update(JSON.stringify(prepared.candidate))
          .digest("hex"),
        sourceRevision: prepared.candidate.sourceRevision,
        capabilities: [],
      });
    });
    for (const action of ["invoke", "upload", "attempt", "list", "create"] as const)
      await expect(
        f.host.apps.request(app.publicationId, action, {
          authorityRevision: app.authorityRevision,
        }),
      ).rejects.toThrow(/not approved for workspace data/);
    await expect(
      f.host.apps.readBrowserFile(app.publicationId, {
        authorityRevision: app.authorityRevision,
        fileId: "a".repeat(16),
        operation: "read",
        input: {},
      }),
    ).rejects.toThrow(/cannot read/);
    const launcher = await createLocalAppLaunchHost({
      backend: f.host.apps,
      lifetime: lifetime.signal,
    });
    try {
      const { post, proof, html } = await openAppSession(
        await launcher.launch(app.publicationId, signal()),
      );
      expect(html).toContain("Trip");
      const proven = (path: string, body: unknown) =>
        post(path, body, { "x-dohc-app-proof": proof });
      expect(
        (await proven("/backend", { id: "list", op: "collection.list", limit: 10 })).status,
      ).toBe(404);
      expect(
        (
          await proven("/backend", {
            id: "create",
            op: "collection.create",
            idempotencyKey: "trip-1",
            fields: { destination: "Manila" },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await proven("/backend", {
            id: "invoke",
            op: "backend.invoke",
            operation: "submit",
            idempotencyKey: "k",
            input: {},
          })
        ).status,
      ).toBe(404);
      expect(f.engine.state.writes).toEqual([]);
      expect((await proven("/resume", {})).status).toBe(200);
      const collection = await f.host.apps.activate(await f.collectionApp(), signal(), {
        window: true,
      });
      expect(
        await proven("/resume", {}).then(
          (response) => response.status === 200,
          () => false,
        ),
      ).toBe(false);
      expect(() =>
        f.host.apps.assertBrowserPublication(app.publicationId, app.authorityRevision),
      ).toThrow(/approval changed/);
      expect(f.host.apps.list("trip", "main")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            publicationId: collection.publicationId,
            approved: true,
            active: true,
            collectionCapability: expect.objectContaining({ collectionPath: "trip/responses" }),
          }),
          expect.objectContaining({
            publicationId: app.publicationId,
            approved: false,
            active: false,
          }),
        ]),
      );
    } finally {
      lifetime.abort();
      await launcher.close();
    }
    const again = await f.host.apps.activate(await f.unconnectedApp(), signal(), { window: true });
    expect(again.publicationId).toBe(app.publicationId);
    expect(await f.host.apps.withdraw(again.publicationId, again.authorityRevision)).toEqual({
      kind: "withdrawn",
      publicationId: again.publicationId,
      authorityRevision: again.authorityRevision + 1,
    });
    expect(() => f.host.apps.browserPublication(again.publicationId)).toThrow(/approval changed/);
    await f.host.close();
    f.inspect((db) => {
      expect(
        db
          .prepare(
            "SELECT revision,active_kind,active_publication_id FROM local_app_roots WHERE app_root='trip'",
          )
          .get(),
      ).toEqual({
        revision: again.authorityRevision + 1,
        active_kind: null,
        active_publication_id: null,
      });
      const stored = Number(
        db
          .prepare(
            "SELECT coalesce((SELECT sum(storage_bytes) FROM local_collection_apps),0)+coalesce((SELECT sum(storage_bytes) FROM local_unconnected_apps),0)+coalesce((SELECT sum(storage_bytes) FROM local_collection_creates),0)+coalesce((SELECT sum(storage_bytes) FROM local_app_history),0) AS bytes",
          )
          .get()!.bytes,
      );
      expect(Number(db.prepare("SELECT bytes FROM local_collection_app_usage").get()!.bytes)).toBe(
        stored,
      );
      expect(db.prepare("SELECT count(*) AS n FROM local_unconnected_apps").get()!.n).toBe(1);
    });
    const reopened = await f.open();
    expect(reopened.apps.list("trip", "main")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          publicationId: app.publicationId,
          approved: false,
          active: false,
        }),
      ]),
    );
  });

  it("gives no receipt to a request whose approval ended or that was aborted, even once its write committed", async () => {
    const f = await fixture();
    f.engine.state.afterCommit = () => {
      f.engine.state.afterCommit = null;
      f.inspect((db) =>
        db.prepare("UPDATE local_app_roots SET revision=revision+1 WHERE app_root='trip'").run(),
      );
    };
    await expect(f.create({ destination: "Tokyo" })).rejects.toThrow(/approval changed/);
    expect(f.engine.moments.size).toBe(1);
    f.inspect((db) =>
      expect(
        db
          .prepare("SELECT json_extract(outcome,'$.kind') AS kind FROM local_collection_creates")
          .get()!.kind,
      ).toBe("accepted"),
    );
    const again = await f.host.apps.activate(f.prepared, signal(), { window: true });
    const receipt = await f.create(
      { destination: "Tokyo" },
      "aborted",
      f.host,
      again.authorityRevision,
    );
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      f.host.apps.request(
        f.published.publicationId,
        "create",
        {
          authorityRevision: again.authorityRevision,
          idempotencyKey: "aborted",
          fields: { destination: "Tokyo" },
        },
        aborted.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(
      await f.create({ destination: "Tokyo" }, "aborted", f.host, again.authorityRevision),
    ).toEqual(receipt);
  });
});
