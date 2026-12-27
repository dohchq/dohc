import { mkdir, readdir, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initializeAppDatabase } from "@dohc/app-backend-runtime";
import { expect, it, vi } from "vitest";
import { isInside } from "../security/pathContainment";
import { collectionFiles } from "../testing/collectionFiles";
import { unguardedCollections } from "../testing/collectionsHolder";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { createLocalDatasetHost } from "./localDatasetHost";
import type { ApprovedFiles } from "./privateCopyFiles";
import { engine } from "./workspaceEngineCaptureRust.fixture";
import { put, onDisk, open, approve, UNTRACKED_DIST } from "./privateCopies.fixture";

// Each test starts several engines, and the longest takes 23 s on a busy PC.
vi.setConfig({ testTimeout: 60_000 });

const LARGE = 11 * 1024 * 1024;

it.skipIf(engine.missing)(
  "never deletes a file because the other side's outgrew History",
  async () => {
    const w = await open(
      {
        ...{ "data.csv": "a,b\n", "keep.txt": "k\n", "old.txt": "o\n" },
        ...{ "photo.bin": Buffer.of(0), "clip.bin": "" },
      },
      approve,
    );
    try {
      // The workspace keeps this one on this computer only.
      await put(w.real.root, { "clip.bin": Buffer.alloc(LARGE, 1) });
      await w.real.withEngine(async (store) => {
        await store.reconcileCapture();
        await store.trackLargeFile({ path: "clip.bin", upgrade: true });
      });
      const copy = await w.create("work");
      expect(copy.made).toMatchObject({ files: 4, leftOut: ["clip.bin"] });
      expect(await copy.update()).toMatchObject({ ok: true, conflicts: [] });

      await copy.put({ "data.csv": Buffer.alloc(LARGE, "1,2\n"), "new.bin": Buffer.alloc(LARGE) });
      const left = ["data.csv", "new.bin"];
      expect(await copy.review()).toMatchObject({ changes: [], notMerged: left });
      expect(await copy.merge()).toMatchObject({ ok: true, outcome: "nothing", notMerged: left });
      expect((await onDisk(w.real.root))["data.csv"]).toBe("a,b\n");
      expect(await copy.finish()).toMatchObject({ ok: false, code: "unmerged", paths: left });
      // Renaming it doesn't make it deleted.
      await rename(join(copy.root, "data.csv"), join(copy.root, "data2.csv"));
      expect(await copy.review()).toMatchObject({
        changes: [],
        notMerged: ["data.csv", "data2.csv", "new.bin"],
      });
      await rename(join(copy.root, "data2.csv"), join(copy.root, "data.csv"));

      // The other way round. The copy keeps the file it took in.
      await put(w.real.root, { "photo.bin": Buffer.alloc(LARGE, 2), "keep.txt": "k2\n" });
      expect(await copy.update()).toMatchObject({
        ok: true,
        updated: 1,
        notUpdated: ["photo.bin"],
        conflicts: [],
      });
      expect((await onDisk(copy.root))["photo.bin"]).toBe("\0");
      await rename(join(w.real.root, "photo.bin"), join(w.real.root, "photo2.bin"));
      expect(await copy.update()).toMatchObject({ ok: true, notUpdated: ["photo.bin"] });
      expect((await onDisk(copy.root))["photo.bin"]).toBe("\0");
      await rename(join(w.real.root, "photo2.bin"), join(w.real.root, "photo.bin"));
      await copy.put({ "photo.bin": Buffer.of(0, 1), "data.csv": "a,b\n1,2\n", "new.bin": null });
      expect(await copy.merge()).toMatchObject({
        ok: true,
        changes: [{ path: "data.csv", change: "edited" }],
        notMerged: ["photo.bin"],
      });
      expect((await onDisk(w.real.root))["photo.bin"]).toHaveLength(LARGE);
      expect(w.questions).toHaveLength(1);

      // The copy's file outgrows it while the person decides.
      await copy.put({ "keep.txt": null });
      w.world.answer = async () => {
        await copy.put({ "keep.txt": Buffer.alloc(LARGE, "k\n") });
        return true;
      };
      expect(await copy.merge()).toMatchObject({ ok: false, code: "changed" });
      expect((await onDisk(w.real.root))["keep.txt"]).toBe("k2\n");

      // A new file they weren't asked about is listed as left behind.
      await copy.put({ "keep.txt": "k2\n" });
      expect(await copy.changes()).toEqual([]);
      await rename(join(copy.root, "old.txt"), join(copy.root, "new.txt"));
      expect(await copy.changes()).toEqual(["moved old.txt new.txt"]);
      w.world.answer = async () => {
        await copy.put({ "old.txt": Buffer.alloc(LARGE) });
        return true;
      };
      expect(await copy.merge()).toMatchObject({
        ok: true,
        changesTotal: 1,
        notMerged: ["old.txt", "photo.bin"],
      });
    } finally {
      await w.real.stop();
    }
  },
);

