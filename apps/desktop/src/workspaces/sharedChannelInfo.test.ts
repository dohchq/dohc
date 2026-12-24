import { expect, it } from "vitest";
import { RelayUnauthorizedError, ShareUnavailableError } from "@dohc/workspace-contracts/relay";
import { fetchSharedChannelInfo } from "./sharedChannelInfo";

function lookup(response: Response) {
  return fetchSharedChannelInfo({
    shareId: "share 1",
    relay: { baseUrl: "https://relay.test//", token: "session", fetch: async () => response },
  });
}

it("reads 401 as a session that cannot be used and 404 as an ended share", async () => {
  await expect(lookup(new Response(null, { status: 401 }))).rejects.toBeInstanceOf(
    RelayUnauthorizedError,
  );
  await expect(lookup(new Response(null, { status: 404 }))).rejects.toBeInstanceOf(
    ShareUnavailableError,
  );
  await expect(lookup(new Response(null, { status: 503 }))).rejects.toMatchObject({
    message: "Share request failed (503)",
    status: 503,
  });
});
