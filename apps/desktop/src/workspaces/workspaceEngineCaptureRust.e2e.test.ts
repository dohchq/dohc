import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { patchFrontmatter } from "@dohc/ydoc-projection/frontmatter-map";
import {
  VersionedLiveAdapter,
  DaemonRefusalError,
  openEngineYdocProviderSession,
} from "@dohc/workspace-engine-client";
import { createWorkspaceEngineCapture as createAttachedWorkspaceEngineCapture } from "./workspaceEngineCapture";
import {
  createRealDaemonLifecycle,
  createRealDaemonWorkspaceSessions,
} from "../testing/realDaemonWorkspaceSessions";
import { createTestScratch } from "./testTemp";
import { deferred } from "../testing/deferred";
import { engine, openRealCapture } from "./workspaceEngineCaptureRust.fixture";

it.skipIf(engine.missing).each(["new editor", "existing editor", "retained lease"] as const)(
  "can work on the selected record during a folder import (%s)",
  async (scenario) => {
    const original = "Work by hand\n============\n\n* one\n* two\n";
    const paths = Array.from({ length: 20 }, (_, i) => `tasks/${String(i).padStart(2, "0")}.md`);
    const first = paths[0]!;
    const path = scenario === "retained lease" ? first : paths.at(-1)!;
    const release = deferred();
    const imported = new Set<string>();
    let retry = scenario === "retained lease";
    const errors: unknown[] = [];
    const { capture, withEngine, workspaceId, stop, root } = await openRealCapture(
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
    try {
      await withEngine(async (adapter) => {
        await adapter.ensureMainVersion({ workspaceId });
        for (const file of ["tasks/collection.yaml", ...paths]) {
          await adapter.writeTextFile({
            workspaceId,
            versionId: "main",
            path: file,
            publish: true,
            text: file.endsWith(".yaml") ? "fields: {}\n" : original,
            metadata: { origin: "api" },
          });
        }
      });
      const pending = () =>
        withEngine(async (adapter) => (await adapter.listPendingCollectionAdoptions()).adoptions);
      await expect
        .poll(async () => (await pending()).length, { timeout: 30000 })
        .toBe(paths.length);
      const selected = (await pending()).find((row) => row.filePath === path)!;
      if (scenario === "existing editor") editor = await open();
      capture.start();
      await expect.poll(() => imported.has(first), { timeout: 15000 }).toBe(true);
      const opening = editor ? Promise.resolve(editor) : open();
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
      await stop();
    }
  },
  90000,
);

it.skipIf(engine.missing)(
  "keeps each imported note's record identity when forking a version",
  async () => {
    const { capture, withEngine, workspaceId, stop, root } =
      await openRealCapture("import-version");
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

it.skipIf(engine.missing).each([true])(
  "preserves hand-made Markdown opened before adoption (later edit=%s)",
  async (laterEdit) => {
    const root = await createTestScratch("dohc-open-lossless-adoption-");
    const lifecycle = createRealDaemonLifecycle({ command: engine.require(), maxRestarts: 0 });
    await lifecycle.start();
    const sessions = createRealDaemonWorkspaceSessions(lifecycle);
    const workspace = {
      workspaceId: "open-lossless-adoption",
      rootPath: root,
      attachmentId: Symbol("lossless"),
    };
    const errors: unknown[] = [];
    const capture = createAttachedWorkspaceEngineCapture({
      ...workspace,
      rustEngineSessions: sessions,
      settleDebounceMs: 60_000,
      onError: (_context, error) => {
        errors.push(error);
      },
    });
    const original = "A setext heading\n================\n\n* first\n* second\n";
    try {
      const adapter = await sessions.run(
        workspace,
        async ({ client, workspace: handle }) =>
          new VersionedLiveAdapter(client, handle, { workspaceId: workspace.workspaceId }),
      );
      await adapter.ensureMainVersion({ workspaceId: workspace.workspaceId });
      for (const [path, text] of [
        ["tasks/collection.yaml", "fields: {}\n"],
        ["tasks/record.md", original],
      ]) {
        await adapter.writeTextFile({
          workspaceId: workspace.workspaceId,
          versionId: "main",
          path: path!,
          text: text!,
          publish: true,
          metadata: { origin: "api" },
        });
      }
      await expect
        .poll(async () => (await adapter.listPendingCollectionAdoptions()).adoptions.length, {
          timeout: 60_000,
        })
        .toBe(1);
      const session = await capture.openYDocSession({
        path: "tasks/record.md",
        contentKind: "richdoc",
        onRemoteUpdate: () => undefined,
      });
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
      }
      await capture.flush();
      await expect
        .poll(async () => (await adapter.listPendingCollectionAdoptions()).adoptions.length, {
          timeout: 60_000,
        })
        .toBe(0);
      const adopted = await readFile(join(root, "tasks/record.md"), "utf8");
      if (laterEdit) {
        expect(adopted).toBe(original);
        expect(session.doc.getMap("frontmatter").get("id")).toBeUndefined();
        expect((await adapter.queryCollectionRecords({ collectionPath: "tasks" })).records).toEqual(
          [],
        );
      } else {
        expect(adopted.replace(/^---\nid: [^\n]+\n---\n\n/, "")).toBe(original);
        expect(session.doc.getMap("frontmatter").get("id")).toBeTruthy();
        await session.settleNow();
        expect(await readFile(join(root, "tasks/record.md"), "utf8")).toBe(adopted);
      }
      expect(errors).toEqual([]);
      await session.close();
    } finally {
      await capture.stop().catch(() => undefined);
      await sessions.closeAll();
      await lifecycle.stop();
    }
  },
  120_000,
);
