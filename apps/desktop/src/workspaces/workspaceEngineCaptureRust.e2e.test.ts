import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openEngineYdocProviderSession } from "@dohc/workspace-engine-client";
import { deferred } from "../testing/deferred";
import { engine, openRealCapture } from "./workspaceEngineCaptureRust.fixture";
import { WYSIWYG_MARKDOWN_THRESHOLD_BYTES } from "./workspaceTextLimits";

it.skipIf(engine.missing).each(["app quit", "version switch"] as const)(
  "imports a folder without holding up a selected record or losing pending IDs (%s)",
  async (scenario) => {
    const original = "Work by hand\n============\n\n* one\n* two\n";
    const paths = Array.from({ length: 20 }, (_, i) => `tasks/${String(i).padStart(2, "0")}.md`);
    const first = paths[0]!;
    const path = paths.at(-1)!;
    const release = deferred();
    const imported = new Set<string>();
    const errors: unknown[] = [];
    const { capture, withEngine, workspaceId, sessions, stop, root } = await openRealCapture(
      "folder-import",
      {
        onError: (_, error) => errors.push(error),
        openRustYDocProviderSession: async (input) => {
          const provider = await openEngineYdocProviderSession(input);
          if (input.expectedObjectId) {
            imported.add(input.path);
            if (input.path === first) await release.promise;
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
      if (draft) await capture.flush({ watcherOnly: true });
      else capture.start();
      await expect.poll(() => imported.has(first), { timeout: 15000 }).toBe(true);
      if (!draft) {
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
    } finally {
      release.resolve();
      await editor?.close();
      await (closing ?? stop());
    }
  },
  90000,
);

it.skipIf(engine.missing)(
  "protects a large note's identity when creating a version",
  async () => {
    const path = "Tasks/Long note.md";
    const { capture, withEngine, workspaceId, root, stop } = await openRealCapture("large-record");
    const text = "x".repeat(WYSIWYG_MARKDOWN_THRESHOLD_BYTES + 1);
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
      const versions = await capture.listVersions();
      await expect(capture.createVersion("Draft")).rejects.toThrow(
        `${path}” is ${text.length} bytes. Shorten it to ${WYSIWYG_MARKDOWN_THRESHOLD_BYTES} bytes or less`,
      );
      expect(await capture.listVersions()).toEqual(versions);
      expect(await readFile(join(root, path), "utf8")).toBe(text);
      await writeFile(join(root, path), "Shorter note\n");
      const draft = (await capture.createVersion("Draft")).activeVersionId;
      await capture.updateVersionFromMain(draft);
      await capture.flush();
      await expect.poll(rows, { timeout: 30000 }).toEqual(ids);
      await capture.switchVersion("main");
      await capture.flush();
      expect(await rows()).toEqual(ids);
      expect(await readFile(join(root, path), "utf8")).toContain("id: " + ids[0]);
    } finally {
      await stop();
    }
  },
  90000,
);

it.skipIf(engine.missing)(
  "keeps a link to a pending note when merging from Main",
  async () => {
    const { capture, withEngine, workspaceId, root, stop } = await openRealCapture("merge-record");
    try {
      const draft = (await capture.createVersion("Draft")).activeVersionId;
      const merge = () => capture.updateVersionFromMain(draft);
      await capture.switchVersion("main");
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
      await capture.switchVersion(draft);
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
      await capture.switchVersion("main");
      await capture.flush();
      await capture.switchVersion(draft);
      expect((await merge()).conflictCount).toBe(0);
      await capture.flush();
      expect(await linked()).toEqual({ id, target: id });
    } finally {
      await stop();
    }
  },
  90000,
);

it.skipIf(engine.missing)(
  "preserves hand-made Markdown when opening a new record",
  async () => {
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
      await write("tasks/record.md", original);
      await write("tasks/collection.yaml", "fields: {}\n");
      await expect.poll(pending, { timeout: 60_000 }).toHaveLength(1);
      const { recordId } = (await pending())[0]!;
      const session = await capture.openYDocSession({
        path: "tasks/record.md",
        contentKind: "richdoc",
        onRemoteUpdate: () => undefined,
      });
      expect(session.doc.getMap("frontmatter").get("id")).toBe(recordId);
      await capture.flush();
      await expect.poll(pending, { timeout: 60_000 }).toEqual([]);
      const adopted = await readFile(join(root, "tasks/record.md"), "utf8");
      expect(adopted.replace(/^---\nid: [^\n]+\n---\n\n/, "")).toBe(original);
      expect(session.doc.getMap("frontmatter").get("id")).toBeTruthy();
      await session.settleNow();
      expect(await readFile(join(root, "tasks/record.md"), "utf8")).toBe(adopted);
      expect(errors).toEqual([]);
      await session.close();
    } finally {
      await stop();
    }
  },
  120_000,
);
