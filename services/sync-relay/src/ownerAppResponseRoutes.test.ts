import { afterEach, expect, it, vi } from "vitest";
import { closeTestStorages, request, testHandler, testStorage } from "./testing";

afterEach(closeTestStorages);

it("derives response ownership from explicit bearer credentials and never ambient cookies", async () => {
  const storage = await testStorage();
  vi.spyOn(storage.workspaces, "isOwnedBy").mockImplementation(
    (workspace, owner) => workspace === "w" && owner === "owner",
  );
  const read = vi
    .spyOn(storage, "readOwnerAppCollectionAcceptances")
    .mockReturnValue({ acceptances: [], nextAcceptanceId: null });
  const handler = testHandler(storage);
  const path = "/sync/w/app-responses/g?limit=7&publicPrincipalId=public-a";
  const response = await handler(request("owner", path));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(read).toHaveBeenCalledWith({
    workspaceId: "w",
    ownerUserId: "owner",
    grantId: "g",
    publicPrincipalId: "public-a",
    afterAcceptanceId: undefined,
    limit: 7,
  });
  for (const req of [
    request(null, path),
    request("owner", path, { headers: { cookie: "session=owner" } }),
    request("other", path),
    request("owner", "/sync/elsewhere/app-responses/g"),
  ])
    expect((await handler(req)).status).toBe(404);
  expect(read).toHaveBeenCalledOnce();
});