it.skipIf(engine.missing)("tells a renamed large file from a deleted one", async () => {
  const w = await open(
    { "a.txt": "same\n", "b.txt": "same\n", "one.txt": "1\n", "two.txt": "2\n" },
    approve,
  );
  try {
    const copy = await w.create("work");
    // Only one of two files with the same text is deleted.
    await put(w.real.root, {
      ...{ "a.txt": Buffer.alloc(LARGE, "a\n"), "b.txt": null, "late.txt": "late\n" },
    });
    expect(await copy.update()).toMatchObject({ ok: true, notUpdated: ["a.txt"], conflicts: [] });
    expect(await onDisk(copy.root)).toMatchObject({ "a.txt": "same\n", "late.txt": "late\n" });
    expect(await onDisk(copy.root)).not.toHaveProperty(["b.txt"]);

    // The copy took this one in later, then it grew and got a new name.
    await copy.put({ "late.txt": Buffer.alloc(LARGE, "l\n") });
    expect(await copy.review()).toMatchObject({ changes: [], notMerged: ["late.txt"] });
    await rename(join(copy.root, "late.txt"), join(copy.root, "later.txt"));
    expect(await copy.review()).toMatchObject({ ok: true, changes: [] });
    expect(await copy.merge()).toMatchObject({ ok: true, outcome: "nothing" });
    expect((await onDisk(w.real.root))["late.txt"]).toBe("late\n");

    // One that got another's text before it grew doesn't stand in for it.
    await copy.put({ "one.txt": "2\n" });
    expect(await copy.changes()).toEqual(["edited one.txt"]);
    await copy.put({ "one.txt": Buffer.alloc(LARGE, "1\n"), "two.txt": null });
    expect(await copy.changes()).toEqual(["deleted two.txt"]);

    // Nor does one the copy took in later.
    await copy.put({ "one.txt": "1\n", "two.txt": "2\n" });
    await put(w.real.root, { "three.txt": "3\n" });
    expect(await copy.update()).toMatchObject({ ok: true, conflicts: [] });
    await copy.put({ "three.txt": "2\n" });
    expect(await copy.changes()).toEqual(["edited three.txt"]);
    await copy.put({ "three.txt": Buffer.alloc(LARGE, "3\n"), "two.txt": null });
    expect(await copy.changes()).toEqual(["deleted two.txt"]);
  } finally {
    await w.real.stop();
  }
});

