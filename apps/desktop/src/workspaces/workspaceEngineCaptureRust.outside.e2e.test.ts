import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { REAL_DAEMON_DEADLINE_MS } from "../testing/realDaemonWorkspaceSessions";
import { waitForPathMoments } from "./waitForPathMoments";
import {
  engine,
  openRealCapture,
  writeOutside,
  openNote,
  RECOVERED_COPY,
} from "./workspaceEngineCaptureRust.fixture";

it.skipIf(engine.missing).each([["person", "reload", "rename"]] as const)(
  "keeps the %s's unsaved edit in a copy on %s after a %s write outside dohc (#2463)",
  async (author, action, style) => {
    const opened = await openRealCapture(`reload-unsaved-${author}-${action}-${style}`, {
      settleDebounceMs: 60_000,
    });
    try {
      const absolute = join(opened.root, "note.md");
      await writeFile(absolute, "base\n", "utf8");
      await waitForPathMoments(opened.capture, "note.md", 1);
      const note = await openNote(opened.capture);
      note.type("typed ", author);
      await writeOutside(absolute, "written outside dohc\n", style);
      opened.capture.start();
      await vi.waitFor(() => expect(note.changedOutside).toEqual([true]), {
        timeout: REAL_DAEMON_DEADLINE_MS,
      });
      expect(note.text()).toBe("typed base\n");
      await note.session.close();
      if (action === "reload") {
        const reopened = await openNote(opened.capture);
        expect(reopened.text()).toBe("written outside dohc\n");
        await reopened.session.close();
      }
      expect(await readFile(absolute, "utf8")).toBe("written outside dohc\n");
      const copies = (await readdir(opened.root)).filter((name) => RECOVERED_COPY.test(name));
      expect(copies).toHaveLength(1);
      expect(await readFile(join(opened.root, copies[0]!), "utf8")).toBe("typed base\n");
      expect(await opened.withEngine((engine) => engine.watcherStatus())).toMatchObject({
        degraded: false,
        deferredWrites: [],
      });
    } finally {
      await opened.stop();
    }
  },
  60_000,
);

it.skipIf(engine.missing)(
  "writes accepted typing when the workspace restarts with the note closed",
  async () => {
    const opened = await openRealCapture("closed-note-restart", { settleDebounceMs: 60_000 });
    let restarted: Awaited<ReturnType<typeof openRealCapture>> | undefined;
    try {
      const file = join(opened.root, "note.md");
      await writeFile(file, "base\n");
      await waitForPathMoments(opened.capture, "note.md", 1);
      const note = await openNote(opened.capture);
      const before = Y.encodeStateVector(note.editor);
      note.editor.getText("plainText").insert(0, "typed ");
      await new Promise<void>((accepted) =>
        note.session.applyLocalUpdate(Y.encodeStateAsUpdate(note.editor, before), accepted),
      );
      await opened.stopEngine();
      expect(await readFile(file, "utf8")).toBe("base\n");
      restarted = await openRealCapture(opened.workspaceId, {}, opened.root);
      await restarted.health();
      await vi.waitFor(async () => expect(await readFile(file, "utf8")).toBe("typed base\n"), {
        timeout: REAL_DAEMON_DEADLINE_MS,
      });
    } finally {
      await restarted?.stop();
      await opened.stop();
    }
  },
  60_000,
);
