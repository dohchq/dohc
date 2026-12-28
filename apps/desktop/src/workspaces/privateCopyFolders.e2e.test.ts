import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { createWorkspaceFolder } from "./createWorkspaceFolder";
import { engine } from "./workspaceEngineCaptureRust.fixture";
import { put, onDisk, open, approve } from "./privateCopies.fixture";

// Each test starts several engines, and the longest takes 23 s on a busy PC.
vi.setConfig({ testTimeout: 60_000 });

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
