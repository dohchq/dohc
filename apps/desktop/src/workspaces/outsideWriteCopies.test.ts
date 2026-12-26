import { createHash } from "node:crypto";
import {
  appendFile,
  lstat,
  open,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openedLocalState } from "../testing/preparedLocalState";
import { createTestScratch } from "./testTemp";
import { outsideWriteCopies, OutsideWriteCopyError } from "./outsideWriteCopies";
import * as durableFiles from "../atomicReplaceFile";

vi.mock("../atomicReplaceFile", { spy: true });
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

async function setup() {
  const recorded = new Map<string, string>();
  const isRecorded = async (path: string, sha256: string) => recorded.get(path) === sha256;
  const rootPath = await createTestScratch("outside-copy-");
  const workspace = { workspaceId: "outside-copy", rootPath };
  await openedLocalState(workspace);
  return { rootPath, workspace, recorded, isRecorded, copies: outsideWriteCopies(workspace) };
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

describe("materialization keeps outside bytes before replacement", () => {
  it("keeps bytes with a different baseline and rediscovers the copy after restart", async () => {
    const { rootPath, workspace, copies, recorded, isRecorded } = await setup();
    await writeFile(join(rootPath, "n.md"), Buffer.from([65, 255, 0, 10]));
    recorded.set("n.md", hash("BASE"));
    await copies.beforeWrite("n.md", Buffer.from("OWNER-1"), () => true, isRecorded);
    const rows = await outsideWriteCopies(workspace).list();
    expect(rows).toEqual([["n.md", "n (kept copy).md", expect.any(String)]]);
    expect(await readFile(join(rootPath, rows[0]![1]))).toEqual(Buffer.from([65, 255, 0, 10]));
    expect(await readFile(join(rootPath, "n.md"))).toEqual(Buffer.from([65, 255, 0, 10]));
    await copies.beforeWrite("n.md", Buffer.from("OWNER-1"), () => true, isRecorded);
    expect(await copies.list()).toEqual(rows);
  });

  it.each([true, false])(
    "after an interrupted move only reports the original as a kept copy (moved: %s)",
    async (moved) => {
      const { rootPath, workspace, copies, isRecorded } = await setup();
      const film = join(rootPath, "film.mov");
      const copy = "film (kept copy).mov";
      await writeFile(film, "local");
      await expect(
        copies.beforeWrite(
          "film.mov",
          { sha256: hash("incoming") },
          () => true,
          isRecorded,
          async (_, name) => {
            const destination = join(rootPath, name);
            if (moved) {
              await rename(film, destination);
              await appendFile(destination, " edit");
            } else {
              await writeFile(destination, "unrelated");
            }
            throw new Error("no reply");
          },
        ),
      ).rejects.toThrow("no reply");
      for (const state of [outsideWriteCopies(workspace), copies, outsideWriteCopies(workspace)])
        expect(await state.list()).toEqual(moved ? [["film.mov", copy, expect.any(String)]] : []);
      expect(await readFile(join(rootPath, copy), "utf8")).toBe(moved ? "local edit" : "unrelated");
      if (!moved) expect(await readFile(film, "utf8")).toBe("local");
    },
  );

  it.each([true, false])(
    "keeps both notices for identical originals, interrupted=%s",
    async (interrupted) => {
      const { rootPath, workspace, copies, isRecorded } = await setup();
      const film = join(rootPath, "film.mov");
      const first = "film (kept copy).mov";
      const second = "film (kept copy 2).mov";
      for (const copy of [first, second]) {
        await writeFile(film, "local");
        const move = copies.beforeWrite(
          "film.mov",
          { sha256: hash("incoming") },
          () => true,
          isRecorded,
          async (_, name) => {
            expect(name).toBe(copy);
            await rename(film, join(rootPath, name));
            if (interrupted && copy === second) throw new Error("no reply");
          },
        );
        if (interrupted && copy === second) await expect(move).rejects.toThrow("no reply");
        else await move;
      }
      await appendFile(join(rootPath, first), " edit");
      const rows = await copies.list();
      expect(rows.map(([, copy]) => copy).sort()).toEqual([first, second].sort());
      const reopened = outsideWriteCopies(workspace);
      expect(await reopened.list()).toEqual(expect.arrayContaining(rows));
      await unlink(join(rootPath, second));
      const remaining = rows.filter(([, copy]) => copy === first);
      expect(await reopened.list()).toEqual(remaining);
      expect(await outsideWriteCopies(workspace).list()).toEqual(remaining);
      expect(await readdir(join(rootPath, ".dohc/local/outside-write-copies"))).toHaveLength(1);
    },
  );

  it("protects a possible move interrupted between rename and identity verification", async () => {
    const { rootPath, workspace, copies, isRecorded } = await setup();
    const film = join(rootPath, "film.mov");
    const other = join(rootPath, "other.mov");
    const kept = "film (kept copy).mov";
    await writeFile(film, "local");
    await writeFile(other, "local");
    const original = await lstat(film, { bigint: true });
    const editor = await open(other, "a");
    try {
      await expect(
        copies.beforeWrite(
          "film.mov",
          { sha256: hash("incoming") },
          () => true,
          isRecorded,
          async (_, name, identity) => {
            expect(identity).toBe(`${original.dev}:${original.ino}`);
            await rename(other, film);
            await rename(film, join(rootPath, name));
            throw new Error("no reply");
          },
        ),
      ).rejects.toThrow("no reply");
      const restarted = outsideWriteCopies(workspace);
      // It might also have been an unrelated file. Do not claim it.
      expect(await restarted.list()).toEqual([]);
      await expect(
        restarted.beforeWrite(
          kept,
          Buffer.from("next"),
          () => true,
          async () => true,
        ),
      ).rejects.toThrow("Move");
      await editor.write(" edit");
      expect(await readFile(join(rootPath, kept), "utf8")).toBe("local edit");
      await rename(join(rootPath, kept), other);
      await expect(
        restarted.beforeWrite(kept, Buffer.from("next"), () => true, isRecorded),
      ).resolves.toMatchObject({ diskSha256: null });
    } finally {
      await editor.close();
    }
  });

  it("recovers the same notice if a later arrival moves an original again", async () => {
    const { rootPath, workspace, copies, isRecorded } = await setup();
    const first = "film (kept copy).mov";
    const second = "film (kept copy 2).mov";
    await writeFile(join(rootPath, "film.mov"), "local");
    await copies.beforeWrite(
      "film.mov",
      { sha256: hash("incoming") },
      () => true,
      isRecorded,
      async (_, name) => rename(join(rootPath, "film.mov"), join(rootPath, name)),
    );
    const id = (await copies.list())[0]![2];
    const reopened = outsideWriteCopies(workspace);
    await expect(
      reopened.beforeWrite(
        first,
        Buffer.from("other"),
        () => true,
        async () => true,
        async (_, name) => {
          await rename(join(rootPath, first), join(rootPath, name));
          await writeFile(join(rootPath, first), "other");
          throw new Error("no reply");
        },
      ),
    ).rejects.toThrow("no reply");
    const recovered = outsideWriteCopies(workspace);
    expect(await recovered.list()).toEqual([["film.mov", second, id]]);
    await expect(recovered.beforeWrite(second, null, () => true, isRecorded)).rejects.toThrow(
      "Move the kept copy",
    );
    expect(await readFile(join(rootPath, second), "utf8")).toBe("local");
  });

  it("does not replace the original if the durable receipt fails", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    await writeFile(join(rootPath, "n.md"), "AGENT-1");
    vi.spyOn(durableFiles, "atomicWriteFile").mockRejectedValueOnce(
      new Error("receipt flush failed"),
    );
    const cause = await copies
      .beforeWrite("n.md", Buffer.from("OWNER-1"), () => true, isRecorded)
      .catch((error) => error as unknown);
    expect(cause).toBeInstanceOf(Error);
    const error = await OutsideWriteCopyError.from("n.md", cause, rootPath);
    expect(error.message.split("\n").slice(0, 3)).toEqual([
      "dohc could not keep a copy of n.md",
      "Check that dohc can write to the workspace folder, then choose Try again.",
      "Until then, dohc leaves n.md as it was.",
    ]);
    expect(error.message).toContain(`Workspace folder: ${rootPath}\nCause: receipt flush failed`);
    expect(await readFile(join(rootPath, "n.md"), "utf8")).toBe("AGENT-1");
    expect((await readdir(rootPath)).filter((name) => name.includes("kept copy"))).toEqual([]);
    expect(await outsideWriteCopies({ workspaceId: "outside-copy", rootPath }).list()).toEqual([]);
  });
});
