import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { waitForPathMoments } from "./waitForPathMoments";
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
