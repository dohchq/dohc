import { TokenBucketLimiter } from "@dohc/service-http";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { afterEach, expect, it } from "vitest";
import { LinkEgressRateLimiter } from "./linkSecurity";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  RELAY_EXCHANGE_KEY,
  SHARE_WEB_ORIGIN,
  appendLog,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  linkRequest,
  linkSecret,
  moment,
  putBlob,
  request,
  resolveTestActor,
  sha256,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "./testing";

// The owner's own home in a browser, read through the routes a public link uses. A link's download
// allowance is for people who don't sign in. The owner keeps the request and in-flight limits.

afterEach(closeTestStorages);

const OWNER = "owner";
const HOME = "workspace-home";
const PHOTO = "x".repeat(256 * 1024);
const BLOB = `/sync/link/blobs/${sha256(PHOTO)}`;
const READS = [
  "/sync/link/share",
  "/sync/link/current",
  "/sync/link/log?current=true&since=0&limit=100",
  BLOB,
];

async function home(overrides: HandlerOverrides = {}) {
  const storage = await testStorage();
  const h = testHandler(storage, {
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    // The cookie names the person, as the account service would.
    resolveActor: (incoming, workspaceId) => {
      const cookie = incoming.headers.get("cookie");
      if (cookie === null) return resolveTestActor(incoming, workspaceId);
      if (cookie !== "session=owner") throw new UnauthorizedError();
      return { userId: OWNER, workspaceId };
    },
    ...overrides,
  });
  await claimWorkspace(h, OWNER, HOME);
  await putBlob(h, OWNER, HOME, PHOTO);
  await appendLog(h, OWNER, HOME, [moment("docs/photo.txt", PHOTO, { originSeq: 0 })]);
  const asOwner = (path: string) =>
    h(
      request(null, path, {
        headers: {
          authorization: `DohcOwner ${HOME}`,
          cookie: "session=owner",
          origin: SHARE_WEB_ORIGIN,
          "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        },
      }),
    );
  return { storage, h, asOwner };
}

const statuses = async (read: (path: string) => Promise<Response>) => {
  const seen: Record<string, number> = {};
  for (const path of READS) {
    const response = await read(path);
    await response.arrayBuffer();
    seen[path] = response.status;
  }
  return seen;
};
const all = (status: number) => Object.fromEntries(READS.map((path) => [path, status]));

it("doesn't count the owner's reads against a public link's download allowance", async () => {
  const { h, asOwner } = await home({
    linkGrantEgressRateLimiter: new LinkEgressRateLimiter(1, 0.001, 10),
  });
  expect(await statuses(asOwner)).toEqual(all(200));

  const shareId = await createShare(h, OWNER, HOME, {
    recipientUserId: "someone",
    paths: ["docs"],
    access: "view",
  });
  const link = await json(
    await h(request(OWNER, `/sync/${HOME}/shares/${shareId}/links`, jsonBody({ access: "view" }))),
  );
  const exchange = jsonBody({ secret: linkSecret(link.url) });
  const { capabilityToken } = await json(
    await h(
      request(null, "/sync/link-exchange", {
        ...exchange,
        headers: {
          "content-type": "application/json",
          "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        },
      }),
    ),
  );
  expect(await statuses((path) => h(linkRequest(String(capabilityToken), path)))).toEqual(all(429));
});

it.each(["linkReadRateLimiter", "linkGrantReadRateLimiter"] as const)(
  "still holds the owner to the request limit in %s",
  async (limiter) => {
    const { asOwner } = await home({ [limiter]: new TokenBucketLimiter(1, 0.001, 10) });
    expect((await asOwner("/sync/link/current")).status).toBe(200);
    expect((await asOwner("/sync/link/current")).status).toBe(429);
  },
);

it("still limits how many bytes the owner downloads at once", async () => {
  const { asOwner } = await home({ inFlightBlobBudget: { maxPerCallerBytes: PHOTO.length } });
  const open = await asOwner(BLOB);
  expect(open.status).toBe(200);
  expect((await asOwner(BLOB)).status).toBe(429);
  await open.body!.cancel();
  expect((await asOwner(BLOB)).status).toBe(200);
});

it("stops the owner's download partway once they no longer own the home", async () => {
  const { storage, asOwner } = await home();
  const response = await asOwner(BLOB);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const first = await reader.read();
  expect(first.value!.byteLength).toBeLessThan(PHOTO.length);

  const key = "account-deletion-key-at-least-32-bytes";
  const context = storage as unknown as StorageContext;
  initializeAccountDeletion(context, key);
  fenceAccount(context, key, OWNER, `${OWNER}@dohc.test`);
  await expect(reader.read()).rejects.toThrow();
});
