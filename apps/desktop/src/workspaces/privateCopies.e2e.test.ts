import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { expect, it } from "vitest";
import { createWorkspaceFolder, movableWorkspaceFolder } from "./createWorkspaceFolder";
import { createPrivateCopies, type MergeQuestion } from "./privateCopies";
import type { ApprovedFiles } from "./privateCopyFiles";
import { createTestScratch } from "./testTemp";
import { engine, openNote, openRealCapture, RESTORER } from "./workspaceEngineCaptureRust.fixture";

const lines = (edits: Record<number, string> = {}) =>
  Array.from({ length: 30 }, (_, i) => edits[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

type Files = Record<string, string | Buffer | null>;
async function put(root: string, files: Files): Promise<void> {
  for (const [path, value] of Object.entries(files)) {
    const at = join(root, path);
    if (value === null) await rm(at);
    else {
      await mkdir(dirname(at), { recursive: true });
      await writeFile(at, value);
    }
  }
}
async function onDisk(root: string, at = ""): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(join(root, at), { withFileTypes: true })) {
    if (entry.name === ".dohc") continue;
    const path = at ? `${at}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(found, await onDisk(root, path));
    else found[path] = (await readFile(join(root, path))).toString("latin1");
  }
  return found;
}

// A workspace on its real engine, and dohc's private copies of it.
async function open(files: Files, answer: (question: MergeQuestion) => Promise<boolean>) {
  const home = await createTestScratch("dohc-copies-home-");
  const stateDir = join(home, "state");
  await mkdir(stateDir);
  const real = await openRealCapture("real");
  const trash: string[] = [];
  const questions: MergeQuestion[] = [];
  const world = {
    answer,
    write: (approved: ApprovedFiles): Promise<unknown> => real.capture.writeApprovedFiles(approved),
  };
  const make = () =>
    createPrivateCopies({
      file: () => join(stateDir, "private-copies.json"),
      workspaceRoots: () => [real.root],
      workspace: async (workspaceId) => ({
        workspaceId,
        name: "Shop",
        rootPath: real.root,
        read: (work) => real.withEngine(work),
        write: async (approved) => void (await world.write(approved)),
      }),
      freeFolder: async (workspace, name) => join(home, "copies", workspace, name),
      createFolder: (rootPath) =>
        createWorkspaceFolder({
          rootPath,
          homeDir: home,
          stateDir,
          computer: { id: "this-computer", name: "This computer" } as never,
          kind: "personal",
          newFolderOnly: true,
        }),
      isCopyFolder: async (copy) =>
        (await movableWorkspaceFolder({ ...copy, homeDir: home, stateDir })) !== null,
      openFolder: async ({ workspaceId, rootPath }, work) => {
        const folder = { workspaceId, rootPath, attachmentId: Symbol(workspaceId) };
        try {
          return await real.sessions.run(folder, ({ client, workspace }) =>
            work(new VersionedLiveAdapter(client, workspace, { workspaceId })),
          );
        } finally {
          await real.sessions.closeWorkspace(folder);
        }
      },
      askToMerge: async (question) => {
        questions.push(question);
        return world.answer(question);
      },
      person: async () => RESTORER,
      trashItem: async (path) => {
        await rename(path, join(home, `trashed-${trash.length}`));
        trash.push(path);
      },
      now: () => 1,
    });
  let copies = make();
  const inWorkspace = { cwd: real.root, workspaceId: "real" };
  try {
    await put(real.root, files);
  } catch (error) {
    await real.stop();
    throw error;
  }
  return {
    real,
    trash,
    questions,
    world,
    stateDir,
    inWorkspace,
    get copies() {
      return copies;
    },
    // dohc quits and opens again: only the saved list is left.
    restart: () => void (copies = make()),
    async create(name: string) {
      const made = await copies.create({ name }, inWorkspace);
      if (!made.ok) throw new Error(made.reason);
      const here = { cwd: made.folder, workspaceId: null };
      return {
        made,
        root: made.folder,
        here,
        put: (changed: Files) => put(made.folder, changed),
        update: () => copies.update({}, here),
        review: () => copies.review({}, here),
        merge: () => copies.merge({}, here),
        finish: (discard?: boolean) => copies.finish({ name, discard }, inWorkspace),
        changes: async () => {
          const review = await copies.review({}, here);
          if (!review.ok) throw new Error(review.reason);
          return review.changes.map(({ change, path, from }) =>
            [change, from, path].filter(Boolean).join(" "),
          );
        },
      };
    },
  };
}
const approve = async () => true;

it.skipIf(engine.missing)(
  "merges what two copies changed, and keeps a clash in the copy until someone chooses",
  async () => {
    const pixels = randomBytes(4096);
    const photo = randomBytes(70_000);
    const w = await open(
      {
        "plan.md": lines(),
        "old.txt": "old\n",
        "tried.txt": "same\n",
        "logo.png": pixels,
        "notes/guide.md": "# Guide\n",
        "notes/index.md": "See [the guide](guide.md).\n",
        ".env": "TOKEN=workspace\n",
        "Shop.canvas.json": "{}\n",
      },
      approve,
    );
    try {
      const a = await w.create("first");
      const b = await w.create("second");
      expect(await onDisk(a.root)).toMatchObject({ "plan.md": lines(), "old.txt": "old\n" });
      expect(a.made.leftOut).toContain(".env");
      expect(existsSync(join(a.root, ".env"))).toBe(false);
      expect(await a.changes()).toEqual([]);

      await a.put({
        "plan.md": lines({ 2: "A changed line 2", 20: "A wants 20" }),
        "added/New.tsx": "export const added = true;\n",
        "added/photo.jpg": photo,
        "logo.png": photo,
        "old.txt": null,
        "tried.txt": "tried something\n",
        "scratch.txt": "for a moment\n",
        ".env": "TOKEN=copy\n",
      });
      await rename(join(a.root, "notes/guide.md"), join(a.root, "notes/handbook.md"));
      await a.put({ "notes/index.md": "See [the guide](handbook.md).\n" });
      expect(await a.changes()).toContain("edited tried.txt");
      await a.put({ "tried.txt": "same\n", "scratch.txt": null });
      await b.put({ "plan.md": lines({ 10: "B changed 10", 20: "B wants 20" }) });

      const review = await a.review();
      expect(review).toMatchObject({ ok: true, notMerged: [".env"], conflicts: [] });
      expect(await a.changes()).toEqual([
        "added added/New.tsx",
        "added added/photo.jpg",
        "edited logo.png",
        "moved notes/guide.md notes/handbook.md",
        "edited notes/index.md",
        "deleted old.txt",
        "edited plan.md",
      ]);
      expect(await a.merge()).toMatchObject({ ok: true, changesTotal: 7 });
      expect(w.questions).toHaveLength(1);
      expect(await onDisk(w.real.root)).toEqual({
        "plan.md": lines({ 2: "A changed line 2", 20: "A wants 20" }),
        "added/New.tsx": "export const added = true;\n",
        "added/photo.jpg": photo.toString("latin1"),
        "logo.png": photo.toString("latin1"),
        "tried.txt": "same\n",
        "notes/handbook.md": "# Guide\n",
        "notes/index.md": "See [the guide](handbook.md).\n",
        ".env": "TOKEN=workspace\n",
        "Shop.canvas.json": "{}\n",
      });
      expect(await a.changes()).toEqual([]);
      const { moments } = await w.real.capture.listMoments({ limit: 50 });
      expect(moments.find(({ path }) => path === "plan.md")).toMatchObject({
        authors: [RESTORER],
        metadata: { summary: 'Merged private copy "first"' },
      });

      // The second copy takes in the first one's work. Only line 20 clashes.
      expect(await b.merge()).toMatchObject({ ok: false, code: "conflicts", paths: ["plan.md"] });
      expect(w.questions).toHaveLength(1);
      expect(await b.review()).toMatchObject({ conflicts: ["plan.md"] });
      expect(await b.finish()).toMatchObject({ ok: false, code: "unmerged" });
      expect((await onDisk(b.root))["notes/handbook.md"]).toBe("# Guide\n");
      const combined = lines({ 2: "A changed line 2", 10: "B changed 10", 20: "Both want 20" });
      await b.put({ "plan.md": combined });
      expect(
        await w.copies.resolve({ name: "second", file: "plan.md", keep: "copy" }, w.inWorkspace),
      ).toMatchObject({ ok: true, conflicts: [] });
      expect(await b.changes()).toEqual(["edited plan.md"]);
      expect(await b.merge()).toMatchObject({ ok: true, changesTotal: 1 });
      expect((await onDisk(w.real.root))["plan.md"]).toBe(combined);
      expect(await b.finish()).toMatchObject({ ok: true, trashed: true });
      expect(w.trash).toEqual([b.root]);
      expect(await w.copies.list()).toMatchObject({ copies: [{ name: "first", state: "ready" }] });
    } finally {
      await w.real.stop();
    }
  },
);

it.skipIf(engine.missing)(
  "writes nothing when a person says no, or a file changes after they look",
  async () => {
    const w = await open({ "a.txt": "a\n", "b.txt": "b\n" }, async () => false);
    try {
      const copy = await w.create("work");
      await copy.put({ "a.txt": "a2\n", "b.txt": "b2\n", "c.txt": "new\n" });
      expect(await copy.merge()).toMatchObject({ ok: false, code: "declined" });

      // The workspace changes while the question is open.
      w.world.answer = async () => {
        expect(await copy.merge()).toMatchObject({ ok: false, code: "busy" });
        expect(await copy.finish(true)).toMatchObject({ ok: false, code: "busy" });
        await put(w.real.root, { "b.txt": "typed meanwhile\n", "c.txt": "mine\n" });
        return true;
      };
      expect(await copy.merge()).toMatchObject({
        ok: false,
        code: "changed",
        paths: ["b.txt", "c.txt"],
      });

      // The copy does.
      await put(w.real.root, { "b.txt": "b\n", "c.txt": null });
      w.world.answer = async () => {
        await copy.put({ "a.txt": "slipped in\n" });
        return true;
      };
      expect(await copy.merge()).toMatchObject({ ok: false, code: "changed" });
      expect(await onDisk(w.real.root)).toEqual({ "a.txt": "a\n", "b.txt": "b\n" });
    } finally {
      await w.real.stop();
    }
  },
);

it.skipIf(engine.missing)("finishes a merge that stopped partway", async () => {
  const w = await open({ "a.txt": "a\n", "b.txt": "b\n", "gone.txt": "gone\n" }, approve);
  try {
    const copy = await w.create("work");
    await copy.put({ "a.txt": "a2\n", "b.txt": "b2\n", "c.txt": "new\n", "gone.txt": null });
    const { write } = w.world;
    let reads = 0;
    w.world.write = (approved) =>
      write({
        ...approved,
        read: (file) => {
          if (++reads > 1) throw new Error("The disk is full.");
          return approved.read(file);
        },
      });
    const stopped = await copy.merge();
    expect(stopped).toMatchObject({ ok: false, code: "stopped" });
    expect(stopped).toMatchObject({ reason: expect.stringContaining("after 2 of 4 files") });
    w.world.write = write;
    w.restart();
    expect(await w.copies.list()).toMatchObject({ copies: [{ mergeStopped: true }] });
    // The workspace moves on before the second try.
    await put(w.real.root, { "a.txt": "a2\nand more\n" });
    expect(await copy.merge()).toMatchObject({ ok: true, changesTotal: 2 });
    expect(await onDisk(w.real.root)).toEqual({
      "a.txt": "a2\nand more\n",
      "b.txt": "b2\n",
      "c.txt": "new\n",
    });
    expect(await onDisk(copy.root)).toEqual(await onDisk(w.real.root));
    expect(await w.copies.list()).toMatchObject({ copies: [{ mergeStopped: false }] });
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
    note.type("typed ");
    // The typing is saved first, so what was approved is out of date.
    expect(await copy.merge()).toMatchObject({ ok: false, code: "changed", paths: ["note.md"] });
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

it.skipIf(engine.missing)("ends or refuses a copy it can't use, and never opens one", async () => {
  const w = await open({ "a.txt": "a\n" }, approve);
  try {
    const copy = await w.create("Work");
    expect(await w.copies.create({ name: "work" }, w.inWorkspace)).toMatchObject({
      code: "name-taken",
    });
    expect(await w.copies.create({ name: "nested" }, copy.here)).toMatchObject({
      code: "workspace",
    });
    expect(await w.copies.update({}, w.inWorkspace)).toMatchObject({ code: "not-found" });
    expect(await w.copies.update({ name: "other" }, w.inWorkspace)).toMatchObject({
      code: "not-found",
    });
    await expect(w.copies.refuseOpening(copy.root)).rejects.toThrow("a private copy of Shop");
    await w.copies.refuseOpening(w.real.root);

    // dohc stopped while making it.
    const file = join(w.stateDir, "private-copies.json");
    const saved = await readFile(file, "utf8");
    await writeFile(file, saved.replace(/"baseVersionId": "[^"]+"/u, '"baseVersionId": null'));
    w.restart();
    expect(await w.copies.list()).toMatchObject({ copies: [{ state: "incomplete" }] });
    expect(await copy.merge()).toMatchObject({ code: "failed" });

    // Someone moved the folder away, then put another in its place.
    await rename(copy.root, `${copy.root} moved`);
    expect(await w.copies.list()).toMatchObject({ copies: [{ state: "missing" }] });
    await mkdir(copy.root);
    expect(await w.copies.finish({ name: "work" }, w.inWorkspace)).toMatchObject({
      code: "failed",
    });
    expect(await w.copies.finish({ name: "work", discard: true }, w.inWorkspace)).toMatchObject({
      ok: true,
      trashed: false,
    });
    expect(w.trash).toEqual([]);
    expect(await w.copies.list()).toEqual({ ok: true, copies: [] });
  } finally {
    await w.real.stop();
  }
});
