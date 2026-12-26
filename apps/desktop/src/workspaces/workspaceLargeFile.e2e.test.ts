import { createHash } from "node:crypto";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { requireEngineBinaryOrSkip } from "../testing/engineBinary";
import {
  createRealDaemonLifecycle,
  createRealDaemonWorkspaceSessions,
  REAL_DAEMON_DEADLINE_MS,
} from "../testing/realDaemonWorkspaceSessions";
import { createTestScratch } from "./testTemp";
import { waitForCapturedContents, waitForPathMoments } from "./waitForPathMoments";
import { duplicateWorkspaceFile } from "./workspaceDuplicate";
import { createWorkspaceEngineCapture } from "./workspaceEngineCapture";
import { deleteWorkspacePathByHand, moveWorkspacePathByHand } from "./workspaceFileMoves";
import { readLocalStateFrom } from "./workspaceLocalState";

const engine = requireEngineBinaryOrSkip();
const person = { kind: "human", humanId: "person" } as const;
const MB = 1024 * 1024;

// Bytes that never repeat, as a photo's or a video's do not.
function film(seed: string, size = 12 * MB): Buffer {
  const parts: Buffer[] = [];
  for (let n = 0; n * 64 < size; n++)
    parts.push(createHash("sha512").update(`${seed}:${n}`).digest());
  return Buffer.concat(parts).subarray(0, size);
}

it.skipIf(engine.missing)(
  "a large file keeps its History through Restore, a move, a copy and a delete",
  async () => {
    const rootPath = await createTestScratch("large-file-");
    const workspaceId = "large-file";
    const attachmentId = Symbol("large-file");
    const first = film("first");
    const edited = Buffer.concat([first.subarray(0, 6 * MB), film("edit", 1024), first]);
    await mkdir(join(rootPath, "clips"));
    await writeFile(join(rootPath, "clips/film.mp4"), first);
    const lifecycle = createRealDaemonLifecycle({ command: engine.require(), maxRestarts: 0 });
    await lifecycle.start();
    const sessions = createRealDaemonWorkspaceSessions(lifecycle);
    readLocalStateFrom(sessions);
    const capture = createWorkspaceEngineCapture({
      workspaceId,
      rootPath,
      attachmentId,
      rustEngineSessions: sessions,
      settleDebounceMs: 600_000,
    });
    const operation = {
      workspace: { workspaceId, rootPath, attachmentId },
      state: {},
      signal: new AbortController().signal,
      assertCurrent() {},
    };
    const withAdapter = <T>(work: (adapter: VersionedLiveAdapter) => Promise<T>) =>
      sessions.run({ workspaceId, rootPath, attachmentId }, (binding) =>
        work(new VersionedLiveAdapter(binding.client, binding.workspace, { workspaceId })),
      );
    const objectAt = (path: string) =>
      withAdapter(async (adapter) => {
        const found = await adapter.resolveFiles({
          workspaceId,
          versionId: "main",
          targets: [{ path }],
        });
        const result = found.results[0];
        return result?.status === "found" ? result.objectId : null;
      });
    const large = () => withAdapter(async (adapter) => (await adapter.largeFiles()).paths);
    const onDisk = (path: string) => readFile(join(rootPath, path));
    const options = {
      capture,
      requestId: "large-file-change",
      trashItem: (path: string) => rm(path),
      markDeleted() {},
    };
    try {
      await capture.flush();
      const placed = await withAdapter((adapter) =>
        adapter.trackLargeFile({ path: "clips/film.mp4", upgrade: true }),
      );
      await waitForCapturedContents(capture, "clips/film.mp4", first, 1);
      const { objectId } = placed;
      expect(await withAdapter((adapter) => adapter.largeFileSync(["unknown"]))).toEqual({
        unsent: [
          {
            path: "clips/film.mp4",
            objectId,
            versionId: "main",
            sha256: createHash("sha256").update(first).digest("hex"),
            byteLength: first.length,
          },
        ],
        missing: [],
      });

      await writeFile(join(rootPath, "clips/film.mp4"), edited);
      await waitForCapturedContents(capture, "clips/film.mp4", edited, 2);
      const [edit] = await waitForPathMoments(capture, "clips/film.mp4", 2);
      await capture.restoreFileToBeforeMoment(edit!.id, person);
      expect((await onDisk("clips/film.mp4")).equals(first)).toBe(true);
      expect(await objectAt("clips/film.mp4")).toBe(placed.objectId);

      // A Restore first keeps bytes no scan has seen.
      const [restore] = await waitForPathMoments(capture, "clips/film.mp4", 3);
      const unseen = film("unseen");
      await writeFile(join(rootPath, "clips/film.mp4"), unseen);
      await capture.restoreFileToBeforeMoment(restore!.id, person);
      expect((await onDisk("clips/film.mp4")).equals(edited)).toBe(true);
      const [, kept] = await waitForPathMoments(capture, "clips/film.mp4", 5);
      const saved = await capture.readMoment(kept!.id);
      expect(saved?.protected ? null : saved?.moment.payload.after.sha256).toBe(
        createHash("sha256").update(unseen).digest("hex"),
      );

      const moved = await moveWorkspacePathByHand(
        operation,
        { fromPath: "clips/film.mp4", toPath: "clips/final.mp4" },
        person,
        options,
      );
      expect(moved.path).toBe("clips/final.mp4");
      expect(await objectAt("clips/final.mp4")).toBe(placed.objectId);
      expect(await large()).toEqual(["clips/final.mp4"]);

      const copy = await duplicateWorkspaceFile(operation, "clips/final.mp4", person, capture);
      expect((await onDisk(copy.path)).equals(edited)).toBe(true);
      expect(await objectAt("clips/final.mp4")).toBe(placed.objectId);
      expect([...(await large())].sort()).toEqual([copy.path, "clips/final.mp4"].sort());

      await deleteWorkspacePathByHand(operation, "clips/final.mp4", person, options);
      expect(await objectAt("clips/final.mp4")).toBeNull();
      const [removed] = await waitForPathMoments(capture, "clips/final.mp4", 1);
      expect(removed?.operation).toBe("delete");
      await capture.restoreFileToBeforeMoment(removed!.id, person);
      expect((await onDisk("clips/final.mp4")).equals(edited)).toBe(true);
      expect(await large()).toContain("clips/final.mp4");
    } finally {
      capture.beginShutdown();
      await capture.stop().catch(() => undefined);
      await sessions.closeAll().catch(() => undefined);
      await lifecycle.stop();
    }
  },
  12 * REAL_DAEMON_DEADLINE_MS,
);
