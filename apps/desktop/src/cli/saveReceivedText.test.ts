import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTestScratch, removeTestScratch } from "../workspaces/testTemp";
import type { ShareViewFiles } from "../workspaces/shareViewFiles";
import { saveReceivedText } from "./saveReceivedText";

it("saves only a current editable text file through the shared copy and reports stale content", async () => {
  const rootPath = await createTestScratch("received-text-");
  try {
    const folder = "canvas-311cc01e-efad-4dd1-8f21-78ed4ec9492f";
    await mkdir(join(rootPath, folder));
    const path = folder + "/stock.txt";
    await writeFile(join(rootPath, path), "before");
    const bytes = Buffer.from("after");
    const file = { path, contentBase64: bytes.toString("base64"), expectedSha256: "a".repeat(64) };
    const workspace = { workspaceId: "recipient", rootPath };
    const paths = [path];
    const list = vi.fn<ShareViewFiles["list"]>(async () => ({
      files: paths.map((path) => ({ path, kind: "file" as const })),
      folders: [],
    }));
    const assertCurrent = vi.fn();
    const check = vi.fn(async () => ({ access: "edit", paths, assertCurrent }));
    const read = vi
      .fn<ShareViewFiles["read"]>()
      .mockResolvedValue({ kind: "asset", bytes: Buffer.from("before"), mediaType: "text/plain" });
    const change = vi.fn<ShareViewFiles["change"]>().mockResolvedValue({
      kind: "save",
      status: "committed",
      projection: "current",
      value: { status: "written", contentHash: "b".repeat(64) },
    });
    const save = (input: Partial<typeof file> = {}) =>
      saveReceivedText(workspace, { ...file, ...input }, { read, change, list }, check);
    for (const access of ["view", "comment"]) {
      check.mockResolvedValueOnce({ access, paths, assertCurrent });
      await expect(save()).rejects.toThrow(/Edit access/);
    }
    for (const name of [
      "Plan.md",
      "plan.markdown",
      "ink.excalidraw",
      "canvas.dohc.json",
      "collection.yaml",
      "automations.yaml",
      "dataset.json",
      "photo.png",
      ".dohc-access",
      "app/index.html",
      "app/price.js",
      "list/collection.yaml",
      "list/stock.txt",
    ]) {
      const forbidden = folder + "/" + name;
      paths.push(forbidden);
      await expect(save({ path: forbidden })).rejects.toThrow(/ordinary text/);
    }
    await expect(save({ path: folder + "/unknown.txt" })).rejects.toThrow(/ordinary text/);
    await expect(save({ contentBase64: "/w==" })).rejects.toThrow(/UTF-8/);
    expect(read).not.toHaveBeenCalled();
    paths.splice(1);
    // A local collision can hide the app marker from the files projected on disk.
    list.mockResolvedValueOnce({
      files: [path, folder + "/app.publish.json"].map((path) => ({ path, kind: "file" })),
      folders: [],
    });
    await expect(save()).rejects.toThrow(/ordinary text/);
    read.mockResolvedValueOnce({
      kind: "asset",
      bytes: Buffer.from([0xff]),
      mediaType: "text/plain",
    });
    await expect(save()).rejects.toThrow(/open as text/);
    assertCurrent.mockImplementationOnce(() => {
      throw new Error("Signed out");
    });
    await expect(save()).rejects.toThrow("Signed out");
    expect(change).not.toHaveBeenCalled();
    await expect(save()).resolves.toMatchObject({
      ok: true,
      written: [path],
      recipientCopy: expect.stringContaining("Send changes"),
    });
    expect(change).toHaveBeenCalledWith(
      expect.anything(),
      { workspaceId: "recipient", kind: "standalone" },
      { kind: "save", path, text: "after", expectedContentHash: file.expectedSha256 },
      assertCurrent,
    );
    change.mockResolvedValueOnce({
      kind: "save",
      status: "committed",
      projection: "current",
      value: { status: "conflict", currentContentHash: "c".repeat(64) },
    });
    await expect(save()).resolves.toMatchObject({ ok: false, path, currentSha256: "c".repeat(64) });
  } finally {
    await removeTestScratch(rootPath);
  }
});
