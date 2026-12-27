import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readWorkspaceText } from "./workspaceAssets";
import type { CaptureVersionedTextStore } from "./workspaceEngineCaptureLiveStore";
import {
  type Harness,
  engine,
  harness,
  applyShareViewTextWrite,
  settleShareViewThroughOwner,
  replicationLogRows,
} from "./shareViewFileOps.fixture";

async function seedSharedFile(
  harnessed: Harness,
  path: string,
  text: string,
): Promise<{ momentId: string; contentHash: string }> {
  const main = await harnessed.store.ensureMainVersion({
    workspaceId: harnessed.workspaceId,
  });
  const written = await harnessed.store.writeTextFile({
    workspaceId: harnessed.workspaceId,
    versionId: main.id,
    path,
    text,
    metadata: { origin: "sync" },
  });
  await mkdir(join(harnessed.rootPath, "docs"), { recursive: true });
  await writeFile(join(harnessed.rootPath, path), text, "utf8");
  const read = await readWorkspaceText(harnessed.rootPath, path);
  if (read.contentHash === null) throw new Error("Seeded file has no content hash.");
  return { momentId: written.moment.id, contentHash: read.contentHash };
}

async function momentIdsFor(harnessed: Harness, path: string): Promise<string[]> {
  const page = await harnessed.store.listMoments({
    workspaceId: harnessed.workspaceId,
    limit: 100,
  });
  return page.moments.filter((moment) => moment.path === path).map((moment) => moment.id);
}

describe("share-view text writes through the real store", () => {
  it.skipIf(engine.missing)(
    "repairs a save interrupted after the store write instead of capturing stale disk bytes",
    async () => {
      const view = await harness("dohc-share-interrupted-write-");
      const path = "docs/note.md";
      const seeded = await seedSharedFile(view, path, "granter\n");
      const failingStore: CaptureVersionedTextStore = {
        ...view.store,
        async writeTextFile(input) {
          await view.store.writeTextFile(input);
          throw new Error("simulated crash after store write");
        },
      };

      await expect(
        applyShareViewTextWrite({
          workspaceId: view.workspaceId,
          rootPath: view.rootPath,
          relativePath: path,
          text: "recipient\n",
          expectedContentHash: seeded.contentHash,
          shareViewStore: () => failingStore,
        }),
      ).resolves.toMatchObject({ status: "written" });

      const momentsBeforeRecovery = await momentIdsFor(view, path);
      await expect(settleShareViewThroughOwner(view, view.store)).resolves.toEqual({
        capturedPaths: 0,
        repairedPaths: 1,
        unjournalablePaths: [],
      });
      expect(await momentIdsFor(view, path)).toEqual(momentsBeforeRecovery);
      await expect(readFile(join(view.rootPath, path), "utf8")).resolves.toBe("recipient\n");
      const main = await view.store.ensureMainVersion({
        workspaceId: view.workspaceId,
      });
      await expect(
        view.store.readTextFile({
          workspaceId: view.workspaceId,
          versionId: main.id,
          path,
        }),
      ).resolves.toMatchObject({ text: "recipient\n" });
    },
    60_000,
  );

  // The engine refuses most calls on a received share, so this one asks it.
  it.skipIf(engine.missing)(
    "writes what a stopped pull applied, once the engine has synced it",
    async () => {
      const view = await harness("dohc-share-stopped-pull-");
      const path = "docs/note.md";
      const seeded = await seedSharedFile(view, path, "granter\n");
      const records = join(view.rootPath, ".dohc", "local", "share-refresh");
      await mkdir(records, { recursive: true });
      const marker = join(records, "pull-in-flight.marker");
      await writeFile(marker, JSON.stringify({ projected: { [path]: seeded.contentHash } }));
      const main = await view.store.ensureMainVersion({ workspaceId: view.workspaceId });
      await view.store.writeTextFile({
        workspaceId: view.workspaceId,
        versionId: main.id,
        path,
        text: "granter again\n",
        metadata: { origin: "sync" },
      });
      const moments = await momentIdsFor(view, path);

      await expect(settleShareViewThroughOwner(view, view.store)).resolves.toMatchObject({
        capturedPaths: 0,
        repairedPaths: 1,
      });
      await expect(readFile(join(view.rootPath, path), "utf8")).resolves.toBe("granter again\n");
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await momentIdsFor(view, path)).toEqual(moments);
    },
    60_000,
  );

  it.skipIf(engine.missing)(
    "refuses a stale save before it journals anything",
    async () => {
      const view = await harness("dohc-share-stale-write-");
      const path = "docs/note.md";
      const seeded = await seedSharedFile(view, path, "granter\n");
      const journalBefore = replicationLogRows(view.rootPath);

      const result = await applyShareViewTextWrite({
        workspaceId: view.workspaceId,
        rootPath: view.rootPath,
        relativePath: path,
        text: "recipient\n",
        expectedContentHash: "0000000000000000000000000000000000000000000000000000000000000000",
        shareViewStore: () => view.store,
      });

      expect(result).toEqual({
        status: "conflict",
        currentContentHash: seeded.contentHash,
      });
      expect(
        await momentIdsFor(view, path),
        "journaling before the hash check sends the granter a change built on bytes the recipient never read",
      ).toEqual([seeded.momentId]);
      expect(replicationLogRows(view.rootPath)).toBe(journalBefore);
      await expect(readFile(join(view.rootPath, "docs", "note.md"), "utf8")).resolves.toBe(
        "granter\n",
      );
    },
    60_000,
  );
});
