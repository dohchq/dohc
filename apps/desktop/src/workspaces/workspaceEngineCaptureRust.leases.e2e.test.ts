import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as Y from "yjs";
import {
  createRealDaemonLifecycle,
  createRealDaemonWorkspaceSessions,
} from "../testing/realDaemonWorkspaceSessions";
import { createTestScratch } from "./testTemp";
import { waitForPathMoments } from "./waitForPathMoments";
import {
  createWorkspaceEngineCapture,
  engine,
  holdWithoutShareDelete,
} from "./workspaceEngineCaptureRust.fixture";

// A locked save, end to end through the real daemon. The save indicator
// reports the lock, and a file-locked settle re-arms itself with backoff, so
// the write lands when the external handle releases, with no further edit
// needed.
it.skipIf(engine.missing || process.platform !== "win32")(
  "surfaces a locked save and lands it by itself once the lock releases",
  async () => {
    const root = await createTestScratch("dohc-capture-rust-lock-");
    const lifecycle = createRealDaemonLifecycle({
      command: engine.require(),
      maxRestarts: 0,
    });
    await lifecycle.start();
    const sessions = createRealDaemonWorkspaceSessions(lifecycle);
    const errors: string[] = [];
    const capture = createWorkspaceEngineCapture({
      workspaceId: "capture-rust-lock",
      rootPath: root,
      rustEngineSessions: sessions,
      onError: (context) => errors.push(context),
    });
    const absolute = join(root, "note.md");
    let release: (() => Promise<void>) | null = null;
    try {
      await writeFile(absolute, "base\n", "utf8");
      await waitForPathMoments(capture, "note.md", 1);

      const states: string[] = [];
      const session = await capture.openYDocSession({
        path: "note.md",
        onRemoteUpdate: () => undefined,
        onSaveState: (state) => states.push(state),
      });
      const editor = new Y.Doc();
      Y.applyUpdate(editor, session.initialUpdate);
      const type = async (text: string) => {
        const before = Y.encodeStateVector(editor);
        editor.getText("plainText").insert(0, text);
        await session.applyLocalUpdate(Y.encodeStateAsUpdate(editor, before));
      };

      release = await holdWithoutShareDelete(absolute);
      await type("locked edit\n");

      // The item's first claim, refuted: the blocked save IS surfaced, and
      // named — the wire carries `file-locked` (Overloaded/afterBackoff), so
      // the editor gets its own state whose copy names the blocker instead
      // of advising another edit.
      await expect(session.settleNow()).rejects.toThrow();
      expect(states).toEqual(["saved", "settling", "file-locked"]);
      expect(errors).toEqual(["ydoc settle of note.md"]);
      expect(await readFile(absolute, "utf8")).toBe("base\n");

      // The retry can finish while the holder exits. Clear first so this test
      // does not erase the recovery state it is waiting for.
      states.length = 0;
      errors.length = 0;
      await release();
      release = null;

      // The item's second claim, closed: the provider retries the
      // settle on a doubling delay, so releasing the lock is followed by the
      // write landing BY ITSELF — no further edit. The retry replays the
      // durably pending materialization job through the idempotent settle.
      await expect.poll(() => states.includes("saved"), { timeout: 20_000 }).toBe(true);
      expect(await readFile(absolute, "utf8")).toBe("locked edit\nbase\n");
      expect(states).toContain("saved");

      states.length = 0;
      await type("second edit\n");
      await session.settleNow();
      expect(states).toEqual(["settling", "saved"]);
      expect(await readFile(absolute, "utf8")).toBe("second edit\nlocked edit\nbase\n");

      await expect(session.close()).resolves.toBeUndefined();
    } finally {
      await release?.();
      await capture.stop().catch(() => undefined);
      await sessions.closeAll().catch(() => undefined);
      await lifecycle.stop().catch(() => undefined);
    }
  },
  120_000,
);

// The half a refusal cannot answer, driven against the real daemon. Same
// deferred outside edit as above, but the user has unsettled edits when the