it.skipIf(engine.missing)("moves files into new folders and onto a folder's name", async () => {
  const w = await open(
    {
      ...{ "a.txt": "a\r\n", "b.md": "\uFEFF# B\n", "guide/index": "guide\n" },
      ...{ foo: "foo\n", "bar.txt": "bar\n", "B2.txt": "2\n", "a1.txt": "1\n" },
    },
    approve,
  );
  try {
    const copy = await w.create("work");
    await mkdir(join(copy.root, "new/deep"), { recursive: true });
    await rename(join(copy.root, "a.txt"), join(copy.root, "new/deep/a.txt"));
    await rename(join(copy.root, "b.md"), join(copy.root, "new/b.md"));
    expect(await copy.changes()).toContain("moved b.md new/b.md");
    await copy.put({ "new/b.md": "\uFEFF# B\n\nMore\n" });
    await rename(join(copy.root, "guide/index"), join(copy.root, "index"));
    await rm(join(copy.root, "guide"), { recursive: true });
    await rename(join(copy.root, "index"), join(copy.root, "guide"));
    // Each of these needs another's old name first.
    await rename(join(copy.root, "foo"), join(copy.root, "zzz"));
    expect(await copy.changes()).toContain("moved foo zzz");
    await mkdir(join(copy.root, "foo"));
    await rename(join(copy.root, "bar.txt"), join(copy.root, "foo/bar.txt"));
    await rename(join(copy.root, "B2.txt"), join(copy.root, "c.txt"));
    await rename(join(copy.root, "a1.txt"), join(copy.root, "b2.txt"));
    expect(await copy.changes()).toContain("moved a.txt new/deep/a.txt");
    await copy.put({ "foo/bar.txt": "bar\n\nMore\n" });
    expect(await copy.merge()).toMatchObject({ ok: true, notMerged: [] });
    // The person sees that a moved file has new content too.
    const { files } = w.questions[0]!;
    const moved = { path: "new/deep/a.txt", change: "moved", from: "a.txt" };
    expect(files).toContainEqual({ ...moved, together: expect.any(Number) });
    expect(files).toContainEqual({
      ...{ path: "new/b.md", change: "moved", from: "b.md" },
      ...{ edited: true, together: expect.any(Number) },
    });
    // This move is a delete and an add, and leaving out only one would lose the file.
    const group = (path: string) => files.find((file) => file.path === path)!.together;
    expect(group("bar.txt")).toBe(group("foo/bar.txt"));
    expect(await onDisk(w.real.root)).toEqual(await onDisk(copy.root));
    expect(await copy.changes()).toEqual([]);
  } finally {
    await w.real.stop();
  }
});

