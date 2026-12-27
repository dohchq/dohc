import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { fixture, limits } from "../../../../services/sync-relay/src/datasetTestFixture";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { completeDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { parseDatasetDescription, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { compileDatasetOperations } from "@dohc/app-backend-runtime/dataset-compiler";
import type { DatasetReplicaSource } from "@dohc/app-backend-runtime/replica";
import { NothingSent } from "../ipc/changeAccount";
import type { OwnerDatasetData } from "./remoteDataset";
import { createOwnerDatasetCopy } from "./ownerDatasetCopy";
import { DatasetCopyOfflineError, DatasetCopyRefusedError } from "./remoteDatasetReplica";

// Set to make this computer's copy fail to write what the server sent, as a full disk does.
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("@dohc/app-backend-runtime/replica", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dohc/app-backend-runtime/replica")>();
  return {
    ...actual,
    createDatasetReplica: async (...args: Parameters<typeof actual.createDatasetReplica>) => {
      const replica = await actual.createDatasetReplica(...args);
      return Object.assign(Object.create(replica) as typeof replica, {
        catchUp: (...catchUp: Parameters<typeof replica.catchUp>) =>
          disk.full
            ? Promise.reject(
                Object.assign(new Error("ENOSPC: no space left on device, write"), {
                  code: "ENOSPC",
                }),
              )
            : replica.catchUp(...catchUp),
      });
    },
  };
});

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

it("persists real owner reads across restart, catches up, refuses offline writes, and keeps the copy when the server refuses it", async () => {
  const f = fixture(),
    directory = await mkdtemp(join(tmpdir(), "desktop-owner-copy-"));
  const host = await f.storage.createDatasetHost({
    publicEditRelease: undefined,
    directory: join(directory, "host"),
    blobDirectory: join(directory, "host", "blobs"),
    limits,
    compileOperations: compileDatasetOperations,
    onShutdownError(error) {
      throw error;
    },
  });
  const actor = { kind: "named" as const, workspaceId: "w", userId: "owner" },
    scope = { workspaceId: "w", datasetId: id(1) };
  const definition: DatasetDefinition = {
    formatVersion: 1,
    datasetId: id(1),
    name: "Entries",
    schemaPath: "schema.sql",
    operationsPath: "actions.js",
    tables: [
      {
        tableId: id(2),
        name: "Entries",
        sqlName: "entries",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(3),
            name: "ID",
            sqlColumn: "id",
            type: "number",
            required: true,
            unique: true,
          },
          {
            fieldId: id(4),
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(5),
        name: "add",
        label: "Add",
        kind: "create",
        tableId: id(2),
        access: "owner",
        readOnly: false,
        fieldIds: [id(4)],
      },
      {
        operationId: id(6),
        name: "read",
        label: "Read",
        kind: "read",
        tableId: id(2),
        access: "owner",
        readOnly: true,
        fieldIds: [id(4)],
      },
      {
        operationId: id(8),
        name: "count",
        label: "Count",
        kind: "action",
        tableId: id(2),
        access: "owner",
        readOnly: true,
        fieldIds: [],
        contract: {
          input: { object: { since: "number" } },
          output: { object: { entries: "string" } },
          checked: true,
        },
      },
    ],
  };
  const schemaSql = "CREATE TABLE entries(id INTEGER PRIMARY KEY,name TEXT NOT NULL);",
    operationSource =
      "globalThis.operations={add(ctx,input){ctx.db.execute('INSERT INTO entries(name) VALUES(?)',[input.name]);return null;},read(ctx){return ctx.db.query('SELECT * FROM entries ORDER BY id');},count(ctx){return ctx.db.query('SELECT count(*) AS entries FROM entries')[0];}};";
  const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });
  const heardChanges: Array<{ revision?: number }> = [];
  const options = {
    directory: join(directory, "copy"),
    scope,
    ownerKey: "owner",
    origin: "https://relay",
    assertOwner() {},
    onChanged: (change?: { revision?: number }) => {
      if (change) heardChanges.push(change);
      heard?.();
    },
  };
  // Settles when the copy next says what it shows changed.
  let heard: (() => void) | undefined;
  const changed = () =>
    new Promise<void>((resolve) => {
      heard = resolve;
    });
  await mkdir(options.directory);
  let copy = await createOwnerDatasetCopy(options),
    offline = false,
    denied = false,
    archived = false,
    held: Promise<void> | undefined;
  const blob = vi.fn(async (input: Parameters<DatasetReplicaSource["blob"]>[0]) =>
    host.replicaBlob(actor, { ...scope, ...input }),
  );
  const source: DatasetReplicaSource = {
    async capture() {
      await held;
      if (denied) throw new DatasetCopyRefusedError();
      if (offline) throw new DatasetCopyOfflineError("offline");
      // As the host refuses a copy of an archived Collection.
      if (archived) throw Error("archived");
      return host.replicaCapture(actor, scope);
    },
    async page(input) {
      return host.replicaPage(actor, { ...scope, ...input });
    },
    blob,
  };
  const pinned = { ...scope, revision: 1, revisionSha256: revision.revisionSha256 };
  const sent = vi.fn();
  let dropped = false;
  const invoke = vi.fn(
    async ({ after: _after, ...input }: Parameters<OwnerDatasetData["invoke"]>[0]) => {
      // As fetch fails when the connection never opens.
      if (offline)
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
        });
      sent();
      // As fetch fails when the connection drops after the request went out.
      if (dropped) throw new TypeError("fetch failed");
      return host.invoke(actor, { ...input, workspaceId: "w", access: { kind: "data" } });
    },
  );
  const invokeMany = vi.fn(
    async (input: Parameters<NonNullable<OwnerDatasetData["invokeMany"]>>[0]) =>
      host.invokeMany(actor, { ...input, workspaceId: "w" }),
  );
  const remote = {
    invoke,
    invokeMany,
    async approvedRules() {
      if (offline) throw new TypeError("fetch failed");
      return host.approvedArtifacts(actor, scope);
    },
    async describe() {
      if (denied) throw new Error("Workspace not found.");
      if (offline) throw new TypeError("fetch failed");
      return { ...host.describe(actor, scope), archived, ...(archived ? { operations: [] } : {}) };
    },
  } as unknown as OwnerDatasetData;
  const signal = new AbortController().signal;
  try {
    await host.activate(actor, { workspaceId: "w", revision, schemaSql, operationSource });
    await invoke({
      ...pinned,
      operationId: id(5),
      input: { name: "Mom" },
      idempotencyKey: "first",
    });
    expect((await copy.data(remote, source, signal).describe(id(1))).name).toBe("Entries");
    expect(blob).not.toHaveBeenCalled();
    archived = true;
    expect(await copy.data(remote, source, signal).inspect!(id(1))).toMatchObject({
      dataset: { archived: true },
    });
    expect(blob).not.toHaveBeenCalled();
    if (process.platform !== "win32") {
      const marker = join(options.directory, "archived.json");
      await copy.close();
      const writableByEveryUser = 0o666;
      await chmod(marker, writableByEveryUser);
      copy = await createOwnerDatasetCopy(options);
      offline = true;
      await expect(copy.data(remote, source, signal).inspect!(id(1))).rejects.toThrow(
        "dohc could not reach relay for this Collection. Check your connection, then try again.",
      );
      await chmod(marker, 0o600);
      offline = false;
    }
    await copy.close();
    copy = await createOwnerDatasetCopy(options);
    offline = true;
    // The copy shows what it kept at once, then finds the server out of reach.
    let found = changed();
    expect(await copy.data(remote, source, signal).inspect!(id(1))).toMatchObject({
      dataset: { archived: true },
    });
    await found;
    expect(await copy.data(remote, source, signal).inspect!(id(1))).toMatchObject({
      dataset: { archived: true },
      copy: { offline: true, host: "relay" },
    });
    await expect(
      copy
        .data(remote, source, signal)
        .invoke({ ...pinned, operationId: id(6), input: {}, idempotencyKey: "archived" }),
    ).rejects.toThrow(/archived/);
    offline = false;
    archived = false;
    found = changed();
    await copy.data(remote, source, signal).inspect!(id(1));
    await found;
    const inspect = await copy.data(remote, source, signal).inspect!(id(1));
    expect(inspect.copy?.offline).toBe(false);
    expect(() => parseDatasetDescription(inspect.dataset)).not.toThrow();
    expect(inspect.dataset.tables[0]!.fields.map((field) => field.fieldId)).toEqual([id(4)]);
    const { archived: _archived, ...authorityDescription } = await remote.describe(id(1));
    expect(inspect.dataset).toEqual(authorityDescription);
    expect(inspect.dataset.tables[0]!.fields[0]).not.toHaveProperty("sqlColumn");
    // The operations as a person approved them follow the records.
    await expect.poll(() => readdir(options.directory)).toContain("operations.source");
    // An older dohc's copy lacks them. dohc writes no action, so one still runs by name offline.
    await copy.close();
    await rm(join(options.directory, "operations.source"));
    copy = await createOwnerDatasetCopy(options);
    offline = true;
    const rulesFor = (operation: string) =>
      copy.data(remote, source, signal).approvedRules(id(1), { operation });
    expect((await rulesFor("count")).revision).toEqual(revision);
    await expect(rulesFor("read")).rejects.toThrow("could not reach relay");
    offline = false;
    found = changed();
    await copy.data(remote, source, signal).inspect!(id(1));
    await found;
    await expect.poll(() => readdir(options.directory)).toContain("operations.source");
    await copy.close();
    copy = await createOwnerDatasetCopy(options);
    offline = true;
    // A description read from the kept copy also goes to bring it up to date.
    found = changed();
    expect((await copy.data(remote, source, signal).describe(id(1))).name).toBe("Entries");
    await found;
    const offlineDescription = await copy.data(remote, source, signal).inspect!(id(1));
    expect(parseDatasetDescription(offlineDescription.dataset)).toEqual(inspect.dataset);
    expect(offlineDescription.copy).toMatchObject({ offline: true, host: "relay" });
    // A call by name finds its operation in the copy too, so it reads offline.
    expect(await copy.data(remote, source, signal).approvedRules(id(1))).toEqual({
      revision,
      schemaSql,
      operationSource,
    });
    const read = { ...pinned, operationId: id(6), input: {}, idempotencyKey: "read" };
    expect(await copy.data(remote, source, signal).invoke(read)).toMatchObject({
      result: [{ id: 1, name: "Mom" }],
      copy: { offline: true },
    });
    // The copy holds an action to its checked contract, as the server does.
    const count = (input: Record<string, number>) =>
      copy.data(remote, source, signal).invoke({ ...read, operationId: id(8), input });
    await expect(count({ sinse: 1 })).rejects.toThrow('It has no "sinse". count takes');
    await expect(count({ since: 1 })).rejects.toThrow('"entries" must be string.');
    await expect(
      copy.data(remote, source, signal).invoke({ ...read, operationId: id(5) }),
    ).rejects.toSatisfy(
      (error) =>
        error instanceof NothingSent &&
        error.message ===
          "dohc did not save this change. This Collection is read-only until relay is reachable.",
    );
    expect(sent).toHaveBeenCalledOnce();
    offline = false;
    // The server may have the change, so the words do not say it was not saved.
    dropped = true;
    await expect(
      copy
        .data(remote, source, signal)
        .invoke({ ...read, operationId: id(5), input: { name: "Maybe" } }),
    ).rejects.toThrow(
      "dohc could not reach relay for this Collection. Check your connection, then try again.",
    );
    dropped = false;
    await invoke({
      ...pinned,
      operationId: id(5),
      input: { name: "Friend" },
      idempotencyKey: "second",
    });
    // The copy shows what it kept until the server answers again.
    found = changed();
    expect(await copy.data(remote, source, signal).invoke(read)).toMatchObject({
      copy: { offline: true },
    });
    await found;
    expect(
      heardChanges.some((change) => typeof change.revision === "number" && change.revision >= 2),
    ).toBe(true);
    expect(await copy.data(remote, source, signal).invoke(read)).toMatchObject({
      result: [
        { id: 1, name: "Mom" },
        { id: 2, name: "Friend" },
      ],
      copy: { offline: false },
    });
    // A bulk save tells an open table once it is in, and the next read shows every record.
    found = changed();
    const batch = {
      ...pinned,
      operationId: id(5),
      rows: ["Bulk 1", "Bulk 2", "Bulk 3"].map((name) => ({
        input: { name },
        idempotencyKey: name,
      })),
    };
    expect(await copy.data(remote, source, signal).invokeMany!(batch)).toMatchObject({
      rows: [
        { kind: "saved", revision: 3 },
        { kind: "saved", revision: 4 },
        { kind: "saved", revision: 5 },
      ],
    });
    await found;
    expect(
      (
        (await copy.data(remote, source, signal).invoke(read)).result as Array<{ name: string }>
      ).map((row) => row.name),
    ).toEqual(["Mom", "Friend", "Bulk 1", "Bulk 2", "Bulk 3"]);
    await expect(
      copy.data(remote, source, signal).invokeMany!({ ...batch, operationId: id(6) }),
    ).rejects.toThrow("changes records");
    // Hold the first downloads while a read still sees the saved revision.
    const names = Array.from({ length: 10 }, (_, n) => `entry-${n}`);
    for (const name of names)
      await invoke({ ...pinned, operationId: id(5), input: { name }, idempotencyKey: name });
    const release = Promise.withResolvers<void>();
    let inFlight = 0,
      peak = 0;
    blob.mockImplementation(async (input) => {
      peak = Math.max(peak, ++inFlight);
      await release.promise;
      inFlight--;
      return host.replicaBlob(actor, { ...scope, ...input });
    });
    found = changed();
    copy.noteServerWrite(15);
    try {
      await expect.poll(() => inFlight).toBe(8);
      expect((await copy.data(remote, source, signal).invoke(read)).result).toHaveLength(5);
    } finally {
      release.resolve();
    }
    await found;
    expect(peak).toBe(8);
    expect((await copy.data(remote, source, signal).invoke(read)).result).toEqual(
      ["Mom", "Friend", "Bulk 1", "Bulk 2", "Bulk 3", ...names].map((name, index) => ({
        id: index + 1,
        name,
      })),
    );
    // A server that lost its storage answers like one that ended access, and this may be the
    // only copy left. It stays readable, says it isn't up to date and takes no change.
    const kept = {
      result: ["Mom", "Friend", "Bulk 1", "Bulk 2", "Bulk 3", ...names].map((name, index) => ({
        id: index + 1,
        name,
      })),
      copy: { offline: true, updateFailed: true },
    };
    const unsent = {
      key: id(7),
      kind: "edit" as const,
      record: { id: 1, key: "1" },
      operationId: id(5),
      values: {},
      baseVersion: 1,
      label: "Saved the edit",
      undo: false,
      order: 1,
    };
    await copy.saveOfflineWrites(id(2), { put: [unsent], remove: [] });
    denied = true;
    found = changed();
    await copy.data(remote, source, signal).invoke(read);
    await found;
    expect(await copy.data(remote, source, signal).invoke(read)).toMatchObject(kept);
    await expect(
      copy
        .data(remote, source, signal)
        .invoke({ ...pinned, operationId: id(5), input: { name: "No" }, idempotencyKey: "no" }),
    ).rejects.toThrow("read-only until dohc can update its copy on this device");
    expect(await copy.readOfflineWrites(id(2), signal)).toMatchObject([unsent]);
    await copy.close();
    copy = await createOwnerDatasetCopy({ ...options, slowMs: 100 });
    found = changed();
    await copy.data(remote, source, signal).invoke(read);
    await found;
    expect(await copy.data(remote, source, signal).invoke(read)).toMatchObject(kept);
    // A slow answer to the next try doesn't make the page take changes for this server again.
    const answer = Promise.withResolvers<void>();
    held = answer.promise;
    try {
      found = changed();
      await copy.data(remote, source, signal).invoke(read);
      await found;
      expect(await copy.data(remote, source, signal).invoke(read)).toMatchObject(kept);
      expect(await copy.readOfflineWrites(id(2), signal)).toMatchObject([unsent]);
      // The network drops before that answer, so the page hears it is offline, not refused.
      denied = false;
      offline = true;
      found = changed();
    } finally {
      answer.resolve();
    }
    await found;
    expect((await copy.data(remote, source, signal).inspect!(id(1))).copy).toEqual({
      offline: true,
      savedAtMs: expect.any(Number),
      host: "relay",
    });
    // The same copy goes on once the server has the Collection again.
    offline = false;
    found = changed();
    await copy.data(remote, source, signal).invoke(read);
    await found;
    expect(await copy.readOfflineWrites(id(2), signal)).toMatchObject([unsent]);
    expect(await copy.data(remote, source, signal).invoke(read)).toMatchObject({
      result: kept.result,
      copy: { offline: false },
    });
    // A call by name goes by the rules this copy has, and by the server's when it asks for those.
    await copy.close();
    copy = await createOwnerDatasetCopy(options);
    expect(await copy.data(remote, source, signal).approvedRules(id(1))).toEqual({
      revision,
      schemaSql,
      operationSource,
    });
    const renamed = structuredClone(definition);
    renamed.tables[0]!.name = "People";
    const next = describeDatasetRevision({
      definition: renamed,
      revision: 2,
      schemaSql,
      operationSource,
    });
    const change = await host.prepareMigration(actor, {
      workspaceId: "w",
      revision: next,
      schemaSql,
      operationSource,
      expected: (await host.replicaCapture(actor, scope)).head,
      migrationSql: "SELECT 1;",
    });
    await host.approveMigration(actor, {
      ...scope,
      candidateId: change.candidateId,
      checkpointSha256: change.checkpointSha256,
    });
    const rules = (options?: { current: boolean }) =>
      copy.data(remote, source, signal).approvedRules(id(1), options);
    const update = Promise.withResolvers<void>();
    held = update.promise;
    expect(await rules()).toMatchObject({ revision });
    // The update already running began before the rename, so the copy waits for the next one too.
    const asked = rules({ current: true });
    held = undefined;
    update.resolve();
    expect(await asked).toMatchObject({ revision: next });
    const latest = { ...read, revision: 2, revisionSha256: next.revisionSha256 };
    expect(await copy.data(remote, source, signal).invoke(latest)).toMatchObject({
      result: kept.result,
    });
    expect(await rules()).toMatchObject({ revision: next });
    archived = true;
    await vi.waitFor(() => expect(rules()).rejects.toThrow("This Collection is archived."));
    archived = false;
    await vi.waitFor(() => expect(rules()).resolves.toMatchObject({ revision: next }));
    // A server out of reach leaves the rules this copy has.
    offline = true;
    expect(await rules()).toMatchObject({ revision: next });
    await expect(rules({ current: true })).rejects.toThrow("dohc could not reach relay");
  } finally {
    await copy.close();
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
});

