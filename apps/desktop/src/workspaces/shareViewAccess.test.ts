import { expect, it } from "vitest";
import { RelayUnauthorizedError, ShareUnavailableError } from "@dohc/workspace-contracts/relay";
import { fetchShareViewAccess, ShareNotHeldError } from "./shareViewInfo";

it("recognizes only the relay's access-removed reason", async () => {
  const check = (status: number, body: unknown) =>
    fetchShareViewAccess({
      shareId: "share",
      relay: {
        baseUrl: "https://relay.test",
        token: "session",
        fetch: async () => Response.json(body, { status }),
      },
    });
  await expect(check(404, { code: "share_access_removed" })).rejects.toBeInstanceOf(
    ShareUnavailableError,
  );
  await expect(check(404, { code: "not_found" })).rejects.toBeInstanceOf(ShareNotHeldError);
  await expect(check(404, {})).rejects.toThrow("Share access request failed (404)");
  await expect(check(404, {})).rejects.not.toBeInstanceOf(ShareNotHeldError);
  await expect(check(401, {})).rejects.toBeInstanceOf(RelayUnauthorizedError);
  await expect(check(200, { status: "current", access: "edit" })).resolves.toEqual({
    access: "edit",
  });
  // An older relay doesn't say whether a link's grant decides.
  for (const fromLink of [true, false])
    await expect(check(200, { status: "current", access: "edit", fromLink })).resolves.toEqual({
      access: "edit",
      fromLink,
    });
  await expect(check(200, { status: "current", access: "edit", fromLink: "no" })).resolves.toEqual({
    access: "edit",
  });
  await expect(check(200, { access: "admin" })).rejects.toThrow();
});
