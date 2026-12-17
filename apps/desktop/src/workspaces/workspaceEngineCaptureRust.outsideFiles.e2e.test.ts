import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { waitForPathMoments } from "./waitForPathMoments";
import { RESTORE_REFUSAL_WORDS } from "../ipc/errorWords";
import { engine, openRealCapture } from "./workspaceEngineCaptureRust.fixture";

it.skipIf(engine.missing)(
  "records a deferred outside write after the daemon restarts (#2463)",
  async () => {
    const opened = await openRealCapture("deferred-write-restart", { settleDebounceMs: 60_000 });
    let restarted: Awaited<ReturnType<typeof openRealCapture>> | undefined;
    try {
      await writeFile(join(opened.root, "note.md"), "base\n");
      await waitForPathMoments(opened.capture, "note.md", 1);
      await opened.capture.openYDocSession({
        path: "note.md",
        contentKind: "plaintext",
        onRemoteUpdate: () => undefined,
      });
      await writeFile(join(opened.root, "note.md"), "outside before restart\n");
      expect.soft(await opened.health()).toEqual({ newestMoment: "read", health: null });
      await opened.stopEngine();
      restarted = await openRealCapture("deferred-write-restart", {}, opened.root);
      const moments = await waitForPathMoments(restarted.capture, "note.md", 2);
      // Startup may also retain the abandoned Y.Doc as a recovery moment.
      // The outside bytes themselves must be captured exactly once.
      const texts = await Promise.all(
        moments
          .filter((moment) => moment.metadata.origin === "local-file")
          .map(async (moment) => {
            const detail = await restarted!.capture.readMoment(moment.id);
            return detail?.protected === false ? detail.moment.payload.after?.text : undefined;
          }),
      );
      expect(texts).toEqual(["outside before restart\n", "base\n"]);
      expect(await restarted.health()).toEqual({ newestMoment: "read", health: null });
      expect(await readFile(join(opened.root, "note.md"), "utf8")).toBe("outside before restart\n");
    } finally {
      await restarted?.stop();
      await opened.stop();
    }
  },
  60_000,
);

it.skipIf(engine.missing)(
  "History keeps a replacement at a deleted note’s path and can remove and undo its own creation",
  async () => {
    const { root, capture, stop } = await openRealCapture("outside-replacement");
    const path = "Forecast.md";
    const file = join(root, path);
    const person = { kind: "human", humanId: "person" } as const;
    try {
      await writeFile(file, "Saturday\n");
      const [original] = await waitForPathMoments(capture, path, 1);
      await unlink(file);
      await waitForPathMoments(capture, path, 2);
      await writeFile(file, "Sunday\n");
      const [replacement] = await waitForPathMoments(capture, path, 3);
      await writeFile(file, "Sunday at two\n");
      await waitForPathMoments(capture, path, 4);

      await expect(capture.restoreFileToBeforeMoment(original!.id, person)).rejects.toThrow(
        RESTORE_REFUSAL_WORDS["path-collision"],
      );
      expect(await readFile(file, "utf8")).toBe("Sunday at two\n");
      const removed = await capture.restoreFileToBeforeMoment(replacement!.id, person);
      await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
      await capture.restoreFileToBeforeMoment(removed.restoredMomentId, person);
      expect(await readFile(file, "utf8")).toBe("Sunday at two\n");
    } finally {
      await stop();
    }
  },
  60_000,
);
