import { afterEach, describe, expect, it } from "vitest";
import {
  ACCOUNT_PLAN_KEY_HEADER,
  ACCOUNT_PLAN_PATH,
  createAccountPlanRoute,
} from "./accountLimitRoutes";
import { initializeAccountDeletion } from "./storage/accountDeletion";
import { ACCOUNT_LIMIT_MESSAGE, type AccountLimits } from "./storage/accountPlans";
import type { StorageContext } from "./storage/context";
import {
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
  return { send };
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
});

async function relay(limits: Partial<AccountLimits>) {
  const storage = await testStorage({ accountLimits: { ...unlimited, ...limits } });
  const h = testHandler(storage, {
    resolveAccountSession: resolveTestAccountSession,
    billingUrl: "https://billing.dohc.test/plan",
  });
  await claimWorkspace(h, "owner", "w");
  return { h };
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
});
