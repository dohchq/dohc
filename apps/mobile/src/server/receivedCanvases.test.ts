import { describe, expect, it, vi } from "vitest";
import { sharingWords } from "@dohc/interface-words/sharing";
import { createServerClient, ServerError } from "./client";
import { openReceivedCanvas, previewLimitMessage, receivedCanvases } from "./receivedCanvases";
import { testServer } from "./testServer";

const root = "/sync/account/received-canvases";
const canvas = { shareId: "share-1", sender: "Ada", title: "Print fair", access: "comment" };
function fixture() {
  const server = testServer();
  const onSignedOut = vi.fn();
  const signal = new AbortController().signal;
  const client = createServerClient({ ...server, token: "phone", signal, onSignedOut });
  return {
    server,
    onSignedOut,
    list: () => receivedCanvases(client, signal),
    open: () => openReceivedCanvas(client, canvas.shareId, signal),
  };
}

describe("received canvases on a signed-in phone", () => {
  it("shows only a validated lower bound on visible files, never server prose or owner quota", async () => {
    const { server, open } = fixture();
    const refusal = {
      ok: false,
      code: "payload_too_large",
      error: "private",
      limit: { scope: "account", unit: "bytes", actual: 999, limit: 123 },
    };
    const count = { unit: "files", limit: 1, atLeast: 2 };
    const message = async (body: object) => {
      server.on("GET", root + "/share-1", { status: 413, body });
      const error = await open().catch((error: unknown) => error);
      if (!(error instanceof ServerError)) throw new Error("Expected a refusal");
      expect(JSON.stringify(error)).not.toContain("private");
      return previewLimitMessage(error);
    };
    expect(await message({ ...refusal, previewLimit: count })).toBe(
      "This canvas has at least 2 files. A phone can show up to 1 file.",
    );
    for (const previewLimit of [
      undefined,
      { ...count, atLeast: 3 },
      { ...count, actual: 2 },
      { ...count, scope: "account" },
      { ...count, limit: 0, atLeast: 1 },
      { unit: "bytes", actual: 2, limit: 1 },
    ])
      expect(await message({ ...refusal, previewLimit })).toBe(sharingWords.tooManyFiles);
    expect(await message({ ...refusal, code: "quota", previewLimit: count })).toBe(
      sharingWords.tooManyFiles,
    );
  });

  it("continues past an empty page and rejects a repeated cursor", async () => {
    const { server, list } = fixture();
    const more = { status: 200, body: { ok: true, canvases: [], nextCursor: "next+" } };
    server.on("GET", root, more);
    server.on(
      "GET",
      root + "?cursor=next%2B",
      { status: 200, body: { ok: true, canvases: [canvas], nextCursor: null } },
      more,
    );
    expect(await list()).toEqual([canvas]);
    await expect(list()).rejects.toMatchObject({ problem: "invalid" });
  });

  it("rechecks a downgrade and never returns stale files after an outage or removal", async () => {
    const { server, open, onSignedOut } = fixture();
    const body = { ok: true, ...canvas, files: [{ path: "plan.md", contentKind: "text" }] };
    server.on(
      "GET",
      root + "/share-1",
      { status: 200, body },
      { status: 200, body: { ...body, access: "view" } },
      "offline",
      { status: 404 },
      { status: 200, body: { ...body, shareId: "share-2" } },
      { status: 401 },
    );
    expect(await open()).toEqual(body);
    expect((await open()).access).toBe("view");
    await expect(open()).rejects.toMatchObject({ problem: "offline" });
    await expect(open()).rejects.toMatchObject({ problem: "not-found" });
    await expect(open()).rejects.toMatchObject({ problem: "invalid" });
    expect(onSignedOut).not.toHaveBeenCalled();
    await expect(open()).rejects.toMatchObject({ problem: "signed-out" });
    expect(onSignedOut).toHaveBeenCalledOnce();
  });
});
