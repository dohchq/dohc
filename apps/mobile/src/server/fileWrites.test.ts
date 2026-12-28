import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { describe, expect, it, vi } from "vitest";
import {
  buildTargetPath,
  canWriteFiles,
  FILE_WRITE_TIMEOUT_MS,
  fileWriteOperations,
  fileWriteRefusalText,
  newFileRequestId,
} from "./fileWrites";
import type { ServerClient } from "./client";

describe("canWriteFiles", () => {
  it("requires owned workspace data and server fileWritesAvailable: true", () => {
    const data = { workspaceId: "ws-a" };
    expect(canWriteFiles(data, { fileWritesAvailable: true })).toBe(true);
    expect(canWriteFiles(data, { fileWritesAvailable: false })).toBe(false);
    expect(canWriteFiles(data, {})).toBe(false);
    expect(canWriteFiles(null, { fileWritesAvailable: true })).toBe(false);
  });
});

describe("path & stem helpers", () => {
  it("refuses empty, hidden, slash, and Windows-reserved names", () => {
    expect(buildTargetPath("", "   ", ".md")).toEqual({
      ok: false,
      error: documentWords.nameRequired,
    });
    for (const bad of [".secret", "a/b", "a\\b", "CON", ".md", "bad:name"]) {
      expect(buildTargetPath("notes", bad, ".md"), bad).toEqual({
        ok: false,
        error: documentWords.invalidName,
      });
    }
  });
});

describe("fileWriteOperations & refusals", () => {
  it("maps refusal codes to document words and sends operations with the cold-copy timeout", async () => {
    expect(fileWriteRefusalText("path-exists")).toBe(documentWords.refusedExists);
    expect(fileWriteRefusalText("not-found")).toBe(documentWords.refusedMissing);
    expect(fileWriteRefusalText("stale-object")).toBe(documentWords.refusedChanged);
    expect(fileWriteRefusalText("live-active")).toBe(documentWords.refusedLiveActive);
    expect(fileWriteRefusalText("live-unsettled")).toBe(documentWords.refusedLiveUnsettled);
    expect(fileWriteRefusalText("live-shared")).toBe(documentWords.refusedLiveShared);
    expect(fileWriteRefusalText("conflicted")).toBe(documentWords.refusedConflicted);
    expect(fileWriteRefusalText("restore-unavailable")).toBe(confirmWords.restoreUnavailable);
    expect(newFileRequestId()).toMatch(/^[A-Za-z0-9._-]{8,96}$/u);

    const send = vi.fn(async (_method, path, read, _body, opts) => {
      expect(opts?.timeoutMs).toBe(path.endsWith("/uploadFile") ? 150_000 : FILE_WRITE_TIMEOUT_MS);
      if (path.endsWith("/deleteFile"))
        return read({
          ok: true,
          result: { ok: true, path: "notes/new.md", objectId: "obj-1", deleteMomentId: "mom-1" },
        });
      return read({
        ok: true,
        result: { ok: true, path: "notes/new.md", objectId: "obj-1" },
      });
    });
    const ops = fileWriteOperations({ send } as unknown as ServerClient, "ws-1");
    await expect(ops.createPage({ path: "notes/new.md", requestId: "r1" })).resolves.toEqual({
      ok: true,
      path: "notes/new.md",
      objectId: "obj-1",
    });
    await expect(
      ops.deleteFile({ path: "notes/new.md", expectedObjectId: "obj-1", requestId: "r2" }),
    ).resolves.toEqual({
      ok: true,
      path: "notes/new.md",
      objectId: "obj-1",
      deleteMomentId: "mom-1",
    });
    await expect(
      ops.restoreDeletedFile({
        path: "notes/new.md",
        objectId: "obj-1",
        deleteMomentId: "mom-1",
        requestId: "r3",
      }),
    ).resolves.toEqual({
      ok: true,
      path: "notes/new.md",
      objectId: "obj-1",
    });
    expect(send).toHaveBeenCalledWith(
      "POST",
      "/sync/ws-1/ops/restoreDeletedFile",
      expect.any(Function),
      { path: "notes/new.md", objectId: "obj-1", deleteMomentId: "mom-1", requestId: "r3" },
      { signal: undefined, timeoutMs: FILE_WRITE_TIMEOUT_MS },
    );
    const restore = {
      path: "notes/new.md",
      objectId: "obj-1",
      momentId: "mom-1",
      expectedHeadMomentId: "mom-2",
      requestId: "r5",
    };
    await ops.restorePageVersion(restore);
    expect(send).toHaveBeenLastCalledWith(
      "POST",
      "/sync/ws-1/ops/restorePageVersion",
      expect.any(Function),
      restore,
      { signal: undefined, timeoutMs: FILE_WRITE_TIMEOUT_MS },
    );
    await ops.uploadFile({ path: "clip.mp4", requestId: "r4", bytesBase64: "AAAA" });
    expect(send).toHaveBeenLastCalledWith(
      "POST",
      "/sync/ws-1/ops/uploadFile",
      expect.any(Function),
      { path: "clip.mp4", requestId: "r4", bytesBase64: "AAAA" },
      { signal: undefined, timeoutMs: 150_000 },
    );
  });
});
