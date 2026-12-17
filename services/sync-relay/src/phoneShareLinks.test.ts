import { afterEach, expect, it } from "vitest";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  jsonBody,
  moment,
  putBlob,
  request,
  resolveTestAccountSession,
  SHARE_WEB_ORIGIN,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const LINK_KEY = "k".repeat(32);

async function fixture() {
  const storage = (await testStorage()) as StorageContext;
  let now = 2_000;
  const h = testHandler(storage, {
    nowMs: () => now,
    resolvePhoneCapableAccountSession: resolveTestAccountSession,
    linkKey: LINK_KEY,
    shareWebOrigin: SHARE_WEB_ORIGIN,
  });
  await claimWorkspace(h, "ana", "trip");
  await putBlob(h, "ana", "trip", "# Plan");
  await appendLog(
    h,
    "ana",
    "trip",
    [moment("docs/plan.md", "# Plan", { objectId: "obj-plan", originSeq: 0 })],
    {
      originId: "device-1",
    },
  );
  await putBlob(h, "ana", "trip", "SECRET=1");
  await appendLog(
    h,
    "ana",
    "trip",
    [moment("docs/.env", "SECRET=1", { objectId: "obj-env", originSeq: 1 })],
    {
      originId: "device-1",
    },
  );
  expect(
    storage.members.invite({
      workspaceId: "trip",
      actorUserId: "ana",
      workspaceName: "Lisbon",
      email: "ben@dohc.test",
      recipientUserId: "ben",
      newMemberId: () => "member-ben",
      newGrantId: () => "grant-ben",
      newShareId: () => "share-trip",
      nowMs: now,
    }),
  ).toMatchObject({ ok: true });

  const call = async (who: string, args: unknown, workspace = "trip") => {
    const response = await h(
      request(null, `/sync/${workspace}/ops/shareFileLink`, {
        ...jsonBody(args),
        headers: { "content-type": "application/json", authorization: `Bearer ${who}` },
      }),
    );
    return {
      status: response.status,
      cacheControl: response.headers.get("cache-control"),
      body: (await response.json()) as {
        ok: boolean;
        code?: string;
        result?: {
          shareId: string;
          grantId: string;
          access: string;
          path: string;
          reused: boolean;
          url?: string;
          urlUnavailable?: boolean;
        };
      },
    };
  };
  return { h, storage, call };
}

it("creates, reuses, and enforces idempotency for owner single-file phone share links with no-store", async () => {
  const f = await fixture();
  const opId = "11111111-1111-4111-8111-111111111111";
  const first = await f.call("phone:ana", {
    path: "docs/plan.md",
    access: "view",
    subjectName: "plan.md",
    expectedObjectId: "obj-plan",
    operationId: opId,
  });
  expect(first.status).toBe(200);
  expect(first.cacheControl).toBe("no-store");
  expect(first.body.result).toMatchObject({
    access: "view",
    path: "docs/plan.md",
    reused: false,
  });
  expect(first.body.result?.url?.startsWith(`${SHARE_WEB_ORIGIN}/`)).toBe(true);

  // Re-calling with the same operationId returns the exact same grant and URL.
  const replay = await f.call("phone:ana", {
    path: "docs/plan.md",
    access: "view",
    subjectName: "plan.md",
    operationId: opId,
  });
  expect(replay.status).toBe(200);
  expect(replay.body.result).toEqual({ ...first.body.result, reused: true });

  // Changing arguments under the same operationId conflicts.
  const changed = await f.call("phone:ana", {
    path: "docs/plan.md",
    access: "comment",
    subjectName: "plan.md",
    operationId: opId,
  });
  expect(changed.status).toBe(409);

  // Re-calling without operationId reuses the existing active single-file View link instead of minting duplicates.
  const reused = await f.call("phone:ana", { path: "docs/plan.md", access: "view" });
  expect(reused.status).toBe(200);
  expect(reused.body.result).toEqual({ ...first.body.result, reused: true });

  // Requesting Comment access creates a distinct Comment link for the same file.
  const comment = await f.call("phone:ana", { path: "docs/plan.md", access: "comment" });
  expect(comment.status).toBe(200);
  expect(comment.body.result?.reused).toBe(false);
  expect(comment.body.result?.access).toBe("comment");
  expect(comment.body.result?.grantId).not.toBe(first.body.result?.grantId);

  // Reusing a link with an operationId records a receipt, so revoking the link and replaying returns urlUnavailable instead of minting a new link.
  const reuseOpId = "22222222-2222-4222-8222-222222222222";
  const reusedWithOp = await f.call("phone:ana", {
    path: "docs/plan.md",
    access: "view",
    operationId: reuseOpId,
  });
  expect(reusedWithOp.status).toBe(200);
  expect(reusedWithOp.body.result?.grantId).toBe(first.body.result?.grantId);
  f.storage.revokeShareGrant({
    shareId: first.body.result!.shareId,
    grantId: first.body.result!.grantId,
    revokedAtMs: 3_000,
  });
  const afterRevokeReplay = await f.call("phone:ana", {
    path: "docs/plan.md",
    access: "view",
    operationId: reuseOpId,
  });
  expect(afterRevokeReplay.status).toBe(200);
  expect(afterRevokeReplay.body.result).toMatchObject({
    grantId: first.body.result?.grantId,
    urlUnavailable: true,
  });
});

it("refuses non-phone sessions, members, hidden files, Edit links, stale objectIds, hidden workspaces, and fenced accounts", async () => {
  const f = await fixture();
  // Desktop / browser sessions and members get 404.
  expect((await f.call("user:ana", { path: "docs/plan.md", access: "view" })).status).toBe(404);
  expect((await f.call("phone:ben", { path: "docs/plan.md", access: "view" })).status).toBe(404);
  // Edit access, hidden paths, extra fields, and invalid paths get 400.
  expect((await f.call("phone:ana", { path: "docs/plan.md", access: "edit" })).status).toBe(400);
  expect((await f.call("phone:ana", { path: "docs/.env", access: "view" })).status).toBe(400);
  expect(
    (await f.call("phone:ana", { path: "docs/plan.md", access: "view", extra: true })).status,
  ).toBe(400);
  // Missing file gets 404; stale expectedObjectId gets 409.
  expect((await f.call("phone:ana", { path: "docs/missing.md", access: "view" })).status).toBe(404);
  expect(
    (
      await f.call("phone:ana", {
        path: "docs/plan.md",
        access: "view",
        expectedObjectId: "stale-obj",
      })
    ).status,
  ).toBe(409);
  // Show on phone off gets 404.
  f.storage.setShowOnPhone({ userId: "ana", workspaceId: "trip", showOnPhone: false });
  expect((await f.call("phone:ana", { path: "docs/plan.md", access: "view" })).status).toBe(404);
  f.storage.setShowOnPhone({ userId: "ana", workspaceId: "trip", showOnPhone: true });
  // Fenced account gets 404.
  initializeAccountDeletion(f.storage, "deletion-key");
  fenceAccount(f.storage, "deletion-key", "ana", "ana@dohc.test");
  expect((await f.call("phone:ana", { path: "docs/plan.md", access: "view" })).status).toBe(404);
});
