import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import { createAccountDeletionRoute } from "./accountDeletionRoute";
import { ACCOUNT_WORKSPACE_MAX_BODY_BYTES } from "./accountWorkspaceRoutes";
import { maxRequestBodyBytes } from "./relayRoutes";
import type { StorageContext } from "./storage/context";
import {
  claimWorkspace,
  closeTestStorages,
  denialBytes,
  json,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const resolveAccountSession: ResolveAccountSession = async (request) => {
  const match = /^Bearer session:([\w-]+):([\w-]+)$/u.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: match[2]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "desktop",
  } satisfies AccountSession;
};

const account = (userId: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer session:${userId}:phone`);
  return { ...init, headers };
};
const list = (init: RequestInit) => new Request("http://relay.test/sync/account/workspaces", init);
const patch = (workspaceId: string, init: RequestInit, body: unknown = { showOnPhone: false }) =>
  new Request(`http://relay.test/sync/account/workspaces/${encodeURIComponent(workspaceId)}`, {
    ...init,
    method: "PATCH",
    headers: {
      ...Object.fromEntries(new Headers(init.headers)),
      "content-type": "application/json",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

async function relay(options: { resolve?: ResolveAccountSession; copies?: boolean } = {}) {
  const storage = (await testStorage()) as StorageContext;
  const sockets = { stopSession: vi.fn(), stopPhoneWorkspace: vi.fn() };
  const h = testHandler(storage, {
    resolvePhoneCapableAccountSession: options.resolve ?? resolveAccountSession,
    ownerLiveSockets: () => sockets,
    ...(options.copies && { serverCopies: () => ({ hold() {}, endHold() {} }) as never }),
  });
  await claimWorkspace(h, "ana", "trip");
  await claimWorkspace(h, "ana", "notes");
  await claimWorkspace(h, "ben", "budget");
  storage.claimWorkspaceIdentity({
    workspaceId: "trip",
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  return { storage, h, sockets };
}

describe("the account's workspace list", () => {
  it("lists only the workspaces the account owns, whether each can open, and whether it shows on the phone", async () => {
    const { h } = await relay();
    const response = await h(list(account("ana")));
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({
      ok: true,
      workspaces: [
        {
          workspaceId: "notes",
          name: null,
          canOpen: false,
          showOnPhone: true,
          role: "owner",
          fileWritesAvailable: false,
        },
        {
          workspaceId: "trip",
          name: null,
          canOpen: true,
          showOnPhone: true,
          role: "owner",
          fileWritesAvailable: false,
        },
      ],
    });
  });

  it("says where a phone can send a photo and list deleted pages, and nothing of either where it can't", async () => {
    const { h } = await relay({ copies: true });
    const { workspaces } = await json(await h(list(account("ana"))));
    const [hidden] = workspaces as Record<string, unknown>[];
    expect(hidden).not.toHaveProperty("photoCaptureAvailable");
    expect(hidden).not.toHaveProperty("deletedFilesAvailable");
    expect(hidden).not.toHaveProperty("pageVersionsAvailable");
    expect(workspaces).toEqual([
      expect.anything(),
      expect.objectContaining({
        workspaceId: "trip",
        photoCaptureAvailable: true,
        deletedFilesAvailable: true,
        pageVersionsAvailable: true,
      }),
    ]);
  });

  it("refuses a request without a Bearer session, one with a cookie, and a fenced account", async () => {
    const { storage, h } = await relay();
    const missing = await denialBytes(await h(list({})));
    expect(await denialBytes(await h(list({ headers: { cookie: "session=ana" } })))).toBe(missing);
    expect(
      await denialBytes(await h(list(account("ana", { headers: { cookie: "session=ana" } })))),
    ).toBe(missing);
    expect(
      (await h(list({ headers: { authorization: "Bearer user:ana" } }))).status,
      "a sign-in it cannot validate",
    ).toBe(401);
    createAccountDeletionRoute({
      storage,
      key: "bearer-test",
      fenceKey: "fence-test",
      invalidate() {},
      deleteRuntime: async () => {},
    }).fence("ana", "ana@example.test");
    expect(await denialBytes(await h(list(account("ana"))))).toBe(missing);
  });

  it("gives every spelling of its paths the small body limit", () => {
    const cap = (path: string) => maxRequestBodyBytes(new URL(`http://relay.test${path}`));
    expect(cap("/sync/account/workspaces")).toBe(ACCOUNT_WORKSPACE_MAX_BODY_BYTES);
    expect(cap("//sync/%61ccount/workspaces/trip")).toBe(ACCOUNT_WORKSPACE_MAX_BODY_BYTES);
    expect(cap("/sync/accounts/workspaces")).not.toBe(ACCOUNT_WORKSPACE_MAX_BODY_BYTES);
    expect(cap("/sync/account/%E0")).not.toBe(ACCOUNT_WORKSPACE_MAX_BODY_BYTES);
  });
});

describe("Show on phone", () => {
  it("turns off and on for a workspace the account owns", async () => {
    const { h } = await relay();
    const off = await h(patch("trip", account("ana")));
    expect(off.status).toBe(200);
    expect(await json(off)).toEqual({ ok: true, workspaceId: "trip", showOnPhone: false });
    expect((await json(await h(list(account("ana"))))).workspaces).toContainEqual({
      workspaceId: "trip",
      name: null,
      canOpen: true,
      showOnPhone: false,
      role: "owner",
      fileWritesAvailable: false,
    });
    expect((await h(patch("trip", account("ana"), { showOnPhone: true }))).status).toBe(200);
    expect((await json(await h(list(account("ana"))))).workspaces).toContainEqual({
      workspaceId: "trip",
      name: null,
      canOpen: true,
      showOnPhone: true,
      role: "owner",
      fileWritesAvailable: false,
    });
  });

  it("ends the workspace's phone live connections before it answers a turn off, and leaves them for a turn on", async () => {
    const { h, sockets } = await relay();
    let answered = false;
    const endedBeforeAnswer: boolean[] = [];
    sockets.stopPhoneWorkspace.mockImplementation(() => endedBeforeAnswer.push(!answered));
    expect((await h(patch("trip", account("ana")))).status).toBe(200);
    answered = true;
    expect(sockets.stopPhoneWorkspace).toHaveBeenCalledExactlyOnceWith("ana", "trip");
    expect(endedBeforeAnswer).toEqual([true]);
    expect((await h(patch("trip", account("ana"), { showOnPhone: true }))).status).toBe(200);
    expect((await h(patch("budget", account("ana")))).status).toBe(404);
    expect(sockets.stopPhoneWorkspace).toHaveBeenCalledOnce();
    expect(sockets.stopSession).not.toHaveBeenCalled();
  });

  it("answers another account's workspace, a missing one, and an impossible ID with the same bytes, before reading the body", async () => {
    const { storage, h } = await relay();
    const missing = await denialBytes(await h(patch("nowhere", account("ana"))));
    expect(await denialBytes(await h(patch("budget", account("ana"))))).toBe(missing);
    expect(await denialBytes(await h(patch("budget", account("ana"), "not json")))).toBe(missing);
    expect(await denialBytes(await h(patch("link", account("ana"))))).toBe(missing);
    expect(storage.showsOnPhone("ben", "budget")).toBe(true);
  });
});
