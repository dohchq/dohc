import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ApprovedFiles } from "./privateCopyFiles";
import { engine, openNote } from "./workspaceEngineCaptureRust.fixture";
import { put, onDisk, open, approve } from "./privateCopies.fixture";

// Each test starts several engines, and the longest takes 23 s on a busy PC.
vi.setConfig({ testTimeout: 60_000 });

it.skipIf(engine.missing)("merges only the files a person keeps", async () => {
  const w = await open({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" }, async ({ files }) =>
    files.flatMap(({ path }, index) => (path === "b.txt" ? [index] : [])),
  );
  try {
    const copy = await w.create("work");
    await copy.put({ "a.txt": "a2\n", "b.txt": "b2\n", "c.txt": null });
    const { answer } = w.world;
    // The dialog named the folder that dohc would write to.
    w.world.answer = async () => {
      w.world.rootPath = join(w.home, "moved");
      return true;
    };
    expect(await copy.merge()).toMatchObject({ ok: false, code: "changed" });
    w.world.rootPath = w.real.root;
    // The delete they approve now has to merge with a file they never saw.
    w.world.answer = async (review) => {
      await copy.put({ "c.txt/new.txt": "new\n" });
      return answer(review);
    };
    expect(await copy.merge()).toMatchObject({ code: "changed", paths: ["c.txt/new.txt"] });
    await copy.put({ "c.txt/new.txt": null });
    // Work on a file they leave out can go on meanwhile.
    w.world.answer = async (review) => {
      await copy.put({ "b.txt": "b3\n" });
      return answer(review);
    };
    expect(await copy.merge()).toMatchObject({
      ok: true,
      changes: [
        { path: "a.txt", change: "edited" },
        { path: "c.txt", change: "deleted" },
      ],
      notApproved: ["b.txt"],
      notApprovedTotal: 1,
    });
    expect(await onDisk(w.real.root)).toEqual({ "a.txt": "a2\n", "b.txt": "b\n" });
    // The copy keeps the rest, and can ask again.
    expect(await copy.update()).toMatchObject({ updated: 0, conflicts: [] });
    expect(await copy.changes()).toEqual(["edited b.txt"]);
    expect(await copy.finish()).toMatchObject({ code: "unmerged", paths: ["b.txt"] });
  } finally {
    await w.real.stop();
  }
});

it.skipIf(engine.missing)("finishes a merge that stopped partway", async () => {
  const w = await open({ "a.txt": "a\n", "b.txt": "b\n", "gone.txt": "gone\n" }, approve);
  try {
    const copy = await w.create("work");
    await copy.put({ "a.txt": "a2\n", "b.txt": "b2\n", "c.txt": "new\n", "gone.txt": null });
    const { write } = w.world;
    const stopAfterOneRead = (approved: ApprovedFiles) => {
      let reads = 0;
      return write({
        ...approved,
        read: (file) => {
          if (++reads > 1) throw new Error("The disk is full.");
          return approved.read(file);
        },
      });
    };
    w.world.write = stopAfterOneRead;
    const stopped = await copy.merge();
    expect(stopped).toMatchObject({ ok: false, code: "stopped" });
    expect(stopped).toMatchObject({ reason: expect.stringContaining("after 2 of 4 files") });
    // Cut off by quitting, it writes a file and notes nothing down.
    w.world.write = (approved) =>
      stopAfterOneRead(approved).catch(() => {
        throw new Error("dohc quit.");
      });
    expect(await copy.merge()).toMatchObject({ ok: false });
    expect(await onDisk(w.real.root)).toEqual({ "a.txt": "a2\n", "b.txt": "b2\n" });
    w.world.write = write;
    w.restart();
    expect(await w.copies.list(w.inWorkspace)).toMatchObject({ copies: [{ mergeStopped: true }] });
    // The workspace moves on before the last try.
    await put(w.real.root, { "a.txt": "a2\nand more\n" });
    expect(await copy.merge()).toMatchObject({ ok: true, changesTotal: 1 });
    expect(await onDisk(w.real.root)).toEqual({
      "a.txt": "a2\nand more\n",
      "b.txt": "b2\n",
      "c.txt": "new\n",
    });
    expect(await onDisk(copy.root)).toEqual(await onDisk(w.real.root));
    expect(await w.copies.list(w.inWorkspace)).toMatchObject({ copies: [{ mergeStopped: false }] });

    // Someone declines the rest of one that stopped. That stays the last answer
    // once the copy has nothing left to merge.
    w.world.write = stopAfterOneRead;
    await copy.put({ "b.txt": "b3\n", "c.txt": "c3\n" });
    expect(await copy.merge()).toMatchObject({ code: "stopped" });
    w.world.answer = async () => false;
    expect(await copy.merge()).toMatchObject({ code: "declined" });
    await copy.put({ "c.txt": "new\n" });
    expect(await copy.merge()).toMatchObject({ outcome: "nothing" });
    expect(await w.copies.list(w.inWorkspace)).toMatchObject({
      copies: [{ mergeStopped: false, lastMerge: { state: "declined" } }],
    });
  } finally {
    await w.real.stop();
  }
});

it.skipIf(engine.missing)(
  "takes in what the workspace did to merged files without a conflict",
  async () => {
    const collection = "name: Tasks\nproperties:\n  - name: Status\n    type: text\n";
    const w = await open(
      { "tasks/collection.yaml": collection, "tasks/one.md": "---\nStatus: Open\n---\nOne\n" },
      approve,
    );
    try {
      const copy = await w.create("work");
      await copy.put({ "tasks/two.md": "---\nStatus: Open\n---\nTwo\n", "blob.bin": Buffer.of(0) });
      expect(await copy.merge()).toMatchObject({ ok: true, changesTotal: 2 });
      await put(w.real.root, {
        "tasks/two.md": "---\nid: rec_2\nStatus: Done\n---\nTwo\n",
        "blob.bin": Buffer.of(0, 1),
        "tasks/one.md": null,
      });
      expect(await copy.update()).toMatchObject({ ok: true, updated: 3, conflicts: [] });
      expect(await copy.changes()).toEqual([]);
      expect(await onDisk(copy.root)).toEqual(await onDisk(w.real.root));

      // Both change a file that doesn't combine.
      await copy.put({ "blob.bin": Buffer.of(0, 2) });
      await put(w.real.root, { "blob.bin": Buffer.of(0, 3) });
      expect(await copy.update()).toMatchObject({ conflicts: ["blob.bin"] });
      expect(
        await w.copies.resolve({ file: "blob.bin", keep: "workspace" }, copy.here),
      ).toMatchObject({ ok: true, conflicts: [] });
      expect(await copy.changes()).toEqual([]);
      expect(await onDisk(copy.root)).toEqual(await onDisk(w.real.root));
    } finally {
      await w.real.stop();
    }
  },
);

it.skipIf(engine.missing)("keeps what a copy undoes after taking it in", async () => {
  const w = await open({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" }, approve);
  try {
    const copy = await w.create("work");
    await put(w.real.root, {
      "a.txt": "a2\n",
      "b.txt": null,
      "new.txt": "new\n",
      "new.bin": Buffer.of(0, 1),
    });
    expect(await copy.update()).toMatchObject({ ok: true, updated: 4, conflicts: [] });
    expect(await onDisk(copy.root)).toEqual(await onDisk(w.real.root));

    await copy.put({ "a.txt": "a\n", "b.txt": "b\n", "new.txt": null, "new.bin": null });
    await put(w.real.root, { "c.txt": "c2\n" });
    expect(await copy.update()).toMatchObject({ ok: true, updated: 1, conflicts: [] });
    expect(await copy.changes()).toEqual([
      "edited a.txt",
      "added b.txt",
      "deleted new.bin",
      "deleted new.txt",
    ]);

    // The workspace changes one of them again, so someone has to choose, and
    // chooses between files they have seen.
    await put(w.real.root, { "new.txt": "newer\n" });
    expect(await copy.update()).toMatchObject({ ok: true, updated: 0, conflicts: ["new.txt"] });
    await put(w.real.root, { "new.txt": "newest\n" });
    expect(await w.copies.resolve({ file: "new.txt", keep: "copy" }, copy.here)).toMatchObject({
      ok: false,
      code: "changed",
    });
    expect(await copy.update()).toMatchObject({ ok: true, updated: 0, conflicts: ["new.txt"] });
    expect(await w.copies.resolve({ file: "new.txt", keep: "copy" }, copy.here)).toMatchObject({
      ok: true,
      conflicts: [],
    });
    expect(await copy.merge()).toMatchObject({ ok: true, changesTotal: 4 });
    expect(await onDisk(w.real.root)).toEqual({
      "a.txt": "a\n",
      "b.txt": "b\n",
      "c.txt": "c2\n",
    });
  } finally {
    await w.real.stop();
  }
});

it.skipIf(engine.missing)(
  "carries a file that becomes a folder, another kind or another case",
  async () => {
    const w = await open(
      {
        shop: "a file\n",
        "site/index.html": "<p>\n",
        "data.txt": "text\n",
        "logo.bin": Buffer.of(0),
        "readme.md": "# Shop\n",
      },
      approve,
    );
    try {
      const copy = await w.create("work");
      await copy.put({ shop: null, "site/index.html": null });
      await rm(join(copy.root, "site"), { recursive: true });
      await copy.put({
        "shop/a.txt": "in a folder\n",
        site: "a file now\n",
        "data.txt": Buffer.of(0, 1, 2),
        "logo.bin": "text now\n",
      });
      await rename(join(copy.root, "readme.md"), join(copy.root, "README.md"));
      expect(await copy.merge()).toMatchObject({ ok: true });
      expect(await onDisk(w.real.root)).toEqual(await onDisk(copy.root));
      expect(await copy.changes()).toEqual([]);

      // Back again, from the workspace this time.
      await put(w.real.root, { "shop/a.txt": null, site: null });
      await rm(join(w.real.root, "shop"), { recursive: true });
      await put(w.real.root, {
        shop: "a file\n",
        "site/index.html": "<p>\n",
        "data.txt": "text\n",
        "logo.bin": Buffer.of(0),
      });
      expect(await copy.update()).toMatchObject({ ok: true, conflicts: [] });
      expect(await onDisk(copy.root)).toEqual(await onDisk(w.real.root));

      // The copy already has a folder where the workspace adds a file.
      await copy.put({ "plans/a.txt": "mine\n" });
      await put(w.real.root, { plans: "theirs\n" });
      expect(await copy.update()).toMatchObject({ ok: true, updated: 0, conflicts: ["plans"] });
      const take = () => w.copies.resolve({ file: "plans", keep: "workspace" }, copy.here);
      expect(await take()).toMatchObject({ ok: false, reason: expect.stringContaining("plans") });
      await rename(join(copy.root, "plans"), join(copy.root, "my plans"));
      expect(await take()).toMatchObject({ ok: true, conflicts: [] });
      expect(await copy.changes()).toEqual(["added my plans/a.txt"]);
    } finally {
      await w.real.stop();
    }
  },
);

it.skipIf(engine.missing)("merges into a note that is open, keeping typing it can't", async () => {
  const w = await open({ "note.md": "# Note\n\nOld line\n" }, approve);
  try {
    const copy = await w.create("work");
    await copy.put({ "note.md": "# Note\n\nNew line\n" });
    const note = await openNote(w.real.capture);
    w.world.answer = async () => {
      note.type("typed ");
      return true;
    };
    // The typing is saved first, so what was approved is out of date.
    expect(await copy.merge()).toMatchObject({ ok: false, code: "changed", paths: ["note.md"] });
    w.world.answer = approve;
    expect((await onDisk(w.real.root))["note.md"]).toContain("typed ");
    const again = await copy.merge();
    expect(again).toMatchObject({ ok: true, changesTotal: 1 });
    const merged = (await onDisk(w.real.root))["note.md"];
    expect(merged).toContain("typed ");
    expect(merged).toContain("New line");
  } finally {
    await w.real.stop();
  }
});
