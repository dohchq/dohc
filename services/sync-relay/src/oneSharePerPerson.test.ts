import { afterEach, expect, it } from "vitest";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import {
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  request,
  testHandler,
  testStorage,
} from "./testing";

// One person holds one share of the same files, by account or by an
// invitation nobody has claimed yet.

const OWNER = "owner";
const BEN = "ben";
const WS = "workspace-a";
const EMAIL = "ben@dohc.test";
const ALREADY = "This is already shared with this person. Change its level instead.";
const byEmail = { recipientEmail: EMAIL, paths: ["docs"] };
const byAccount = { recipientUserId: BEN, paths: ["docs"] };

afterEach(closeTestStorages);

async function setup(signedUp = true) {
  const account = { signedUp };
  let now = 1_000;
  const storage = (await testStorage()) as StorageContext;
  const h = testHandler(storage, {
    nowMs: () => (now += 1),
    resolveUserIdByEmail: (email) => (email === EMAIL && account.signedUp ? BEN : null),
  });
  await claimWorkspace(h, OWNER, WS);
  return { h, storage, account };
}

const share = (h: SyncRelayHandler, body: Record<string, unknown>) =>
  h(request(OWNER, `/sync/${WS}/shares`, jsonBody({ access: "view", ...body })));
const shareCount = (storage: SyncRelayStorage) => storage.listSharesGrantedBy(OWNER).length;

async function refused(response: Response) {
  expect(response.status, await response.clone().text()).toBe(409);
  expect(await json(response)).toMatchObject({ code: "conflict", error: ALREADY });
}

async function end(h: SyncRelayHandler, shareId: string): Promise<() => Promise<Response>> {
  const ended = await h(request(OWNER, `/sync/shares/${shareId}/revoke`, { method: "POST" }));
  const { undoId } = (await json(ended)).undo as { undoId: string };
  return async () => h(request(OWNER, `/sync/shares/${shareId}/undo`, jsonBody({ undoId })));
}

it.each([
  ["an account, then its email", byAccount, byEmail, true],
  ["an unclaimed invitation", byEmail, byEmail, false],
])("shares the same files with %s once", async (_name, first, second, signedUp) => {
  const { h, storage } = await setup(signedUp);
  await createShare(h, OWNER, WS, first);
  await refused(await share(h, { ...second, access: "edit" }));
  expect(shareCount(storage)).toBe(1);
});

it("finds an unclaimed invitation once its address has an account", async () => {
  const { h, storage, account } = await setup(false);
  await createShare(h, OWNER, WS, byEmail);
  account.signedUp = true;
  await refused(await share(h, byEmail));
  expect(shareCount(storage)).toBe(1);
});

it("still shares other files, with other people, and again after access ends", async () => {
  const { h, storage } = await setup();
  const first = await createShare(h, OWNER, WS, byEmail);
  await createShare(h, OWNER, WS, { ...byEmail, paths: ["docs/plan.md"] });
  await createShare(h, OWNER, WS, { ...byEmail, recipientEmail: "ana@dohc.test" });
  await end(h, first);
  await createShare(h, OWNER, WS, byEmail);
  expect(shareCount(storage)).toBe(4);
});

it("won't Undo an unclaimed invitation into a second share", async () => {
  const { h, account } = await setup(false);
  const undo = await end(h, await createShare(h, OWNER, WS, byEmail));
  account.signedUp = true;
  const second = await createShare(h, OWNER, WS, byEmail);
  await refused(await undo());
  await end(h, second);
  expect((await undo()).status).toBe(200);
});
