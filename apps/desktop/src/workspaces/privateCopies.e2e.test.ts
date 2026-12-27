import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { engine, RESTORER } from "./workspaceEngineCaptureRust.fixture";
import { lines, LAYOUT, put, onDisk, open, approve } from "./privateCopies.fixture";

// Each test starts several engines, and the longest takes 23 s on a busy PC.
vi.setConfig({ testTimeout: 60_000 });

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
