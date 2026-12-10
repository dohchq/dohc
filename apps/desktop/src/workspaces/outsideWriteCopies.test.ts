import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { link, readFile, readdir, rm, writeFile } from "node:fs/promises";
import * as files from "node:fs/promises";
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
  it.each([undefined, ".dohc", ".dohc/local", ".dohc/local/outside-write-copies"])(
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

  it("lists readable receipts but refuses a copy when another receipt has EACCES", async () => {
    const { rootPath, workspace, copies, isRecorded } = await setup();
    await writeFile(join(rootPath, "n.md"), "outside");
    await copies.beforeWrite("n.md", null, () => undefined, isRecorded);
    const expected = await copies.list();
    const broken = join(rootPath, ".dohc/local/outside-write-copies/blocked.json");
    await writeFile(broken, "unreadable");
    const { readFile } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const cause = Object.assign(new Error("EACCES: receipt access denied"), { code: "EACCES" });
    vi.spyOn(files, "readFile").mockImplementation((...args) =>
      String(args[0]) === broken ? Promise.reject(cause) : readFile(...args),
    );
    const fresh = outsideWriteCopies(workspace);
    const errors = vi.fn();
    expect(await fresh.list(errors)).toEqual(expected);
    expect(errors).toHaveBeenCalledOnce();
    const error = errors.mock.calls[0]![0] as Error;
    expect(error.message).toContain(broken);
    expect(error.cause).toBe(cause);
    await writeFile(join(rootPath, "other.md"), "another outside edit");
    const failure = await fresh
      .beforeWrite("other.md", null, () => undefined, isRecorded)
      .catch((error) => error as unknown);
    expect(failure).toBeInstanceOf(OutsideWriteCopyError);
    expect(String(failure)).toContain(`Blocking file: ${broken}`);
    expect(String(failure)).toContain("EACCES: receipt access denied");
    expect(await readFile(join(rootPath, "other.md"), "utf8")).toBe("another outside edit");
    expect((await readdir(rootPath)).filter((name) => name.includes("kept copy"))).toEqual([
      "n (kept copy).md",
    ]);
  });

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

  it("removes the incomplete copy after a hash mismatch and reuses its name on retry", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    await writeFile(join(rootPath, "n.md"), "first outside edit");
    await expect(
      copies.beforeWrite(
        "n.md",
        null,
        () => {
          writeFileSync(join(rootPath, "n.md"), "second outside edit");
        },
        isRecorded,
      ),
    ).rejects.toThrow("n.md changed while dohc kept its copy.");
    expect((await readdir(rootPath)).filter((name) => name.includes("kept copy"))).toEqual([]);
    expect(await readFile(join(rootPath, "n.md"), "utf8")).toBe("second outside edit");
    expect(await copies.list()).toEqual([]);
    await copies.beforeWrite("n.md", null, () => undefined, isRecorded);
    expect((await copies.list())[0]?.[1]).toBe("n (kept copy).md");
  });

  it("does not reuse a copy replaced with a hard link to the original", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    await writeFile(join(rootPath, "n.md"), "AGENT-1");
    await copies.beforeWrite("n.md", Buffer.from("OWNER-1"), () => undefined, isRecorded);
    await rm(join(rootPath, "n (kept copy).md"));
    await link(join(rootPath, "n.md"), join(rootPath, "n (kept copy).md"));
    await copies.beforeWrite("n.md", Buffer.from("OWNER-1"), () => undefined, isRecorded);
    expect(await copies.list()).toEqual([["n.md", "n (kept copy 2).md", expect.any(String)]]);
    await writeFile(join(rootPath, "n.md"), "OWNER-1");
    expect(await readFile(join(rootPath, "n (kept copy 2).md"), "utf8")).toBe("AGENT-1");
  });

  it("keeps outside bytes before deletion, but creates nothing for an absent file", async () => {
    const { rootPath, copies, isRecorded } = await setup();
    await copies.beforeWrite("absent.md", null, () => undefined, isRecorded);
    await writeFile(join(rootPath, "n.md"), "AGENT-1");
    await copies.beforeWrite("n.md", null, () => undefined, isRecorded);
    expect(await copies.list()).toEqual([["n.md", "n (kept copy).md", expect.any(String)]]);
    expect((await readdir(rootPath)).filter((name) => name.includes("kept copy"))).toHaveLength(1);
  });
});
