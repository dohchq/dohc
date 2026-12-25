import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initializeAppDatabase } from "@dohc/app-backend-runtime";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { expect, it, vi } from "vitest";
import { isInside } from "../security/pathContainment";
import { collectionFiles } from "../testing/collectionFiles";
import { unguardedCollections } from "../testing/collectionsHolder";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import type { ReadPrivateCopyReviewResult } from "../ipc/privateCopyReviewOperations";
import { createWorkspaceFolder, movableWorkspaceFolder } from "./createWorkspaceFolder";
import { createLocalDatasetHost } from "./localDatasetHost";
import { createPrivateCopies } from "./privateCopies";
import type { ApprovedFiles } from "./privateCopyFiles";
import type { WorkspaceCollections } from "./privateCopyRecords";
import { createPrivateCopyReviews } from "./privateCopyReviews";
import { createTestScratch } from "./testTemp";
import { engine, openNote, openRealCapture, RESTORER } from "./workspaceEngineCaptureRust.fixture";
import { readLocalStateFrom } from "./workspaceLocalState";

// Each test starts several engines, and the longest takes 23 s on a busy PC.
vi.setConfig({ testTimeout: 60_000 });

const lines = (edits: Record<number, string> = {}) =>
  Array.from({ length: 30 }, (_, i) => edits[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

const LAYOUT = "canvas-0b8f6c1e-3d5a-4b7c-9e21-6a4f0d2c8b13/canvas.dohc.json";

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
// A person's answer to a review: whether to merge, or the files to leave out.
type Answer = (review: ReadPrivateCopyReviewResult) => Promise<boolean | number[]>;
async function open(files: Files, answer: Answer) {
  const home = await createTestScratch("dohc-copies-home-");
  const stateDir = join(home, "state");
  await mkdir(stateDir);
  const real = await openRealCapture("real");
  const trash: string[] = [];
  const questions: ReadPrivateCopyReviewResult[] = [];
  const world = {
    answer,
    write: (approved: ApprovedFiles): Promise<unknown> => real.capture.writeApprovedFiles(approved),
    closed: async (): Promise<void> => {},
    made: async (): Promise<void> => {},
    show: async (): Promise<void> => {},
    name: "Shop" as string | null,
    rootPath: real.root,
    roots: [real.root],
    records: null as WorkspaceCollections["local"],
  };
  readLocalStateFrom(real.sessions);
  const seen = new Set<string>();
  const reviews = createPrivateCopyReviews({
    changed: (workspaceId) => {
      for (const { reviewId } of reviews.list(workspaceId).reviews) {
        if (seen.has(reviewId)) continue;
        seen.add(reviewId);
        void (async () => {
          const review = await reviews.read(workspaceId, reviewId);
          questions.push(review);
          const said = await world.answer(review);
          const decision = said === false ? "decline" : "merge";
          const leaveOut = Array.isArray(said) ? said : undefined;
          await reviews.settle({ workspaceId, reviewId, decision, leaveOut });
        })();
      }
    },
    show: () => world.show(),
    report: (error) => {
      throw error;
    },
  });
  const make = () =>
    createPrivateCopies({
      file: () => join(stateDir, "private-copies.json"),
      workspaceName: () => world.name,
      workspaceRoots: () => world.roots,
      workspace: async (workspaceId) => ({
        workspaceId,
        name: "Shop",
        rootPath: world.rootPath,
        read: (work) => real.withEngine(work),
        collections: async () => ({
          local: world.records,
          synced: false,
          server: async () => null,
        }),
        write: async (approved) => void (await world.write(approved)),
      }),
      copiesHome: () => join(home, "copies"),
      stateDir: () => stateDir,
      createFolder: async (rootPath) => {
        const created = await createWorkspaceFolder({
          rootPath,
          homeDir: home,
          stateDir,
          computer: { id: "this-computer", name: "This computer" } as never,
          kind: "personal",
          newFolderOnly: true,
        });
        await world.made();
        return created;
      },
      copyFolder: (copy) => movableWorkspaceFolder({ ...copy, homeDir: home, stateDir }),
      openFolder: async ({ workspaceId, rootPath }, work) => {
        const folder = { workspaceId, rootPath, attachmentId: Symbol(workspaceId) };
        try {
          return await real.sessions.run(folder, ({ client, workspace }) =>
            work(new VersionedLiveAdapter(client, workspace, { workspaceId }), folder),
          );
        } finally {
          await real.sessions.closeWorkspace(folder);
          await world.closed();
        }
      },
      reviews,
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
    // Older than a moment, like most files. The engine rereads one that isn't.
    const before = new Date(Date.now() - 3_600_000);
    for (const path of Object.keys(files)) await utimes(join(real.root, path), before, before);
  } catch (error) {
    await real.stop();
    throw error;
  }
  return {
    real,
    trash,
    questions,
    world,
    home,
    stateDir,
    inWorkspace,
    get copies() {
      return copies;
    },
    // dohc quits and opens again: only the saved list is left.
    restart: () => void (copies = make()),
    async create(name: string, options: { empty?: boolean } = {}) {
      const made = await copies.create({ name, ...options }, inWorkspace);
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
const UNTRACKED_DIST = '[[rule]]\npath = "dist/**"\ntracked = false\n';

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
        [LAYOUT]: "{}\n",
      },
      approve,
    );
    try {
      const a = await w.create("first");
      const b = await w.create("second");
      expect(await onDisk(a.root)).toMatchObject({ "plan.md": lines(), "old.txt": "old\n" });
      expect(a.made.leftOut).toEqual([".env", LAYOUT]);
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
        [LAYOUT]: "{}\n",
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
      expect(await w.copies.list(w.inWorkspace)).toMatchObject({
        copies: [{ name: "first", state: "ready" }],
      });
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

it.skipIf(engine.missing)("tells a run that dohc asked, and later what a person said", async () => {
  const said = Promise.withResolvers<boolean>();
  const w = await open({ "a.txt": "a\n" }, () => said.promise);
  try {
    const run = { ...w.inWorkspace, runIn: "real" };
    const last = async () => {
      const list = await w.copies.list(run);
      return list.ok ? list.copies.map(({ lastMerge }) => lastMerge) : list;
    };
    const copy = await w.create("work");
    expect(await last()).toEqual([undefined]);
    const shop = { workspaceId: "real", name: "Shop" };
    const folder = resolve(dirname(copy.root));
    expect(await w.copies.forRun(shop, { eachUpTo: 1 })).toEqual({ folder, copies: ["work"] });
    expect(await w.copies.forRun(shop, { eachUpTo: 0 })).toBeNull();
    expect(await w.copies.merge({ name: "work" }, run)).toMatchObject({ outcome: "nothing" });
    expect(await last()).toEqual([undefined]);
    await copy.put({ "a.txt": "a2\n" });

    const asked = await w.copies.merge({ name: "work" }, run);
    expect(asked).toMatchObject({
      outcome: "asked",
      asked: [{ path: "a.txt", change: "edited" }],
      askedTotal: 1,
    });
    // It can ask again and hear the same. Another workspace's run can't, even in the copy.
    expect(await w.copies.merge({ name: "work" }, run)).toEqual(asked);
    const other = { cwd: copy.root, workspaceId: null, runIn: "other" };
    expect(await w.copies.merge({}, other)).toMatchObject({ code: "not-found" });
    expect(await w.copies.list(other)).toMatchObject({ copies: [] });
    expect(await w.copies.create({ name: "b" }, { ...run, runIn: "other" })).toMatchObject({
      code: "workspace",
    });
    expect(await last()).toEqual([{ askedAtMs: 1, state: "waiting" }]);
    expect(await onDisk(w.real.root)).toEqual({ "a.txt": "a\n" });

    said.resolve(true);
    await vi.waitFor(async () =>
      expect(await last()).toEqual([{ askedAtMs: 1, state: "merged", files: 1, leftOut: 0 }]),
    );
    expect(await onDisk(w.real.root)).toEqual({ "a.txt": "a2\n" });
    // The answer outlasts dohc, and the next one takes its place.
    w.restart();
    w.world.answer = async () => false;
    await copy.put({ "a.txt": "a3\n" });
    expect(await copy.merge()).toMatchObject({ code: "declined" });
    w.restart();
    expect(await last()).toMatchObject([
      { state: "declined", reason: expect.stringContaining("wasn't approved") },
    ]);

    // With no window to ask in, nobody was asked, and the last answer stays.
    w.world.answer = () => new Promise(() => {});
    w.world.show = async () => {
      throw new Error("no window");
    };
    expect(await w.copies.merge({ name: "work" }, run)).toMatchObject({ code: "failed" });
    expect(await last()).toMatchObject([{ state: "declined" }]);

    // A folder someone renamed leaves its place to the next copy, and still gets its rule.
    await rename(copy.root, join(folder, "draft"));
    expect(await w.create("work?")).toMatchObject({ root: copy.root });
    const both = await w.copies.forRun(shop, { eachUpTo: 2 });
    expect(both?.copies.sort()).toEqual(["draft", "work"]);
    // A long name's rule could make the command too long to start.
    await rename(join(folder, "draft"), join(folder, "d".repeat(65)));
    expect(await w.copies.forRun(shop, { eachUpTo: 2 })).toBeNull();
    w.world.roots = [dirname(folder)];
    expect(await w.copies.forRun(shop, {})).toBeNull();
  } finally {
    await w.real.stop();
  }
});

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
    // Another workspace's agent can't reach it, even once dohc lists that
    // workspace no more, nor can one whose folder is gone.
    const unlisted = join(dirname(w.real.root), "Blog");
    await createWorkspaceFolder({
      ...{ rootPath: unlisted, homeDir: w.home, stateDir: w.stateDir, kind: "personal" },
      computer: { id: "this-computer", name: "This computer" } as never,
    });
    await put(unlisted, { "notes/a.md": "a\n" });
    for (const caller of [
      { cwd: dirname(w.real.root), workspaceId: "other" },
      { cwd: join(unlisted, "notes"), workspaceId: null },
      { cwd: join(unlisted, "notes/a.md"), workspaceId: null },
      { cwd: `${w.real.root} moved`, workspaceId: null },
    ]) {
      expect(await w.copies.finish({ name: "Work", discard: true }, caller)).toMatchObject({
        code: "not-found",
      });
      expect(await w.copies.list(caller)).not.toMatchObject({ copies: [{ name: "Work" }] });
    }
    // Outside every workspace, a name only one copy has is enough.
    const outside = { cwd: dirname(w.real.root), workspaceId: null };
    expect(await w.copies.list(outside)).toMatchObject({ copies: [{ name: "Work" }] });
    expect(await w.copies.review({ name: "work" }, outside)).toMatchObject({ ok: true });
    // Commits made in the copy are work too, though dohc doesn't track them.
    await copy.put({ ".git/HEAD": "ref: refs/heads/main\n", "app/.git/HEAD": "ref: x\n" });
    expect(await copy.finish()).toMatchObject({ code: "unmerged", paths: [".git", "app/.git"] });
    for (const at of [".git", "app"]) await rm(join(copy.root, at), { recursive: true });
    // A workspace someone renamed goes by its new name.
    w.world.name = "Store";
    expect(await w.copies.list(w.inWorkspace)).toMatchObject({ copies: [{ workspace: "Store" }] });
    w.world.name = null;
    await expect(w.copies.refuseOpening(copy.root)).rejects.toThrow("a private copy of Shop");
    for (const at of [dirname(copy.root), join(copy.root, "not/made/yet")])
      await expect(w.copies.refuseOpening(at)).rejects.toThrow("a private copy of Shop");
    await w.copies.refuseOpening(w.real.root);

    // Finishing waits for a copy that is still being made.
    const making = w.copies.create({ name: "quick" }, w.inWorkspace);
    await expect
      .poll(async () => (await w.copies.list(w.inWorkspace)) as object)
      .toMatchObject({
        copies: [{ name: "Work" }, { name: "quick" }],
      });
    expect(await w.copies.finish({ name: "quick" }, w.inWorkspace)).toMatchObject({
      trashed: true,
    });
    expect(await making).toMatchObject({ ok: true });

    // dohc stopped while making it.
    const file = join(w.stateDir, "private-copies.json");
    const saved = await readFile(file, "utf8");
    await writeFile(file, saved.replace(/"baseVersionId": "[^"]+"/u, '"baseVersionId": null'));
    w.restart();
    expect(await w.copies.list(w.inWorkspace)).toMatchObject({ copies: [{ state: "incomplete" }] });
    expect(await copy.merge()).toMatchObject({ code: "failed" });
    expect(await copy.finish()).toMatchObject({ code: "unmerged" });
    await writeFile(file, saved);
    w.restart();

    // An agent saves a file, or another folder takes its place, as dohc finishes it.
    const whileFinishing = (work: () => Promise<void>) => {
      w.world.closed = async () => {
        w.world.closed = async () => {};
        await work();
      };
      return copy.finish();
    };
    const late = { "late.txt": "late\n" };
    expect(await whileFinishing(() => copy.put(late))).toMatchObject({ code: "changed" });
    expect(await onDisk(copy.root)).toMatchObject(late);
    await copy.put({ "late.txt": null });
    const repository = { ".git/HEAD": "ref: refs/heads/main\n" };
    expect(await whileFinishing(() => copy.put(repository))).toMatchObject({ code: "changed" });
    await rm(join(copy.root, ".git"), { recursive: true });
    const aside = `${copy.root} aside`;
    const others = [
      () => put(copy.root, { "other.txt": "other\n" }),
      // The same copy, restored from a backup.
      () => cp(aside, copy.root, { recursive: true, preserveTimestamps: true }),
    ];
    for (const other of others) {
      const swap = async () => {
        await rename(copy.root, aside);
        await other();
      };
      expect(await whileFinishing(swap)).toMatchObject({ ok: false });
      expect(w.trash).toHaveLength(1);
      await rm(copy.root, { recursive: true });
      await rename(aside, copy.root);
    }

    // Someone moved the folder away, then put another in its place.
    await rename(copy.root, `${copy.root} moved`);
    expect(await w.copies.list(w.inWorkspace)).toMatchObject({ copies: [{ state: "missing" }] });
    await expect(w.copies.refuseOpening(`${copy.root} moved`)).rejects.toThrow("a private copy");
    await put(copy.root, { ".dohc/manifest.json": "{" });
    expect(await w.copies.finish({ name: "work" }, w.inWorkspace)).toMatchObject({
      code: "failed",
    });
    expect(await w.copies.finish({ name: "work", discard: true }, w.inWorkspace)).toMatchObject({
      ok: true,
      trashed: false,
    });
    expect(w.trash).toHaveLength(1);
    expect(await w.copies.list(w.inWorkspace)).toEqual({ ok: true, copies: [] });
    await w.copies.refuseOpening(`${copy.root} moved`);
  } finally {
    await w.real.stop();
  }
});

it.skipIf(engine.missing)("makes a copy where no run can lead it elsewhere", async () => {
  const w = await open({ "notes/a.md": "a\n", "plan.md": "plan\n" }, approve);
  try {
    const { root } = await w.create("first");
    const elsewhere = join(w.home, "elsewhere");
    await mkdir(elsewhere);
    // A run can write in the folder its copies are in, so it can leave links there.
    const inFolder = async (link: string) => {
      const at = join(dirname(root), link);
      if (existsSync(dirname(at))) await symlink(elsewhere, at, "junction");
    };
    w.world.made = () => inFolder("work/notes");
    const copy = await w.create("work");
    expect(await readdir(elsewhere)).toEqual([]);
    expect(await onDisk(copy.root)).toEqual({ "notes/a.md": "a\n", "plan.md": "plan\n" });
    expect(await copy.update()).toMatchObject({ ok: true, updated: 0 });

    // Something takes its name while dohc fills it.
    w.world.made = () => inFolder("late");
    expect(await w.copies.create({ name: "late" }, w.inWorkspace)).toMatchObject({
      code: "failed",
      reason: expect.stringContaining("Something else took the place of"),
    });
    expect(await readdir(elsewhere)).toEqual([]);
    expect(w.trash).toHaveLength(1);
    expect((await readdir(join(w.home, "copies"))).length).toBe(1);
    expect(await w.copies.list(w.inWorkspace)).toMatchObject({
      copies: [{ name: "first" }, { name: "work", state: "ready" }],
    });
  } finally {
    await w.real.stop();
  }
});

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
