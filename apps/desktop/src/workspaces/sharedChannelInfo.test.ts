import { expect, it, vi } from "vitest";
import { RelayUnauthorizedError, ShareUnavailableError } from "@dohc/workspace-contracts/relay";
import { fetchSharedChannelInfo } from "./sharedChannelInfo";

function lookup(response: Response) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => response);
  const result = fetchSharedChannelInfo({
    shareId: "share 1",
    relay: { baseUrl: "https://relay.test//", token: "session", fetch },
  });
  return { fetch, result };
}

it("asks the relay for the share with the session's bearer token", async () => {
  const { fetch, result } = lookup(
    Response.json({
      shareId: "share 1",
      granterUserId: "user",
      granterEmail: "ana@example.com",
      selector: { kind: "chat", channelWireId: "wire" },
      access: "read-write",
      createdAtMs: 5,
    }),
  );
  await expect(result).resolves.toEqual({
    shareId: "share 1",
    granterUserId: "user",
    granterEmail: "ana@example.com",
    channelWireId: "wire",
    access: "read-write",
    kind: "chat",
    createdAtMs: 5,
  });
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe("https://relay.test/sync/shares/share%201");
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer session");
});

it("reads 401 as a session that cannot be used and 404 as an ended share", async () => {
  await expect(lookup(new Response(null, { status: 401 })).result).rejects.toBeInstanceOf(
    RelayUnauthorizedError,
  );
  await expect(lookup(new Response(null, { status: 404 })).result).rejects.toBeInstanceOf(
    ShareUnavailableError,
  );
  await expect(lookup(new Response(null, { status: 503 })).result).rejects.toMatchObject({
    message: "Share request failed (503)",
    status: 503,
  });
});
