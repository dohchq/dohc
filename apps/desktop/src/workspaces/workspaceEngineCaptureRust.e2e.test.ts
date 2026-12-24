import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { patchFrontmatter } from "@dohc/ydoc-projection/frontmatter-map";
import { DaemonRefusalError, openEngineYdocProviderSession } from "@dohc/workspace-engine-client";
import { deferred } from "../testing/deferred";
import { listChanges } from "../cli/listChanges";
import { engine, openRealCapture } from "./workspaceEngineCaptureRust.fixture";
import { WYSIWYG_MARKDOWN_THRESHOLD_BYTES } from "./workspaceTextLimits";

it
  .skipIf(engine.missing)
  .each([
    "new editor",
    "editing through an agent",
    "retained lease",
    "app quit",
    "version switch",
  ] as const)(
  "imports a folder without holding up a selected record or losing pending IDs (%s)",
  async (scenario) => {
    const original = "Work by hand\n============\n\n* one\n* two\n";
    const paths = Array.from({ length: 20 }, (_, i) => `tasks/${String(i).padStart(2, "0")}.md`);
    const first = paths[0]!;
    const path = scenario === "retained lease" ? first : paths.at(-1)!;
    const release = deferred();
    const imported = new Set<string>();
    let retry = scenario === "retained lease";
    const errors: unknown[] = [];
    const { capture, withEngine, workspaceId, sessions, stop, root } = await openRealCapture(
      "folder-import",
      {
        onError: (_, error) => errors.push(error),
        openRustYDocProviderSession: async (input) => {
          const provider = await openEngineYdocProviderSession(input);
          if (input.expectedObjectId) {
            imported.add(input.path);
            if (input.path === first) {
              await release.promise;
              const evict = provider.evict.bind(provider);
              provider.evict = async () => {
                if (retry) {
                  retry = false;
                  throw new DaemonRefusalError(
                    { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" },
                    undefined,
                  );
                }
                await evict();
              };
            }
          }
          return provider;
        },
      },
    );
    const open = () =>
      capture.openYDocSession({ path, contentKind: "richdoc", onRemoteUpdate: () => {} });
    let editor: Awaited<ReturnType<typeof open>> | undefined;
    let closing: Promise<void> | undefined;
    const pending = () =>
      withEngine(async (adapter) => (await adapter.listPendingCollectionAdoptions()).adoptions);
    async function seed(versionId: string, files: string[], body: string) {
      await withEngine(async (adapter) => {
        await adapter.ensureMainVersion({ workspaceId });
        for (const file of [...files, "tasks/collection.yaml"]) {
          await adapter.writeTextFile({
            workspaceId,
            versionId,
            path: file,
            publish: true,
            text: file.endsWith(".yaml") ? "fields: {}\n" : body,
            metadata: { origin: "api" },
          });
          if (file === path && scenario === "editing through an agent") editor = await open();
        }
      });
      await expect
        .poll(async () => (await pending()).length, { timeout: 30000 })
        .toBe(files.length);
      return (await pending()).find((row) => row.filePath === path)!;
    }
    try {
      const draft =
        scenario === "version switch"
          ? await seed(
              (await capture.createVersion("Draft")).activeVersionId,
              [first, path],
              "Draft only.\n",
            )
          : null;
      if (draft) await capture.switchVersion("main");
      const selected = await seed("main", paths, original);
      if (scenario === "editing through an agent") {
        const at = (filePath: string) =>
          withEngine(
            async (adapter) =>
              (await adapter.listPendingCollectionAdoptions({ filePath })).adoptions,
          );
        expect(await at("tasks/00a.md")).toEqual([]);
        expect(await at(path)).toEqual([selected]);
        const borrowed = await capture.openRecordSession(path);
        try {
          expect(editor!.doc.getMap("frontmatter").get("id")).toBe(selected.recordId);
        } finally {
          await borrowed.close();
        }
        return;
      }
      if (scenario === "new editor" || draft) await capture.flush({ watcherOnly: true });
      else capture.start();
      await expect.poll(() => imported.has(first), { timeout: 15000 }).toBe(true);
      if (scenario === "app quit") {
        capture.beginShutdown();
        sessions.beginShutdown();
        closing = stop();
        release.resolve();
        await closing;
        expect(await readFile(join(root, path), "utf8")).toBe(original);
        const next = await openRealCapture(workspaceId, {}, root);
        try {
          await next.capture.flush();
        } finally {
          await next.stop();
        }
        expect(await readFile(join(root, path), "utf8")).toContain("id: " + selected.recordId);
        expect(errors).toEqual([]);
        return;
      }
      if (draft) {
        // Both requests arrived during the first page on main. The new version
        // has its own note here and another one before the old cursor.
        const switching = capture.switchVersion(draft.versionId);
        const opening = open();
        release.resolve();
        await switching;
        editor = await opening;
        expect(editor.doc.getMap("frontmatter").get("id")).toBe(draft.recordId);
        await expect.poll(pending, { timeout: 15000 }).toEqual([]);
        expect(await readFile(join(root, path), "utf8")).toContain("Draft only.");
        await editor.close();
        editor = undefined;
        await capture.switchVersion("main");
        editor = await open();
        expect(editor.doc.getMap("frontmatter").get("id")).toBe(selected.recordId);
        expect(await readFile(join(root, path), "utf8")).toContain("id: " + selected.recordId);
        expect(errors).toEqual([]);
        return;
      }
      const opening = open();
      // Queue a full flush before the next page can be scheduled.
      const drained = capture.flush();
      release.resolve();
      editor = await opening;
      const id = editor.doc.getMap("frontmatter").get("id");
      const reachedTail = imported.has(paths.at(-2)!);
      await drained;
      expect({ id, reachedTail }).toEqual({ id: selected.recordId, reachedTail: false });
      expect(await pending()).toEqual([]);
      expect(
        (await readFile(join(root, path), "utf8")).replace(/^---\nid: [^\n]+\n---\n\n/, ""),
      ).toBe(original);
      expect(errors).toEqual([]);
    } finally {
      release.resolve();
      await editor?.close();
      await (closing ?? stop());
    }
  },
  90000,
);

it.skipIf(engine.missing)(
  "lists an agent every change to a home, one answer after another",
  async () => {
    const { capture, workspaceId, stop, root, withEngine } = await openRealCapture("list-changes");
    try {
      for (const text of ["One\n", "Two\n", "Three\n"]) {
        await writeFile(join(root, "note.md"), text);
        await writeFile(join(root, ".env"), `KEY=${text}`);
        await withEngine((client) => client.reconcileCapture());
        await capture.flush();
      }
      const { moments } = await capture.listMoments();
      expect(moments.some((moment) => moment.protected)).toBe(true);
      const expected = moments.filter((moment) => !moment.protected).map(({ id }) => id);
      expect(expected.length).toBeGreaterThanOrEqual(3);
      const newest = await capture.readMoment(expected[0]!);
      if (!newest || newest.protected) throw new Error("The note's change can't be read.");
      const { objectId } = newest.moment;
      for (const scope of [{}, { objectId }]) {
        const listed: string[] = [];
        for (let more = true; more;) {
          const answer = await listChanges(capture, {
            workspaceId,
            limit: 1,
            admitted: () => true,
            ...scope,
            ...(listed.length > 0 ? { before: listed.at(-1)! } : {}),
          });
          if ("status" in answer) throw new Error(answer.status);
          expect(answer.changes).toHaveLength(1);
          listed.push(answer.changes[0]!.id);
          more = answer.more;
        }
        expect(listed).toEqual(expected);
      }
    } finally {
      await stop();
    }
  },
  90000,
);

it.skipIf(engine.missing)(
  "keeps each imported note's record identity when forking a version",
  async () => {
    let busy = true;
    const { capture, withEngine, workspaceId, stop, root } = await openRealCapture(
      "import-version",
      {
        openRustYDocProviderSession: async (input) => {
          if (busy && input.path === "tasks/c.md") {
            throw new DaemonRefusalError(
              { code: "OVERLOADED", message: "engine-store-busy", retry: "afterBackoff" },
              undefined,
            );
          }
          return openEngineYdocProviderSession(input);
        },
      },
    );
    try {
      await withEngine(async (adapter) => {
        await adapter.ensureMainVersion({ workspaceId });
        for (const [path, text] of [
          ["tasks/collection.yaml", "fields: {}\n"],
          ["tasks/a.md", "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\n\nA\n"],
          ["tasks/b.md", "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\n\nB\n"],
          ["tasks/c.md", "C\n"],
        ] as const)
          await adapter.writeTextFile({
            workspaceId,
            versionId: "main",
            path,
            text,
            publish: true,
            metadata: { origin: "api" },
          });
      });
      const rows = () =>
        withEngine(async (adapter) =>
          (await adapter.queryCollectionRecords({ collectionPath: "tasks" })).records
            .map((row) => [row.path, row.id] as const)
            .sort(([a], [b]) => a.localeCompare(b)),
        );
      await expect.poll(rows, { timeout: 30000 }).toHaveLength(3);
      const original = await rows();
      expect(new Set(original.map(([, id]) => id)).size).toBe(3);
      const before = await capture.listVersions();
      await expect(capture.createVersion("Plan")).rejects.toThrow(/try again/i);
      expect(await capture.listVersions()).toEqual(before);
      expect(await rows()).toEqual(original);
      busy = false;
      const editor = await capture.openYDocSession({
        path: "tasks/c.md",
        contentKind: "richdoc",
        onRemoteUpdate: () => {},
      });
      try {
        expect(editor.doc.getMap("frontmatter").get("id")).toBe(
          original.find(([path]) => path === "tasks/c.md")![1],
        );
      } finally {
        await editor.close();
      }
      const draft = (await capture.createVersion("Plan")).activeVersionId;
      await capture.flush();
      await expect.poll(rows, { timeout: 30000 }).toEqual(original);
      await capture.switchVersion("main");
      await capture.flush();
      expect(await rows()).toEqual(original);
      await capture.mergeVersionIntoMain(draft);
      expect(await rows()).toEqual(original);
      for (const [path, id] of original) {
        expect(await readFile(join(root, path), "utf8")).toContain("id: " + id);
      }
    } finally {
      await stop();
    }
  },
  90000,
);

it
  .skipIf(engine.missing)
  .each(["plain ID", "padded delimiter", "long header", "no ID", "corrected during import"])(
  "protects a large note's identity when creating a version (%s)",
  async (spelling) => {
    const path = "Tasks/Long note.md";
    const duringImport = spelling === "corrected during import";
    const withId = spelling !== "no ID" && !duringImport;
    let correctOversizedNote: (() => Promise<void>) | undefined;
    const { capture, withEngine, workspaceId, root, stop } = await openRealCapture("large-record", {
      openRustYDocProviderSession: async (input) => {
        try {
          return await openEngineYdocProviderSession(input);
        } catch (error) {
          if (input.path === path) await correctOversizedNote?.();
          throw error;
        }
      },
    });
    const id = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const start = spelling === "padded delimiter" ? "--- \n" : "---\n";
    const extra = spelling === "long header" ? `# ${"a".repeat(16_384)}\n` : "";
    const header = withId ? `${start}${extra}id: ${id}\n---\n\n` : "";
    const text = header.padEnd(WYSIWYG_MARKDOWN_THRESHOLD_BYTES + 1, "x");
    const rows = () =>
      withEngine(async (adapter) =>
        (await adapter.queryCollectionRecords({ collectionPath: "Tasks" })).records.map(
          (row) => row.id,
        ),
      );
    try {
      await withEngine(async (adapter) => {
        await adapter.ensureMainVersion({ workspaceId });
        for (const [file, body] of [
          ["Tasks/collection.yaml", "fields: {}\n"],
          [path, text],
        ] as const) {
          await adapter.writeTextFile({
            workspaceId,
            versionId: "main",
            path: file,
            text: body,
            publish: true,
            metadata: { origin: "api" },
          });
        }
      });
      await expect.poll(rows, { timeout: 30000 }).toHaveLength(1);
      const ids = await rows();
      if (withId) expect(ids).toEqual([id]);
      else {
        const versions = await capture.listVersions();
        await expect(capture.createVersion("Draft")).rejects.toThrow(
          `${path}” is ${text.length} bytes. Shorten it to ${WYSIWYG_MARKDOWN_THRESHOLD_BYTES} bytes or less`,
        );
        expect(await capture.listVersions()).toEqual(versions);
        expect(await readFile(join(root, path), "utf8")).toBe(text);
        const fix = "Shorter note\n";
        const shorten = () => writeFile(join(root, path), fix);
        if (!duringImport) await shorten();
        else {
          // The watcher sees the correction after import tried the old file,
          // but before the first check that the folder and History agree.
          correctOversizedNote = async () => {
            await shorten();
            await expect
              .poll(
                () =>
                  withEngine(async (adapter) => {
                    await adapter.flushCapture();
                    return (await adapter.readTextFile({ workspaceId, versionId: "main", path }))
                      ?.text;
                  }),
                { timeout: 10000 },
              )
              .toBe(fix);
            correctOversizedNote = undefined;
          };
        }
      }
      const draft = (await capture.createVersion("Draft")).activeVersionId;
      expect(correctOversizedNote).toBeUndefined();
      await capture.updateVersionFromMain(draft);
      await capture.flush();
      await expect.poll(rows, { timeout: 30000 }).toEqual(ids);
      await capture.switchVersion("main");
      await capture.flush();
      expect(await rows()).toEqual(ids);
      const saved = await readFile(join(root, path), "utf8");
      if (withId) expect(saved).toBe(text);
      else expect(saved).toContain("id: " + ids[0]);
    } finally {
      await stop();
    }
  },
  90000,
);

it.skipIf(engine.missing).each([
  ["into Main", true],
  ["from Main", false],
] as const)(
  "keeps a link to a pending note when merging %s (source active: %s)",
  async (direction, active) => {
    const { capture, withEngine, workspaceId, root, stop } = await openRealCapture("merge-record");
    try {
      const draft = (await capture.createVersion("Draft")).activeVersionId;
      const intoMain = direction === "into Main";
      const [source, target] = intoMain ? [draft, "main"] : ["main", draft];
      const merge = () =>
        intoMain ? capture.mergeVersionIntoMain(draft) : capture.updateVersionFromMain(draft);
      if (source !== draft) await capture.switchVersion(source);
      const write = (path: string, text: string) =>
        withEngine((adapter) =>
          adapter.writeTextFile({
            workspaceId,
            versionId: source,
            path,
            text,
            publish: true,
            metadata: { origin: "api" },
          }),
        );
      const rows = () =>
        withEngine(
          async (adapter) =>
            (
              await adapter.queryCollectionRecords({
                collectionPath: "tasks",
                resolveRelations: true,
              })
            ).records,
        );
      await write(
        "tasks/collection.yaml",
        "fields:\n  related:\n    type: relation\n    collection: tasks\n    many: false\n",
      );
      await write("tasks/b.md", "Note B\n");
      await expect.poll(rows, { timeout: 30000 }).toHaveLength(1);
      const id = (await rows())[0]!.id;
      await write(
        "tasks/a.md",
        `---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\nrelated: ${id}\n---\nNote A\n`,
      );
      const linked = async () => {
        const records = await rows();
        return {
          id: records.find((r) => r.path === "tasks/b.md")?.id,
          target: records
            .find((r) => r.path === "tasks/a.md")
            ?.values.find((field) => field.field === "related")?.resolvedRelations[0]?.recordId,
        };
      };
      await expect.poll(linked, { timeout: 30000 }).toEqual({ id, target: id });
      if (!active) {
        await capture.switchVersion(target);
        const policy = join(root, ".dohc", "files.toml");
        for (const rules of ['[[rule]]\npath = "tasks/b.md"\ntracked = false\n', ""]) {
          await writeFile(policy, rules);
          await expect(merge()).rejects.toMatchObject({
            message: "History can’t read a note. Check the workspace’s file settings.",
          });
        }
        await writeFile(policy, "rule = []\n");
        await expect(merge()).rejects.toThrow(/switch to/i);
        expect(await withEngine((adapter) => adapter.listCollections())).toEqual({
          collections: [],
        });
        await capture.switchVersion(source);
        await capture.flush();
        await capture.switchVersion(target);
      }
      expect((await merge()).conflictCount).toBe(0);
      if (active) await capture.switchVersion(target);
      await capture.flush();
      expect(await linked()).toEqual({ id, target: id });
    } finally {
      await stop();
    }
  },
  90000,
);

it.skipIf(engine.missing).each([true, false])(
  "preserves hand-made Markdown when opening a new record or importing an open note (edited before import: %s)",
  async (laterEdit) => {
    const errors: unknown[] = [];
    const { root, capture, stop, workspaceId, withEngine } = await openRealCapture(
      "open-lossless-adoption",
      {
        settleDebounceMs: 60_000,
        onError: (_context, error) => errors.push(error),
      },
    );
    const original = "A setext heading\n================\n\n* first\n* second\n";
    try {
      await withEngine((adapter) => adapter.ensureMainVersion({ workspaceId }));
      const write = (path: string, text: string) =>
        withEngine((adapter) =>
          adapter.writeTextFile({
            workspaceId,
            versionId: "main",
            path,
            text,
            publish: true,
            metadata: { origin: "api" },
          }),
        );
      const pending = () =>
        withEngine(async (adapter) => (await adapter.listPendingCollectionAdoptions()).adoptions);
      const addCollection = async () => {
        await write("tasks/collection.yaml", "fields: {}\n");
        await expect.poll(pending, { timeout: 60_000 }).toHaveLength(1);
        return (await pending())[0]!.recordId;
      };
      await write("tasks/record.md", original);
      const expectedId = laterEdit ? undefined : await addCollection();
      const session = await capture.openYDocSession({
        path: "tasks/record.md",
        contentKind: "richdoc",
        onRemoteUpdate: () => undefined,
      });
      expect(session.doc.getMap("frontmatter").get("id")).toBe(expectedId);
      if (laterEdit) {
        await session.applyDecidedLocalUpdate(
          (doc) => {
            const scratch = new Y.Doc();
            try {
              Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
              const before = Y.encodeStateVector(scratch);
              patchFrontmatter(scratch, new Map([["Name", "Edited"]]));
              return Y.encodeStateAsUpdate(scratch, before);
            } finally {
              scratch.destroy();
            }
          },
          undefined,
          { idempotencyKey: "lossless-edit" },
        );
        await addCollection();
      }
      await capture.flush();
      await expect.poll(pending, { timeout: 60_000 }).toEqual([]);
      const adopted = await readFile(join(root, "tasks/record.md"), "utf8");
      if (laterEdit) {
        expect(adopted).toBe(original);
        expect(session.doc.getMap("frontmatter").get("id")).toBeUndefined();
        expect(
          (
            await withEngine((adapter) =>
              adapter.queryCollectionRecords({ collectionPath: "tasks" }),
            )
          ).records,
        ).toEqual([]);
      } else {
        expect(adopted.replace(/^---\nid: [^\n]+\n---\n\n/, "")).toBe(original);
        expect(session.doc.getMap("frontmatter").get("id")).toBeTruthy();
        await session.settleNow();
        expect(await readFile(join(root, "tasks/record.md"), "utf8")).toBe(adopted);
      }
      expect(errors).toEqual([]);
      await session.close();
    } finally {
      await stop();
    }
  },
  120_000,
);