it.each(["status", "closing"])(
  "erases a cached Collection after confirmed %s and cannot reopen it offline",
  async (mode) => {
    const f = fixture(),
      directory = await mkdtemp(join(tmpdir(), "desktop-deleted-copy-"));
    const host = await f.storage.createDatasetHost({
      publicEditRelease: undefined,
      directory: join(directory, "host"),
      blobDirectory: join(directory, "host", "blobs"),
      limits,
      onShutdownError(error) {
        throw error;
      },
    });
    const actor = { kind: "named" as const, workspaceId: "w", userId: "owner" },
      scope = { workspaceId: "w", datasetId: id(1) };
    const definition: DatasetDefinition = {
      formatVersion: 1,
      datasetId: id(1),
      name: "Entries",
      schemaPath: "schema.sql",
      operationsPath: "actions.js",
      tables: [
        {
          tableId: id(2),
          name: "Entries",
          sqlName: "entries",
          primaryKey: "id",
          fields: [
            {
              fieldId: id(3),
              name: "ID",
              sqlColumn: "id",
              type: "number",
              required: true,
              unique: true,
            },
          ],
        },
      ],
      operations: [
        {
          operationId: id(5),
          name: "seed",
          label: "Seed",
          kind: "create",
          tableId: id(2),
          access: "owner",
          readOnly: false,
          fieldIds: [id(3)],
        },
        {
          operationId: id(6),
          name: "read",
          label: "Read",
          kind: "read",
          tableId: id(2),
          access: "owner",
          readOnly: true,
          fieldIds: [id(3)],
        },
      ],
    };
    const schemaSql = "CREATE TABLE entries(id INTEGER PRIMARY KEY);",
      operationSource =
        "globalThis.operations={seed(ctx){ctx.db.execute('INSERT INTO entries VALUES(1)');return null;},read(ctx){return ctx.db.query('SELECT id FROM entries');}};";
    const revision = describeDatasetRevision({
      definition,
      revision: 1,
      schemaSql,
      operationSource,
    });
    const options = {
      directory: join(directory, "copy"),
      scope,
      ownerKey: "owner",
      origin: "https://relay",
      assertOwner() {},
    };
    await mkdir(options.directory);
    let copy = await createOwnerDatasetCopy(options),
      offline = false,
      holdMutation = false;
    let updateSignal: AbortSignal | undefined;
    let mutationStarted!: () => void, releaseMutation!: () => void;
    const started = new Promise<void>((resolve) => {
        mutationStarted = resolve;
      }),
      release = new Promise<void>((resolve) => {
        releaseMutation = resolve;
      });
    let deletionStarted!: () => void, releaseDeletion!: () => void;
    const deleting = new Promise<void>((resolve) => {
        deletionStarted = resolve;
      }),
      releaseDelete = new Promise<void>((resolve) => {
        releaseDeletion = resolve;
      });
    const source: DatasetReplicaSource = {
      async capture(signal) {
        updateSignal = signal;
        if (offline) throw new DatasetCopyOfflineError("offline");
        return host.replicaCapture(actor, scope);
      },
      async page(input) {
        return host.replicaPage(actor, { ...scope, ...input });
      },
      async blob(input) {
        return host.replicaBlob(actor, { ...scope, ...input });
      },
    };
    const remote = {
      async approvedRules() {
        return host.approvedArtifacts(actor, scope);
      },
      async describe() {
        if (offline) throw new TypeError("fetch failed");
        return host.describe(actor, scope);
      },
      async invoke(input: Parameters<OwnerDatasetData["invoke"]>[0]) {
        if (holdMutation) {
          mutationStarted();
          await release;
          return { result: null, revision: 2, replayed: false };
        }
        return host.invoke(actor, { ...input, workspaceId: "w", access: { kind: "data" } });
      },
      async deleteDataset(input: Parameters<NonNullable<OwnerDatasetData["deleteDataset"]>>[0]) {
        if (mode === "closing") {
          deletionStarted();
          await releaseDelete;
        }
        return host.deleteDataset(actor, { ...input, workspaceId: "w" });
      },
      async deletionStatus() {
        return host.deletionStatus(actor, scope);
      },
    } as unknown as OwnerDatasetData;
    const signal = new AbortController().signal,
      pinned = { ...scope, revision: 1, revisionSha256: revision.revisionSha256 };
    const read = { ...pinned, operationId: id(6), input: {}, idempotencyKey: "read" };
    try {
      await host.activate(actor, { workspaceId: "w", revision, schemaSql, operationSource });
      await remote.invoke({ ...pinned, operationId: id(5), input: {}, idempotencyKey: "seed" });
      expect(await copy.data(remote, source, signal).invoke(read)).toMatchObject({
        result: [{ id: 1 }],
      });
      await expect.poll(() => readdir(options.directory)).toContain("operations.source");
      expect(await copy.data(remote, source, signal).deletionStatus!({ datasetId: id(1) })).toEqual(
        { deleted: false },
      );
      holdMutation = true;
      const pendingMutation = copy
        .data(remote, source, signal)
        .invoke({ ...read, operationId: id(5), idempotencyKey: "pending" })
        .then(
          (value) => ({ value }),
          (error) => ({ error }),
        );
      await started;
      await copy.saveOfflineWrites("items", {
        remove: [],
        put: [
          {
            order: 1,
            key: "66666666-6666-4666-8666-666666666666",
            kind: "edit",
            record: { id: 1, key: "1" },
            operationId: id(5),
            values: {},
            baseVersion: 1,
            label: "Saved the edit",
            undo: false,
          },
        ],
      });
      host.archiveDataset(actor, scope);
      const preview = host.deletePreview(actor, scope),
        deletion = {
          datasetId: id(1),
          expected: preview.cursor,
          reviewToken: preview.reviewToken,
          acknowledge: true as const,
        };
      if (mode === "closing") {
        const deletionRequest = copy.data(remote, source, signal).deleteDataset!(deletion);
        await deleting;
        const closeRequest = copy.close();
        releaseDeletion();
        await Promise.all([deletionRequest, closeRequest]);
      } else {
        await remote.deleteDataset!(deletion);
        expect(
          await copy.data(remote, source, signal).deletionStatus!({ datasetId: id(1) }),
        ).toEqual({ deleted: true });
      }
      // An update still downloading stops, so it leaves none of the deleted Collection behind.
      expect(updateSignal?.aborted).toBe(true);
      releaseMutation();
      expect(await pendingMutation).toMatchObject({
        error: expect.objectContaining({ message: expect.stringContaining("unavailable") }),
      });
      offline = true;
      await expect(copy.data(remote, source, signal).invoke(read)).rejects.toThrow("unavailable");
      expect(
        (await readdir(options.directory)).filter(
          (name) =>
            name.startsWith("read-") ||
            name === "archived.json" ||
            name === "operations.source" ||
            name === "offline-writes.json" ||
            /^[a-f0-9-]{36}\.sqlite$/.test(name),
        ),
      ).toHaveLength(0);
      await copy.close();
      copy = await createOwnerDatasetCopy(options);
      await expect(copy.data(remote, source, signal).invoke(read)).rejects.toThrow(
        "dohc could not reach relay for this Collection. Check your connection, then try again.",
      );
    } finally {
      await copy.close();
      await host.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
    }
  },
  30_000,
);