it.skipIf(engine.missing)("stops at a file that changes while it merges", async () => {
  const w = await open({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" }, approve);
  try {
    const copy = await w.create("work");
    await copy.put({ "a.txt": "a2\n" });
    const { write } = w.world;
    // Someone saves the file after dohc checked them all, before it writes this one.
    const whenTyped = (path: string) => (approved: ApprovedFiles) =>
      write({
        ...approved,
        read: async (file) => {
          await put(w.real.root, { [path]: "typed\n" });
          return approved.read(file);
        },
      });
    w.world.write = whenTyped("a.txt");
    expect(await copy.merge()).toMatchObject({ ok: false, code: "changed", paths: ["a.txt"] });
    await put(w.real.root, { "a.txt": "a\n" });
    await rename(join(copy.root, "b.txt"), join(copy.root, "moved.txt"));
    expect(await copy.changes()).toEqual(["edited a.txt", "moved b.txt moved.txt"]);
    w.world.write = whenTyped("b.txt");
    expect(await copy.merge()).toMatchObject({
      ok: false,
      code: "stopped",
      reason: expect.stringContaining("b.txt"),
    });
    expect(await onDisk(w.real.root)).toEqual({
      "a.txt": "a2\n",
      "b.txt": "typed\n",
      "c.txt": "c\n",
    });

    expect(await copy.update()).toMatchObject({ conflicts: ["b.txt"] });
    await put(w.real.root, { "b.txt": "b\n" });
    expect(await copy.update()).toMatchObject({ conflicts: [] });

    // This time the file moves, then its edit is more than the engine takes.
    await copy.put({ "moved.txt": "b\nmore\n" });
    w.world.write = (approved) =>
      write({ ...approved, read: async () => "x".repeat(17 * 1024 * 1024) });
    expect(await copy.merge()).toMatchObject({ ok: false, code: "stopped" });
    expect(await onDisk(w.real.root)).toMatchObject({ "moved.txt": "b\n" });
    // Trying again fails before it writes anything, so the first one is still unfinished.
    w.world.write = async () => {
      throw new Error("The workspace is busy.");
    };
    expect(await copy.merge()).toMatchObject({ ok: false, code: "failed" });
    expect(await w.copies.list(w.inWorkspace)).toMatchObject({ copies: [{ mergeStopped: true }] });
    w.world.write = write;
    expect(await copy.changes()).toEqual(["edited moved.txt"]);
    expect(await copy.merge()).toMatchObject({ ok: true, changesTotal: 1 });
    expect(await onDisk(w.real.root)).toEqual(await onDisk(copy.root));
  } finally {
    await w.real.stop();
  }
});

it.skipIf(engine.missing)("never settles a conflict over work nobody saw", async () => {
  const w = await open({ "a.txt": "a\n" }, approve);
  try {
    const copy = await w.create("work");
    await copy.put({ "a.txt": "mine\n" });
    await put(w.real.root, { "a.txt": "theirs\n" });
    expect(await copy.update()).toMatchObject({ conflicts: ["a.txt"] });
    await copy.put({ "a.txt": "mine, and an hour's work\n" });
    const take = () => w.copies.resolve({ file: "a.txt", keep: "workspace" }, copy.here);
    expect(await take()).toMatchObject({ ok: false, code: "changed" });
    expect((await onDisk(copy.root))["a.txt"]).toBe("mine, and an hour's work\n");
    expect(await copy.update()).toMatchObject({ conflicts: ["a.txt"] });
    expect(await take()).toMatchObject({ ok: true, conflicts: [] });
    expect((await onDisk(copy.root))["a.txt"]).toBe("theirs\n");
  } finally {
    await w.real.stop();
  }
});

it.skipIf(engine.missing)("merges around files only one side tracks", async () => {
  const w = await open({ "a.txt": "a\n", "b.txt": "b\n" }, approve);
  try {
    const copy = await w.create("work");
    // A fresh copy can end, whatever the system leaves in its folder.
    await copy.put({ ".DS_Store": "x", "sub/Thumbs.db": "x" });
    expect(await copy.review()).toMatchObject({ changes: [], notMerged: [] });

    await put(w.real.root, {
      ".dohc/files.toml": UNTRACKED_DIST,
      "dist/app.js": "built here\n",
      ".env": "TOKEN=1\n",
    });
    await copy.put({ "dist/app.js": "built there\n", ".env/nested.txt": "x\n", "a.txt": "a2\n" });
    await symlink(w.stateDir, join(copy.root, "link"), "junction");
    const left = [".env/nested.txt", "dist/app.js", "link"];
    expect(await copy.review()).toMatchObject({ changesTotal: 1, notMerged: left });
    expect(await copy.merge()).toMatchObject({ ok: true, changesTotal: 1, notMerged: left });
    expect(w.questions[0]).toMatchObject({ notMerged: left });
    expect((await onDisk(w.real.root))["dist/app.js"]).toBe("built here\n");
    expect(await copy.finish()).toMatchObject({ ok: false, code: "unmerged", paths: left });

    // A folder of the workspace's can't go through a link of the copy's.
    await put(w.real.root, { "link/new.txt": "new\n", "b.txt": "b2\n" });
    expect(await copy.update()).toMatchObject({ updated: 1, conflicts: ["link/new.txt"] });
    expect(await readdir(w.stateDir)).not.toContain("new.txt");
  } finally {
    await w.real.stop();
  }
});

it.skipIf(engine.missing)("leaves a change behind with the one it depends on", async () => {
  const files = { app: "app\n", "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n", x: "x\n" };
  const w = await open(files, approve);
  try {
    const copy = await w.create("work");
    await put(w.real.root, { ".dohc/files.toml": UNTRACKED_DIST });
    const move = (from: string, to: string) => rename(join(copy.root, from), join(copy.root, to));
    await mkdir(join(copy.root, "dist"));
    // The workspace can't take this one, so its old name stays taken.
    await move("app", "dist/app");
    expect(await copy.review()).toMatchObject({ changes: [], notMerged: ["dist/app"] });
    await copy.put({ "app/index.ts": "new\n", "a.txt": "a2\n" });
    await move("c.txt", "app/c.txt");
    const left = ["app/c.txt", "app/index.ts", "dist/app"];
    // Where capitals tell names apart, a link can have nearly a file's name.
    const separate = process.platform === "linux";
    if (separate) {
      await symlink(w.stateDir, join(w.real.root, "X"));
      await copy.put({ x: null });
      await mkdir(join(copy.root, "X"));
      await move("b.txt", "X/b.txt");
      left.push("X/b.txt", "x");
    }
    const merged = { ok: true, changesTotal: 1, notMerged: left.sort() };
    expect(await copy.review()).toMatchObject(merged);
    expect(await copy.merge()).toMatchObject(merged);
    if (separate) await rm(join(w.real.root, "X"));
    expect(await onDisk(w.real.root)).toEqual({ ...files, "a.txt": "a2\n" });
    expect(await readdir(w.stateDir)).not.toContain("b.txt");
  } finally {
    await w.real.stop();
  }
});

it.skipIf(engine.missing)(
  "brings today's records unless asked not to, and never merges them",
  async () => {
    const orders = collectionFiles("Orders", 1);
    const { revision, schemaSql, operationSource } = orders;
    const w = await open(orders.files, approve);
    // Its engine prepares the folder that the store is in.
    await w.real.withEngine(async () => {});
    const store = await createLocalDatasetHost({
      ...{ workspaceId: "real", workspaceRoot: w.real.root, attachmentId: w.real.attachmentId },
      localPersonId: () => "person",
      ...{ compile: createDatasetFixtureCompiler(), holder: unguardedCollections },
    });
    try {
      const tables = revision.definition.tables.map(({ sqlName }) => sqlName);
      const records = await initializeAppDatabase({ schemaSql, tables, journaled: true });
      await store.startWithRecords({ revision, schemaSql, operationSource, records });
      const add = (name: string) =>
        store.action({
          ...{ datasetId: revision.datasetId, operationId: orders.operations.add },
          ...{ revision: 1, revisionSha256: revision.revisionSha256 },
          ...{ input: { name }, idempotencyKey: name },
        });
      const inCopy = (file: string) => {
        const database = new DatabaseSync(file, { readOnly: true });
        try {
          return database.prepare("SELECT name FROM items ORDER BY id").all();
        } finally {
          database.close();
        }
      };
      w.world.records = store;

      await add("Tea");
      const copy = await w.create("work");
      expect(copy.made).toMatchObject({
        records: [{ name: "Orders", savedAtMs: 1 }],
        recordsLeftOut: [],
      });
      const { file } = copy.made.records[0]!;
      expect(isInside(copy.root, file)).toBe(true);
      expect(inCopy(file)).toEqual([{ name: "Tea" }]);
      const empty = await w.create("tests", { empty: true });
      expect(empty.made).toMatchObject({ records: [], recordsLeftOut: [] });

      await add("Coffee");
      await put(w.real.root, { "new.txt": "new\n" });
      const updated = await copy.update();
      if (!updated.ok) throw new Error(updated.reason);
      expect(updated).toMatchObject({ updated: 1, recordsLeftOut: [] });
      expect(inCopy(updated.records[0]!.file)).toEqual([{ name: "Tea" }, { name: "Coffee" }]);
      w.restart();
      expect(await empty.update()).toMatchObject({ ok: true, updated: 1, records: [] });
      expect(await copy.changes()).toEqual([]);
    } finally {
      await store.close();
      await w.real.stop();
    }
  },
);
