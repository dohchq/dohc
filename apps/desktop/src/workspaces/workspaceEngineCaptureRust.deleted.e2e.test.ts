import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { engine, openDeletedDocument } from "./workspaceEngineCaptureRust.fixture";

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