it("runs read-only SQL, EXPLAIN, and records traces on the synced owner copy", async () => {
  const f = fixture(),
    directory = await mkdtemp(join(tmpdir(), "desktop-copy-inspector-"));
  const host = await f.storage.createDatasetHost({
    publicEditRelease: undefined,
    directory: join(directory, "host"),
    blobDirectory: join(directory, "host", "blobs"),
    limits,
    compileOperations: compileDatasetOperations,
    onShutdownError(error) {
      throw error;
    },
  });
  const actor = { kind: "named" as const, workspaceId: "w", userId: "owner" },
    scope = { workspaceId: "w", datasetId: id(1) };
  const definition: DatasetDefinition = {
    formatVersion: 1,
    datasetId: id(1),
    name: "Entries",
    schemaPath: "schema.sql",
    operationsPath: "actions.js",
    tables: [
      {
        tableId: id(2),
        name: "Entries",
        sqlName: "entries",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(3),
            name: "ID",
            sqlColumn: "id",
            type: "number",
            required: true,
            unique: true,
          },
          {
            fieldId: id(4),
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(5),
        name: "add",
        label: "Add",
        kind: "create",
        tableId: id(2),
        access: "owner",
        readOnly: false,
        fieldIds: [id(4)],
      },
      {
        operationId: id(6),
        name: "list",
        label: "List",
        kind: "read",
        tableId: id(2),
        access: "owner",
        readOnly: true,
        fieldIds: [id(3), id(4)],
      },
    ],
  };
  const schemaSql = "CREATE TABLE entries(id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
    operationSource =
      "globalThis.operations={add(ctx,input){ctx.db.execute('INSERT INTO entries(name) VALUES(?)',[input.name]);return null;},list(ctx){return ctx.db.query('SELECT id, name FROM entries ORDER BY id');}};";
  const revision = describeDatasetRevision({
    definition,
    revision: 1,
    schemaSql,
    operationSource,
  });
  const heardRevisions: number[] = [];
  let heard: (() => void) | undefined;
  const changed = () =>
    new Promise<void>((resolve) => {
      heard = resolve;
    });
  const options = {
    directory: join(directory, "copy"),
    scope,
    ownerKey: "owner",
    origin: "https://relay",
    assertOwner() {},
    onChanged: (change?: { revision?: number }) => {
      if (change?.revision !== undefined) heardRevisions.push(change.revision);
      heard?.();
    },
  };
  await mkdir(options.directory);
  const copy = await createOwnerDatasetCopy(options);
  const source: DatasetReplicaSource = {
    async capture() {
      return host.replicaCapture(actor, scope);
    },
    async page(input) {
      return host.replicaPage(actor, { ...scope, ...input });
    },
    async blob(input) {
      return host.replicaBlob(actor, { ...scope, ...input });
    },
  };
  const remote = {
    async describe() {
      return host.describe(actor, scope);
    },
    async invoke(input: Parameters<OwnerDatasetData["invoke"]>[0]) {
      return host.invoke(actor, { ...input, workspaceId: "w", access: { kind: "data" } });
    },
  } as unknown as OwnerDatasetData;
  const signal = new AbortController().signal,
    pinned = { ...scope, revision: 1, revisionSha256: revision.revisionSha256 };
  try {
    await host.activate(actor, { workspaceId: "w", revision, schemaSql, operationSource });
    const data = copy.data(remote, source, signal);
    const added = await data.invoke({
      ...pinned,
      operationId: id(5),
      input: { name: "Ledger" },
      idempotencyKey: "add-1",
    });
    while (!heardRevisions.some((heardRevision) => heardRevision >= added.revision))
      await changed();
    expect(
      await data.invoke({ ...pinned, operationId: id(6), input: {}, idempotencyKey: "list-1" }),
    ).toMatchObject({ result: [{ id: 1, name: "Ledger" }] });

    const sql = await data.querySql!({
      datasetId: id(1),
      sql: "SELECT name FROM entries WHERE id = ?",
      params: [1],
      signal,
    });
    expect(sql.columns).toEqual(["name"]);
    expect(sql.rows).toEqual([["Ledger"]]);
    expect(sql.explain).toBe(false);

    const plan = await data.querySql!({
      datasetId: id(1),
      sql: "SELECT name FROM entries WHERE id = ?",
      params: [1],
      explain: true,
      signal,
    });
    expect(plan.explain).toBe(true);
    expect(plan.rows.length).toBeGreaterThan(0);

    await expect(
      data.querySql!({ datasetId: id(1), sql: "DELETE FROM entries", signal }),
    ).rejects.toThrow(/read-only SELECT/i);
    await expect(
      data.querySql!({ datasetId: id(1), sql: "SELECT * FROM dohc_applied", signal }),
    ).rejects.toThrow(/read-only SELECT/i);

    const trace = await data.trace!({ datasetId: id(1), limit: 10 });
    expect(trace.entries.map((entry) => entry.operation)).toEqual(["list", "add"]);
    expect(trace.entries[0]).toMatchObject({
      operation: "list",
      status: "ok",
      statementCount: 1,
      rowsRead: 1,
      callerKind: "owner",
    });
    expect(trace.entries[1]).toMatchObject({
      operation: "add",
      status: "ok",
      callerKind: "owner",
    });

    remote.trace = (input) => Promise.resolve(host.trace(actor, { workspaceId: "w", ...input }));
    await host
      .invoke(actor, {
        ...pinned,
        operationId: id(5),
        input: {},
        idempotencyKey: "on-the-server",
        access: { kind: "data" },
      })
      .catch(() => {});
    const merged = await data.trace!({ datasetId: id(1), limit: 10 });
    expect(merged.entries.map((entry) => `${entry.operation} ${entry.status}`).sort()).toEqual([
      "add error",
      "add ok",
      "list ok",
    ]);

    remote.trace = () => Promise.reject(new TypeError("fetch failed"));
    const unreachable = await data.trace!({ datasetId: id(1), limit: 10 });
    expect(unreachable.entries.map((entry) => entry.operation)).toEqual(["list", "add"]);
    remote.trace = () => Promise.reject(new Error("Sign in as this Collection's owner."));
    await expect(data.trace!({ datasetId: id(1), limit: 10 })).rejects.toThrow(/Sign in/);
  } finally {
    await copy.close();
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
});

it("serves warm app reads locally via readIfReady, survives short-lived IPC aborts, fences writes with minRevision, and stops on remote archive", async () => {
  const f = fixture(),
    directory = await mkdtemp(join(tmpdir(), "dohc-owner-copy-fast-"));
  const host = await f.storage.createDatasetHost({
    publicEditRelease: undefined,
    directory: join(directory, "server"),
    blobDirectory: join(directory, "server", "blobs"),
    limits,
    compileOperations: compileDatasetOperations,
    onShutdownError(error) {
      throw error;
    },
  });
  const actor = { kind: "named" as const, workspaceId: "w", userId: "owner" },
    scope = { workspaceId: "w", datasetId: id(1) };
  const definition: DatasetDefinition = {
    formatVersion: 1,
    datasetId: id(1),
    name: "Ledger",
    schemaPath: "data/schema.sql",
    operationsPath: "data/operations.js",
    tables: [
      {
        tableId: id(2),
        name: "Entries",
        sqlName: "entries",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(3),
            name: "ID",
            sqlColumn: "id",
            type: "number",
            required: true,
            unique: true,
          },
          {
            fieldId: id(4),
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(5),
        name: "add",
        label: "Add",
        kind: "create",
        tableId: id(2),
        access: "owner",
        readOnly: false,
        fieldIds: [id(4)],
      },
      {
        operationId: id(6),
        name: "list",
        label: "List",
        kind: "read",
        tableId: id(2),
        access: "owner",
        readOnly: true,
        fieldIds: [id(3), id(4)],
      },
      {
        operationId: id(7),
        name: "find",
        label: "Find",
        kind: "read",
        tableId: id(2),
        access: "owner",
        readOnly: true,
        fieldIds: [id(3), id(4)],
      },
    ],
  };
  const schemaSql =
    'CREATE TABLE entries(id INTEGER PRIMARY KEY, name TEXT NOT NULL, "_record_version" INTEGER NOT NULL DEFAULT 1);';
  // dohc writes `find`.
  const operationSource = completeDatasetOperations({
    definition,
    schemaSql,
    operationSource:
      "globalThis.operations={add(ctx,input){ctx.db.execute('INSERT INTO entries(name) VALUES(?)',[input.name]);return null;},list(ctx,input){return {caller:ctx.caller,asked:input,rows:ctx.db.query('SELECT id, name FROM entries ORDER BY id')};}};",
  });
  const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });
  const copyDir = join(directory, "copy");
  await mkdir(copyDir);
  const bgLifetime = new AbortController();
  const heardRevisions: number[] = [];
  const copy = await createOwnerDatasetCopy({
    directory: copyDir,
    scope,
    ownerKey: "owner",
    origin: "https://relay",
    assertOwner() {},
    onChanged: (change) => {
      if (change?.revision !== undefined) heardRevisions.push(change.revision);
    },
  });
  let captureGate: (() => void) | null = null;
  let captureCount = 0;
  const source: DatasetReplicaSource = {
    async capture() {
      captureCount++;
      if (captureGate)
        await new Promise<void>((resolve) => {
          const release = captureGate;
          captureGate = () => {
            release?.();
            resolve();
          };
        });
      return host.replicaCapture(actor, scope);
    },
    async page(input) {
      return host.replicaPage(actor, { ...scope, ...input });
    },
    async blob(input) {
      return host.replicaBlob(actor, { ...scope, ...input });
    },
  };
  const remote = {
    async approvedRules() {
      return host.approvedArtifacts(actor, scope);
    },
    async describe(_datasetId: string, metadata?: { includeArchived?: boolean }) {
      return host.describe(actor, { ...scope, ...metadata });
    },
    async invoke(input: Parameters<OwnerDatasetData["invoke"]>[0]) {
      return host.invoke(actor, { ...input, workspaceId: "w", access: { kind: "data" } });
    },
  } as unknown as OwnerDatasetData;
  const pinned = {
    revision: 1,
    revisionSha256: revision.revisionSha256,
    operationId: id(6),
    input: {},
    ownerUserId: "owner-1",
    signal: new AbortController().signal,
  };
  try {
    await host.activate(actor, { workspaceId: "w", revision, schemaSql, operationSource });
    copy.bindBackground(remote, source, bgLifetime.signal);
    const shortIpc = new AbortController();
    copy.data(remote, source, shortIpc.signal);
    shortIpc.abort();

    // First read before reachability confirmation returns null immediately and warms copy in background.
    expect(await copy.readIfReady(pinned)).toBeNull();
    await expect
      .poll(async () => copy.readIfReady(pinned))
      .toMatchObject({
        result: { caller: { kind: "owner", userId: "owner-1" }, rows: [] },
        replayed: false,
      });

    // Server write + noteServerWrite fences reads until background catch-up reaches the new revision.
    captureGate = () => {};
    const committed = await host.invoke(actor, {
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: id(5),
      input: { name: "First" },
      idempotencyKey: "w-1",
      access: { kind: "data" },
    });
    copy.noteServerWrite(committed.revision);
    expect(await copy.readIfReady(pinned)).toBeNull();
    const release = captureGate;
    captureGate = null;
    release();
    await expect
      .poll(async () => copy.readIfReady(pinned))
      .toMatchObject({
        result: { rows: [{ id: 1, name: "First" }] },
        revision: committed.revision,
      });

    // Built-in Collection write without inline catchUp also fences app reads until caught up.
    captureGate = () => {};
    const uiWrite = await copy.data(remote, source, new AbortController().signal).invoke({
      ...scope,
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: id(5),
      input: { name: "Second" },
      idempotencyKey: "w-2",
    });
    expect(await copy.readIfReady(pinned)).toBeNull();
    const releaseUi = captureGate;
    captureGate = null;
    releaseUi();
    await expect
      .poll(async () => copy.readIfReady(pinned))
      .toMatchObject({
        result: {
          rows: [
            { id: 1, name: "First" },
            { id: 2, name: "Second" },
          ],
        },
        revision: uiWrite.revision,
      });

    // An app that names fields does so here as on its server, for the operations dohc wrote.
    const names = { ...pinned, fieldNames: true as const };
    const sort = { field: "Name", direction: "desc" };
    expect(await copy.readIfReady({ ...names, operationId: id(7), input: { sort } })).toMatchObject(
      {
        result: { rows: [{ values: { Name: "Second" } }, { values: { Name: "First" } }] },
      },
    );
    await expect(
      copy.readIfReady({
        ...names,
        operationId: id(7),
        input: { sort: { field: id(4), direction: "desc" } },
      }),
    ).rejects.toMatchObject({ refusal: { code: "unknown_field" } });
    expect(await copy.readIfReady({ ...names, input: { sort } })).toMatchObject({
      result: { asked: { sort } },
    });

    // Missing dataset.json stops warm local reads until restored.
    expect(copy.isReady(pinned)).toBe(true);
    // previewSeed returns verified snapshot bytes + revision + sources strictly locally with zero relay captures.
    const capturesBeforeSeed = captureCount;
    const seed = await copy.previewSeed({
      revision: 1,
      revisionSha256: revision.revisionSha256,
      signal: new AbortController().signal,
    });
    expect(captureCount).toBe(capturesBeforeSeed);
    expect(seed).not.toBeNull();
    expect(seed!.snapshotBytes.byteLength).toBeGreaterThan(0);
    expect(seed!.revision.revisionSha256).toBe(revision.revisionSha256);
    expect(seed!.schemaSql).toContain("CREATE TABLE");
    expect(seed!.operationSource).toBe(operationSource);
    // A mismatched revision fails closed with null without contacting the relay.
    expect(
      await copy.previewSeed({
        revision: 2,
        revisionSha256: "0".repeat(64),
        signal: new AbortController().signal,
      }),
    ).toBeNull();
    expect(captureCount).toBe(capturesBeforeSeed);

    copy.setCollectionFileMissing(true);
    expect(await copy.readIfReady(pinned)).toBeNull();
    expect(copy.isReady(pinned)).toBe(false);
    copy.setCollectionFileMissing(false);
    expect(await copy.readIfReady(pinned)).toMatchObject({
      result: {
        rows: [
          { id: 1, name: "First" },
          { id: 2, name: "Second" },
        ],
      },
    });

    // Archiving on server invalidates local reads on the next background update.
    host.archiveDataset(actor, scope);
    const capturesBefore = captureCount;
    await copy.readIfReady(pinned);
    await expect.poll(() => captureCount).toBeGreaterThan(capturesBefore);
    await expect.poll(async () => copy.readIfReady(pinned)).toBeNull();
    expect(copy.isReady(pinned)).toBe(false);
  } finally {
    bgLifetime.abort();
    await copy.close();
    await host.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
});
