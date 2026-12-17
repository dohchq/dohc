import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openedLocalState } from "../testing/preparedLocalState";
import { createTestScratch } from "./testTemp";
import { outsideWriteCopies, OutsideWriteCopyError } from "./outsideWriteCopies";
import * as durableFiles from "../atomicReplaceFile";

vi.mock("../atomicReplaceFile", { spy: true });
vi.mock("node:fs/promises", { spy: true });
vi.mock("./workspaceRealPath", { spy: true });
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
  it.each([undefined, ".dohc/local"])(
    "reports the cause and exact recovery path, blocker=%s",
    (blockingPath) => {
      const rootPath = "C:\\workspace";
      const error = new OutsideWriteCopyError(
        "n.md",
        new Error("write refused"),
        rootPath,
        blockingPath,
      );
      expect(error.message.split("\n").slice(0, 3)).toEqual([
        "dohc could not keep a copy of n.md",
        blockingPath
          ? `Move ${blockingPath} out of the way, then choose Try again.`
          : "Check that dohc can write to the workspace folder, then choose Try again.",
        "Until then, dohc leaves n.md as it was.",
      ]);
      expect(error.message).toContain("Cause: write refused");
      expect(error.message).toContain(
        blockingPath
          ? `Blocking file: ${join(rootPath, blockingPath)}`
          : `Workspace folder: ${rootPath}`,
      );
      expect(error.message).not.toContain("Move it somewhere else.");
    },
  );

  it.each(["different", "unknown"])(
    "keeps bytes with a %s baseline and rediscovers the copy after restart",
    async (baseline) => {
      const { rootPath, workspace, copies, recorded, isRecorded } = await setup();
      await writeFile(join(rootPath, "n.md"), Buffer.from([65, 255, 0, 10]));
      if (baseline === "different") recorded.set("n.md", hash("BASE"));
      await copies.beforeWrite("n.md", Buffer.from("OWNER-1"), () => undefined, isRecorded);
      const rows = await outsideWriteCopies(workspace).list();
      expect(rows).toEqual([["n.md", "n (kept copy).md", expect.any(String)]]);
      expect(await readFile(join(rootPath, rows[0]![1]))).toEqual(Buffer.from([65, 255, 0, 10]));
      expect(await readFile(join(rootPath, "n.md"))).toEqual(Buffer.from([65, 255, 0, 10]));
      await copies.beforeWrite("n.md", Buffer.from("OWNER-1"), () => undefined, isRecorded);
      expect(await copies.list()).toEqual(rows);
    },
  );

  it("leaves the original when preserving the copy fails", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    await writeFile(join(rootPath, "n.md"), "AGENT-1");
    const replace = vi.fn();
    await expect(
      (async () => {
        await copies.beforeWrite(
          "n.md",
          Buffer.from("OWNER-1"),
          () => {
            throw new Error("copy refused");
          },
          isRecorded,
        );
        replace();
      })(),
    ).rejects.toThrow("copy refused");
    expect(replace).not.toHaveBeenCalled();
    expect(await readFile(join(rootPath, "n.md"), "utf8")).toBe("AGENT-1");
  });

  it("does not replace the original if the durable receipt fails", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    await writeFile(join(rootPath, "n.md"), "AGENT-1");
    vi.spyOn(durableFiles, "atomicWriteFile").mockRejectedValueOnce(
      new Error("receipt flush failed"),
    );
    const cause = await copies
      .beforeWrite("n.md", Buffer.from("OWNER-1"), () => undefined, isRecorded)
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
