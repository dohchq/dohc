import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exportPortableScene } from "@dohc/excalidraw-scene";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { liveInk } from "../renderer/canvas/canvasInk";
import { engine, openDeletedDocument, openRealCapture } from "./workspaceEngineCaptureRust.fixture";
import { waitForPathMoments } from "./waitForPathMoments";

it.skipIf(engine.missing)(
  "saves a deleted file again after its tab closed, and the close finishes",
  async () => {
    const deleted = await openDeletedDocument("recorded");
    try {
      await expect(deleted.session.close()).rejects.toThrow("conflict-stale-target");
      expect(existsSync(deleted.absolute)).toBe(false);
      expect(await deleted.drafts()).toEqual(["note.md: unsaved\nsaved\nbase\n"]);

      await expect(deleted.capture.saveDeletedFileAgain("note.md")).resolves.toBe(true);
      expect(await readFile(deleted.absolute, "utf8")).toBe("unsaved\nsaved\nbase\n");
      await expect(deleted.session.close()).resolves.toBeUndefined();
      await vi.waitFor(async () => expect(await deleted.drafts()).toEqual([]));

      await rm(deleted.absolute);
      await expect(deleted.capture.saveDeletedFileAgain("note.md")).resolves.toBe(false);
      expect(existsSync(deleted.absolute)).toBe(false);
    } finally {
      await deleted.stop();
    }
  },
  60_000,
);

const mark = (id: string) =>
  ({
    id,
    index: "a0",
    type: "line",
    x: 0,
    y: 0,
    width: 3,
    height: 4,
    points: [
      [0, 0],
      [3, 4],
    ],
    version: 1,
    versionNonce: 1,
    isDeleted: false,
  }) as never;

function drawingWith(id: string): string {
  const doc = new Y.Doc();
  liveInk(doc, "").write([mark(id)]);
  return exportPortableScene(doc);
}

// Whether History takes in the deletion before the drawing closes, or after.
it.skipIf(engine.missing).each([true, false])(
  "starts a new drawing where an unedited one was deleted while open (seen before its close: %s)",
  async (seen) => {
    const { root, capture, health, stop } = await openRealCapture(`deleted-drawing-${seen}`);
    const path = "Drawing.excalidraw";
    const absolute = join(root, path);
    const states: string[] = [];
    const open = () =>
      capture.openYDocSession({
        path,
        contentKind: "scene",
        onRemoteUpdate: () => undefined,
        onSaveState: (state) => states.push(state),
      });
    try {
      await writeFile(absolute, drawingWith("old"), "utf8");
      await waitForPathMoments(capture, path, 1);
      const session = await open();
      const seeDelete = async () => {
        capture.observeFileEvents([{ path, operation: "delete" }]);
        await health();
      };
      await rm(absolute);
      if (seen) await seeDelete();
      await session.close();
      if (!seen) await seeDelete();
      expect(states).not.toContain("error");
      expect(existsSync(absolute)).toBe(false);

      await capture.writeAuthoredFile(
        absolute,
        drawingWith("new"),
        { kind: "human", humanId: "local-person" },
        { createOnly: true },
      );
      const again = await open();
      const doc = new Y.Doc();
      Y.applyUpdate(doc, again.initialUpdate);
      expect(
        liveInk(doc, "")
          .current()
          .map(({ id }) => id),
      ).toEqual(["new"]);
      await again.close();
      expect(await readFile(absolute, "utf8")).not.toContain('"old"');
    } finally {
      await stop();
    }
  },
  60_000,
);
