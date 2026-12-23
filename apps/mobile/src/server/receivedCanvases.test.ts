import { describe, expect, it, vi } from "vitest";
import { createServerClient } from "./client";
import { openReceivedCanvas, receivedCanvases } from "./receivedCanvases";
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
