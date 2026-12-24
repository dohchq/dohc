import { describe, expect, it, vi } from "vitest";
import { createServerClient } from "./client";
import { postRoom } from "./receivedRoom";
import { testServer } from "./testServer";

const path = "/sync/account/received-canvases/share-a/room";
function setup() {
  const server = testServer();
  const signal = new AbortController().signal;
  const onSignedOut = vi.fn();
  const client = createServerClient({ ...server, token: "phone", signal, onSignedOut });
  return { server, client, onSignedOut };
}

describe("named Room on a phone", () => {
  it("sends no author, retries the exact draft on request and treats removal separately from sign-out", async () => {
    const { server, client, onSignedOut } = setup();
    server.on(
      "POST",
      path,
      "offline",
      { status: 200, body: { ok: true, messageId: "saved" } },
      { status: 404 },
    );
    const draft = { id: "one", body: "Got it" };
    const send = () => postRoom(client, "share-a", draft);
    await expect(send()).rejects.toMatchObject({ problem: "offline" });
    expect(server.calls).toHaveLength(1);
    await expect(send()).resolves.toMatchObject({ messageId: "saved" });
    expect(server.calls.map((call) => call.body)).toEqual([draft, draft]);
    await expect(send()).rejects.toMatchObject({ problem: "not-found" });
    expect(onSignedOut).not.toHaveBeenCalled();
  });
});
