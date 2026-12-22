import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { VersionFilesError } from "@dohc/workspace-engine-client";
import { expect, it } from "vitest";
import * as Y from "yjs";
import {
  engine,
  holdWithoutShareDelete,
  openRealCapture,
} from "./workspaceEngineCaptureRust.fixture";

// Only Windows lets a program keep others from replacing a file.
it.skipIf(engine.missing || process.platform !== "win32")(
  "names the file another program holds, and switches once it closes",
  async () => {
    const { capture, root, stop } = await openRealCapture("version-held-files");
    const file = (path: string) => join(root, path);
    const outcome = async (change: Promise<unknown>) => {
      const error = await change.then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(VersionFilesError);
      return (error as VersionFilesError).outcome;
    };
    const openFile = (path: string) => ({
      kind: "blocked",
      files: [{ reason: "open", count: 1, files: [{ path }] }],
    });
    const active = async () => (await capture.listVersions()).activeVersionId;
    let release: (() => Promise<void>) | null = null;
    try {
      await writeFile(file("plan.md"), "Main plan\n");
      await writeFile(file("note.md"), "Main note\n");
      await capture.flush();
      const draft = (await capture.createVersion("Draft")).activeVersionId;
      await writeFile(file("plan.md"), "Draft plan\n");

      release = await holdWithoutShareDelete(file("plan.md"));
      expect(await outcome(capture.switchVersion("main"))).toEqual(openFile("plan.md"));
      expect(await active()).toBe(draft);
      await release();
      release = null;

      // A note open in dohc saves its own file before the engine looks.
      const note = await capture.openYDocSession({
        path: "note.md",
        onRemoteUpdate: () => undefined,
      });
      const editor = new Y.Doc();
      Y.applyUpdate(editor, note.initialUpdate);
      release = await holdWithoutShareDelete(file("note.md"));
      const before = Y.encodeStateVector(editor);
      editor.getText("plainText").insert(0, "Typed in Draft\n");
      await note.applyLocalUpdate(Y.encodeStateAsUpdate(editor, before));
      expect(await outcome(capture.switchVersion("main"))).toEqual(openFile("note.md"));
      expect(await outcome(capture.createVersion("Ideas"))).toEqual(openFile("note.md"));
      expect(await active()).toBe(draft);
      expect((await capture.listVersions()).versions.map(({ name }) => name)).not.toContain(
        "Ideas",
      );
      await release();
      release = null;

      await capture.switchVersion("main");
      expect(await readFile(file("plan.md"), "utf8")).toBe("Main plan\n");
      expect(await readFile(file("note.md"), "utf8")).toBe("Main note\n");
      const finished = { activeVersionId: "main", changedFileCount: 0 };
      expect(await capture.finishVersionSwitch("main")).toEqual(finished);
      expect(await capture.finishVersionSwitch(draft)).toBeNull();
      await capture.switchVersion(draft);
      expect(await readFile(file("plan.md"), "utf8")).toBe("Draft plan\n");
      expect(await readFile(file("note.md"), "utf8")).toBe("Typed in Draft\nMain note\n");
    } finally {
      await release?.();
      await stop();
    }
  },
  120_000,
);
