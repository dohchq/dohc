import { open, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { REAL_DAEMON_DEADLINE_MS } from "../testing/realDaemonWorkspaceSessions";
import { outsideWriteCopies } from "./outsideWriteCopies";
import { readLocalStateFrom } from "./workspaceLocalState";
import { waitForPathMoments } from "./waitForPathMoments";
import { MAX_PRIVATE_PULL_BYTES } from "./workspaceEngineCaptureLimits";
import {
  engine,
  openRealCapture,
  openNote,
  RECOVERED_COPY,
} from "./workspaceEngineCaptureRust.fixture";

it
  .skipIf(engine.missing)
  .each(process.platform === "linux" ? ["film.mov"] : ["film.mov", "Film.mov"])(
  "a newer captured head at %s prevents moving the original on a stale delete",
  async (original) => {
    const home = await openRealCapture("stale-move");
    readLocalStateFrom(home.sessions);
    try {
      const path = "film.mov";
      const file = join(home.root, original);
      await writeFile(file, "latest");
      await waitForPathMoments(home.capture, original, 1);
      const copies = outsideWriteCopies({ ...home, rootPath: home.root });
      const beforeDelete = (limit: number) =>
        copies.beforeWrite(
          path,
          null,
          () => true,
          async () => false,
          async (diskSha256, keepAs, diskIdentity) => {
            return home.withEngine((client) =>
              client
                .materializeHeads([
                  {
                    path,
                    diskSha256,
                    pull: {
                      versionId: "main",
                      target: "delete",
                      keepOriginal: false,
                      moveOriginal: { diskIdentity, keepAs },
                    },
                  },
                ])
                .then((skipped) => (skipped?.includes(path) ? ("superseded" as const) : undefined)),
            );
          },
          limit,
        );
      if (process.platform === "win32") {
        // Windows pauses over the limit instead of moving the file to a synced sibling.
        await expect(beforeDelete(0)).rejects.toThrow(
          "Sync paused to protect film.mov (6 bytes). The private save limit is 0 bytes.",
        );
        expect(await readFile(file, "utf8")).toBe("latest");
        const checked = await beforeDelete(MAX_PRIVATE_PULL_BYTES);
        expect(checked).toMatchObject({ kept: false, useHead: true, keepPrivately: true });
        await home.withEngine((client) =>
          client.materializeHeads([
            {
              path,
              diskSha256: checked.diskSha256,
              pull: { versionId: "main", target: "delete", keepOriginal: true },
            },
          ]),
        );
      } else {
        await expect(beforeDelete(0)).resolves.toMatchObject({ kept: false, unchanged: true });
      }
      expect(await copies.list()).toEqual([]);
      expect(await readFile(file, "utf8")).toEqual("latest");
      expect(await readdir(home.root)).not.toContain("film (kept copy).mov");
    } finally {
      readLocalStateFrom(null);
      await home.stop();
    }
  },
  60000,
);

it.skipIf(engine.missing)(
  "rechecks the file named by a move receipt after an identical save and a lost reply",
  async () => {
    const home = await openRealCapture("kept-writer");
    const workspace = { ...home, rootPath: home.root };
    const film = join(home.root, "film.mov");
    const saved = join(home.root, "save.mov");
    const kept = "film (kept copy).mov";
    const temporary = ".dohc-write-123.tmp";
    readLocalStateFrom(home.sessions);
    try {
      await home.withEngine((client) =>
        client.replaceFile({ path: "film.mov", temporary, data: "local" }),
      );
      await writeFile(saved, "local");
      const editor = await open(saved, "a");
      try {
        const arrive = (save: boolean) =>
          outsideWriteCopies(workspace).beforeWrite(
            "film.mov",
            { sha256: "a".repeat(64) },
            () => true,
            async () => false,
            async (diskSha256, keepAs, diskIdentity) => {
              if (save) await rename(saved, film);
              await home.withEngine((client) =>
                client.replaceFile({
                  path: "film.mov",
                  temporary,
                  data: { bytes: Buffer.from("incoming"), diskSha256, keepAs, diskIdentity },
                }),
              );
              throw new Error("lost reply");
            },
          );
        await expect(arrive(true)).rejects.toThrow("conflict-stale-target");
        expect(await outsideWriteCopies(workspace).list()).toEqual([]);
        await home.withEngine((client) =>
          client.replaceFile({ path: kept, temporary, data: "other" }),
        );
        await editor.write(" edit");
        expect(await readFile(film, "utf8")).toBe("local edit");
        await expect(arrive(false)).rejects.toThrow("lost reply");
        const second = "film (kept copy 2).mov";
        expect(await outsideWriteCopies(workspace).list()).toEqual([
          ["film.mov", second, expect.any(String)],
        ]);
        await editor.write(" again");
        expect(await readFile(join(home.root, second), "utf8")).toBe("local edit again");
        expect(await readFile(join(home.root, kept), "utf8")).toBe("other");
        const state = outsideWriteCopies(workspace);
        await expect(
          state.beforeWrite(
            second,
            Buffer.from("new"),
            () => true,
            async () => true,
            async (diskSha256, keepAs, diskIdentity, moveReceiptId) => {
              expect(moveReceiptId).toBeTruthy();
              await home.withEngine((client) =>
                client.replaceFile({
                  path: second,
                  temporary,
                  data: {
                    bytes: Buffer.from("new"),
                    diskSha256,
                    keepAs,
                    diskIdentity,
                    moveReceiptId: moveReceiptId!,
                  },
                }),
              );
              await rename(join(home.root, keepAs), saved);
              throw new Error("lost reply");
            },
          ),
        ).rejects.toThrow("lost reply");
        expect(await outsideWriteCopies(workspace).list()).toEqual([]);
        await editor.write(" safely");
        expect(await readFile(saved, "utf8")).toBe("local edit again safely");
        expect(await readFile(join(home.root, second), "utf8")).toBe("new");
      } finally {
        await editor.close();
      }
    } finally {
      readLocalStateFrom(null);
      await home.stop();
    }
  },
  60_000,
);

it.skipIf(engine.missing).each(["switch", "merge", "merge after deletion"])(
  "a kept original survives a fork but its notice does not follow another version's file after a %s",
  async (operation) => {
    const home = await openRealCapture("kept-version");
    const { capture, root } = home;
    const workspace = { ...home, rootPath: root };
    const kept = "film (kept copy).mov";
    const incoming = operation === "merge after deletion" ? "Film (kept copy).mov" : kept;
    const file = join(root, incoming);
    readLocalStateFrom(home.sessions);
    try {
      const draft = (await capture.createVersion("Draft")).activeVersionId;
      await writeFile(file, "unrelated");
      await waitForPathMoments(capture, incoming, 1);
      await capture.switchVersion("main");
      if (operation === "merge after deletion") await capture.createVersion("Other");
      await writeFile(join(root, "film.mov"), "local");
      await outsideWriteCopies(workspace).beforeWrite(
        "film.mov",
        { sha256: "a".repeat(64) },
        () => true,
        async () => false,
        async (diskSha256, keepAs, diskIdentity) => {
          await home.withEngine((client) =>
            client.replaceFile({
              path: "film.mov",
              temporary: ".dohc-write-123.tmp",
              data: { bytes: Buffer.from("incoming"), diskSha256, keepAs, diskIdentity },
            }),
          );
        },
      );
      await home.withEngine((client) => client.reconcileCapture());
      await waitForPathMoments(capture, kept, 1);
      const notices = async () => (await capture.listKeptCopies()).outsideWriteCopies;
      const original = await notices();
      expect(original).toEqual([["film.mov", kept, expect.any(String)]]);
      if (operation !== "merge after deletion") {
        await capture.createVersion("Same");
        await capture.switchVersion("main");
        expect(await notices()).toEqual(original);
      }
      await expect(
        outsideWriteCopies(workspace).beforeWrite(
          kept,
          null,
          () => true,
          async () => true,
        ),
      ).rejects.toThrow("Move the kept copy");
      if (operation === "switch") {
        await capture.switchVersion(draft);
      } else if (operation === "merge after deletion") {
        // No intervening notice poll. Neither spelling exists when the
        // merge checks whether it can create the incoming file.
        await capture.switchVersion("main");
        await expect(readFile(join(root, kept))).rejects.toMatchObject({ code: "ENOENT" });
        await capture.mergeVersionIntoMain(draft);
      } else {
        await capture.mergeVersionIntoMain(draft);
        const { conflicts } = await capture.listOpenConflictsPage();
        expect(conflicts.map((conflict) => conflict.path)).toEqual([kept]);
        await capture.resolveConflict(conflicts[0]!.id, { kind: "apply-incoming" });
      }
      expect(await readFile(file, "utf8")).toBe("unrelated");
      expect(await notices()).toEqual([]);
      const reopened = outsideWriteCopies(workspace);
      expect(await reopened.list()).toEqual([]);
      await expect(
        reopened.beforeWrite(
          incoming,
          null,
          () => true,
          async () => true,
        ),
      ).resolves.toMatchObject({ kept: false });
    } finally {
      readLocalStateFrom(null);
      await home.stop();
    }
  },
  60_000,
);

it.skipIf(engine.missing)(
  "keeps the person's unsaved edit in a copy on reload after a rename outside dohc (#2463)",
  async () => {
    const opened = await openRealCapture("reload-unsaved-person-reload-rename", {
      settleDebounceMs: 60_000,
    });
    try {
      const absolute = join(opened.root, "note.md");
      await writeFile(absolute, "base\n", "utf8");
      await waitForPathMoments(opened.capture, "note.md", 1);
      const note = await openNote(opened.capture);
      note.type("typed ");
      await writeFile(absolute + ".tmp", "written outside dohc\n", "utf8");
      await rename(absolute + ".tmp", absolute);
      opened.capture.start();
      await vi.waitFor(() => expect(note.changedOutside).toEqual([true]), {
        timeout: REAL_DAEMON_DEADLINE_MS,
      });
      expect(note.text()).toBe("typed base\n");
      await note.session.close();
      const reopened = await openNote(opened.capture);
      expect(reopened.text()).toBe("written outside dohc\n");
      await reopened.session.close();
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
