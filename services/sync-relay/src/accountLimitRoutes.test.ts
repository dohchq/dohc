import { afterEach, describe, expect, it } from "vitest";
import { readAccountLimitConfig } from "./accountLimitConfig";
import {
  ACCOUNT_PLAN_KEY_HEADER,
  ACCOUNT_PLAN_PATH,
  createAccountPlanRoute,
} from "./accountLimitRoutes";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import { ACCOUNT_LIMIT_MESSAGE, type AccountLimits } from "./storage/accountPlans";
import type { StorageContext } from "./storage/context";
import {
  chatMessageAppend,
  claimWorkspace,
  closeTestStorages,
  json,
  jsonBody,
  request,
  resolveTestAccountSession,
  sha256,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const KEY = "k".repeat(32);
const unlimited: AccountLimits = {
  storageQuotaBytes: null,
  maxWorkspaces: null,
  maxPublications: null,
};

async function plans() {
  const storage = (await testStorage({
    accountLimits: { ...unlimited, storageQuotaBytes: 50 },
  })) as StorageContext;
  initializeAccountDeletion(storage, "plan-route-key");
  const route = createAccountPlanRoute({ storage, key: KEY });
  const send = (
    method: string,
    body?: unknown,
    { key = KEY as string | null, user = "ana", query = "" } = {},
  ) =>
    route(
      new Request(`http://sync-relay:1788${ACCOUNT_PLAN_PATH}${encodeURIComponent(user)}${query}`, {
        method,
        headers: key === null ? {} : { [ACCOUNT_PLAN_KEY_HEADER]: key },
        ...(body === undefined
          ? {}
          : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }),
    );
  return { storage, send };
}

const plus = { planName: "Plus", storageQuotaBytes: 5000, maxWorkspaces: 3, maxPublications: 3 };

describe("account plan route", () => {
  it("answers 404 without the plan key", async () => {
    const { send } = await plans();
    for (const key of [null, "", "x".repeat(32)]) {
      const response = await send("GET", undefined, { key });
      expect(response.status).toBe(404);
      expect(await json(response)).toEqual({ ok: false, error: "not found" });
    }
  });

  it("refuses malformed and oversized bodies", async () => {
    const { send } = await plans();
    for (const body of [
      "not json",
      { ...plus },
      { ...plus, updatedAtMs: -1 },
      { ...plus, planName: "", updatedAtMs: 1 },
      { ...plus, maxWorkspaces: 0, updatedAtMs: 1 },
      { ...plus, extra: true, updatedAtMs: 1 },
    ])
      expect((await send("PUT", body)).status).toBe(400);
    expect(
      (await send("PUT", { ...plus, planName: "x".repeat(1100), updatedAtMs: 1 })).status,
    ).toBe(413);
    expect((await send("POST", { ...plus, updatedAtMs: 1 })).status).toBe(405);
    // DELETE requires an explicit non-negative safe integer revision.
    for (const [body, query] of [
      [undefined, ""],
      [undefined, "?updatedAtMs="],
      [undefined, "?updatedAtMs=abc"],
      [undefined, "?updatedAtMs=-1"],
      ["null", ""],
      [[], ""],
      [{ updatedAtMs: null }, ""],
      [{ updatedAtMs: "20" }, ""],
      [{ updatedAtMs: 20, extra: true }, ""],
    ] as const) {
      expect((await send("DELETE", body, { query })).status).toBe(400);
    }
  });

  it("tells billing a deleted account is gone, on every method", async () => {
    const { storage, send } = await plans();
    await send("PUT", { ...plus, updatedAtMs: 10 });
    fenceAccount(storage, "plan-route-key", "ana", "ana@dohc.test");
    for (const [method, body] of [
      ["GET", undefined],
      ["PUT", { ...plus, updatedAtMs: 30 }],
      ["DELETE", { updatedAtMs: 30 }],
    ] as const) {
      const response = await send(method, body);
      expect(response.status).toBe(404);
      expect(await json(response)).toMatchObject({ ok: false, code: "account_deleted" });
    }
  });
});

async function relay(limits: Partial<AccountLimits>) {
  const storage = await testStorage({ accountLimits: { ...unlimited, ...limits } });
  const h = testHandler(storage, {
    resolveAccountSession: resolveTestAccountSession,
    billingUrl: "https://billing.dohc.test/plan",
  });
  await claimWorkspace(h, "owner", "w");
  return { storage, h };
}

describe("account usage and refusals", () => {
  it("shows the signed-in account its usage, plan and billing page", async () => {
    const { h } = await relay({ storageQuotaBytes: 1000, maxWorkspaces: 3 });
    await h(request("owner", `/sync/w/blobs/${sha256("hello")}`, { method: "PUT", body: "hello" }));
    const response = await h(request("owner", "/sync/account/usage"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await json(response)).toEqual({
      ok: true,
      planName: null,
      storageBytes: expect.any(Number),
      storageLimitBytes: 1000,
      workspaces: 1,
      workspaceLimit: 3,
      publications: 0,
      publicationLimit: null,
      billingUrl: "https://billing.dohc.test/plan",
    });
    const cookie = request("owner", "/sync/account/usage");
    cookie.headers.set("cookie", "session=1");
    expect((await h(cookie)).status).toBe(404);
    expect((await h(request("owner", "/sync/account/usage", { method: "POST" }))).status).toBe(405);
  });

  it("tells the owner which limit it reached and tells anyone else nothing", async () => {
    const { h } = await relay({ storageQuotaBytes: 400 });
    const used = Number(
      (await json(await h(request("owner", "/sync/account/usage")))).storageBytes,
    );
    const shared = await json(
      await h(
        request(
          "owner",
          "/sync/w/shares",
          jsonBody({ recipientUserId: "ana", paths: ["notes"], access: "edit" }),
        ),
      ),
    );
    const big = "x".repeat(401);
    const owner = await h(
      request("owner", `/sync/w/blobs/${sha256(big)}`, { method: "PUT", body: big }),
    );
    expect(owner.status).toBe(413);
    expect(await json(owner)).toEqual({
      ok: false,
      code: "quota_exceeded",
      error: "This account has reached its storage limit.",
      limit: { scope: "account", unit: "bytes", limit: 400, actual: expect.any(Number) },
    });
    const recipient = await h(
      request("ana", `/sync/shares/${String(shared.shareId)}/blobs/${sha256(big)}`, {
        method: "PUT",
        body: big,
      }),
    );
    expect(recipient.status).toBe(413);
    expect(await json(recipient)).toEqual({
      ok: false,
      code: "quota_exceeded",
      error: ACCOUNT_LIMIT_MESSAGE,
    });
    expect(used).toBeLessThan(400);
  });

  it("applies account storage limits to new chat appends while keeping maintenance ops working", async () => {
    const { h } = await relay({ storageQuotaBytes: 1 });
    const postLog = (originSeq: number, opKind: string, payload: Record<string, unknown>) =>
      h(
        request(
          "owner",
          "/sync/w/log",
          jsonBody({
            originId: "laptop",
            ops: [{ originSeq, opKind, payload, recordedAtMs: 100 + originSeq }],
          }),
        ),
      );
    const chat = chatMessageAppend("m1", "t1", "x".repeat(600), { authorUserId: "owner" });
    const blocked = await postLog(0, chat.opKind, chat.payload);
    expect(blocked.status).toBe(413);
    expect(await json(blocked)).toMatchObject({
      code: "quota_exceeded",
      error: "This account has reached its storage limit.",
      limit: { scope: "account", unit: "bytes", limit: 1 },
    });
    // Exempt delete moments and secret deletions still succeed even past a 1-byte storage limit.
    const del = await postLog(0, "moment.append", {
      objectId: "obj-1",
      momentId: "m-del",
      versionId: "main",
      operation: "delete",
      recordedAtMs: 101,
    });
    expect(del.status).toBe(200);
    const secretDel = await postLog(1, "secret.file.delete", {
      objectId: "sec-1",
      versionId: "main",
      path: ".env",
      recordedAtMs: 102,
    });
    expect(secretDel.status).toBe(200);
  });

  it("refuses a workspace past the account's limit, with a unit-specific message for its owner", async () => {
    const { h } = await relay({ maxWorkspaces: 1 });
    const response = await h(
      request("owner", "/sync/workspaces", jsonBody({ workspaceId: "second" })),
    );
    expect(response.status).toBe(413);
    expect(await json(response)).toMatchObject({
      error: "This account has reached its home limit.",
      limit: { scope: "account", unit: "workspaces", limit: 1, actual: 1 },
    });
    await claimWorkspace(h, "owner", "w");
  });
});

describe("account limit settings", () => {
  it("reads unset and empty settings as no limit, and 0 publications as publishing off", () => {
    expect(readAccountLimitConfig({})).toEqual({
      limits: unlimited,
      workspaceQuotaBytes: 2 * 1024 ** 3,
      planKey: null,
      billingUrl: null,
    });
    expect(
      readAccountLimitConfig({
        DOHC_RELAY_ACCOUNT_QUOTA_BYTES: "",
        DOHC_RELAY_ACCOUNT_MAX_WORKSPACES: "3",
        DOHC_RELAY_ACCOUNT_MAX_PUBLICATIONS: "0",
        DOHC_RELAY_ACCOUNT_PLAN_KEY: KEY,
        DOHC_SERVER_BILLING_URL: "https://billing.dohc.test/",
      }),
    ).toEqual({
      limits: { storageQuotaBytes: null, maxWorkspaces: 3, maxPublications: 0 },
      workspaceQuotaBytes: 2 * 1024 ** 3,
      planKey: KEY,
      billingUrl: "https://billing.dohc.test/",
    });
  });

  it("reads one workspace's storage limit, which stays 2 GiB when empty, and refuses anything else", () => {
    const read = (value: string) =>
      readAccountLimitConfig({ SYNC_RELAY_WORKSPACE_QUOTA_BYTES: value }).workspaceQuotaBytes;
    expect(read("")).toBe(2 * 1024 ** 3);
    expect(read("10737418240")).toBe(10 * 1024 ** 3);
    for (const value of ["0", "-1", "1.5", "2e9", "10GB", "9007199254740992"])
      expect(() => read(value)).toThrow(
        `SYNC_RELAY_WORKSPACE_QUOTA_BYTES must be an integer of at least 1, or unset for 2 GiB, got "${value}".`,
      );
  });
});
