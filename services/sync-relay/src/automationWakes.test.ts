import { afterEach, describe, expect, it } from "vitest";
import { AUTOMATION_WAKE_PREFIX } from "@dohc/workspace-contracts/relay";
import {
  closeTestStorages,
  inspectDatabase,
  jsonBody,
  request,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const workspaceId = "workspace-wake";
const wake = {
  automationId: "collection:Tasks#ask",
  name: "Ask",
  depth: 3,
  body: "Check the task.",
};

async function world() {
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId, ownerUserId: "owner", createdAtMs: 1 });
  let clock = 10_000;
  const handler = testHandler(storage, { nowMs: () => clock });
  const post = (effectId = "claim/hash/0/wake", startedAtMs = 10_000) =>
    storage.postAutomationWake({
      workspaceId,
      ownerUserId: "owner",
      claimId: "claim",
      keySeed: "hash",
      effectId,
      wake,
      senderLabel: "Ice",
      nowMs: clock,
      startedAtMs,
    }).noticeId;
  const list = (user = "owner") =>
    storage.readNoticeChanges({ recipientUserId: user, cursor: null, limit: 200, nowMs: clock })
      .notices;
  const dismiss = async (
    noticeId: string,
    user: string,
    installId?: string,
    receiptOnly = false,
  ) => {
    const response = await handler(
      request(
        user,
        "/sync/notices/marks",
        jsonBody({
          marks: [{ noticeId, mark: "dismissed" }],
          ...(receiptOnly ? { receiptOnly } : {}),
          ...(installId === undefined ? {} : { installId }),
        }),
      ),
    );
    expect(response.status).toBe(200);
    return ((await response.json()) as { dismissed: string[] }).dismissed;
  };
  return {
    storage,
    handler,
    post,
    list,
    dismiss,
    advance: (by: number) => {
      clock += by;
    },
  };
}

describe("relay-only agent wake notices", () => {
  it("checks a delivery receipt without taking a pending wake", async () => {
    const w = await world();
    const id = w.post();
    expect(await w.dismiss(id, "owner", "laptop", true)).toEqual([]);
    expect(w.list()[0]?.wake).toEqual(wake);
    expect(await w.dismiss(id, "owner", "desktop")).toEqual([id]);
    expect(await w.dismiss(id, "owner", "laptop", true)).toEqual([]);
    expect(await w.dismiss(id, "owner", "desktop", true)).toEqual([id]);
    expect(await w.dismiss(id, "another", "desktop", true)).toEqual([]);
  });

  it("keeps an unverifiable wake visible without delivering or awarding it", async () => {
    const w = await world();
    const id = w.post();
    const db = inspectDatabase(storagePath(w.storage));
    try {
      db.prepare("UPDATE sync_relay_automation_wakes SET payload_json = ? WHERE notice_id = ?").run(
        JSON.stringify(wake),
        id,
      );
    } finally {
      db.close();
    }
    const notice = w.list()[0]!;
    expect(notice.wake).toBeUndefined();
    expect(notice.body).toContain("verify");
    expect(await w.dismiss(id, "owner", "old-client")).toEqual([]);
    const fresh = w.post("new/wake");
    expect(w.list().find((row) => row.noticeId === id)?.kind).toBe("automation-notify");
    expect(await w.dismiss(id, "owner")).toEqual([id]);
    expect(await w.dismiss(id, "owner", "old-client")).toEqual([]);
    expect(w.list().find((row) => row.noticeId === fresh)).toMatchObject({
      ownerStarted: true,
      wake,
    });
    expect(await w.dismiss(fresh, "owner", "laptop")).toEqual([fresh]);
  });

  it("rejects public wake kinds and reserved IDs, including self posts", async () => {
    const w = await world();
    for (const user of ["owner", "collaborator"]) {
      for (const fields of [
        { kind: "automation-wake", noticeId: "forged" },
        { kind: "automation-notify", noticeId: AUTOMATION_WAKE_PREFIX + "a".repeat(64) },
      ]) {
        const response = await w.handler(
          request(
            user,
            "/sync/notices",
            jsonBody({
              workspaceId,
              recipientUserId: user,
              originInstallId: "laptop",
              title: "Forged",
              body: "",
              target: {},
              ...fields,
              wake,
            }),
          ),
        );
        expect(response.status).toBe(400);
      }
    }
    expect(w.list()).toEqual([]);
  });

  it("derives the recipient from workspace ownership and gives only one owner's computer the wake", async () => {
    const w = await world();
    expect(() =>
      w.storage.postAutomationWake({
        workspaceId,
        ownerUserId: "collaborator",
        claimId: "claim",
        keySeed: "hash",
        effectId: "forged",
        startedAtMs: 10_000,
        wake,
        senderLabel: "Ana",
        nowMs: 10_000,
      }),
    ).toThrow();
    w.post();
    w.post();
    expect(w.list()).toHaveLength(1);
    const notice = w.list()[0]!;
    expect(notice.wake).toEqual(wake);
    expect(w.list("collaborator")).toEqual([]);
    expect(await w.dismiss(notice.noticeId, "collaborator", "laptop")).toEqual([]);
    expect(await w.dismiss(notice.noticeId, "owner", "server")).toEqual([]);
    const results = await Promise.all([
      w.dismiss(notice.noticeId, "owner", "laptop"),
      w.dismiss(notice.noticeId, "owner", "desktop"),
    ]);
    expect(results.filter((ids) => ids.length)).toHaveLength(1);
    expect(await w.dismiss(notice.noticeId, "owner", "laptop")).toEqual(results[0]);
    expect(await w.dismiss(notice.noticeId, "owner", "desktop")).toEqual(results[1]);
    expect(w.list()[0]!.wake).toBeUndefined();
  });

  it.each(["deleted", "transferred"])(
    "tombstones parked wakes when their workspace is %s",
    async (change) => {
      const w = await world();
      const id = w.post();
      const before = w.storage.readNoticeChanges({
        recipientUserId: "owner",
        cursor: null,
        limit: 200,
        nowMs: 10_000,
      });
      const db = inspectDatabase(storagePath(w.storage));
      try {
        db.prepare(
          change === "deleted"
            ? "DELETE FROM sync_relay_workspaces WHERE workspace_id = ?"
            : "UPDATE sync_relay_workspaces SET owner_user_id = 'other' WHERE workspace_id = ?",
        ).run(workspaceId);
      } finally {
        db.close();
      }
      const after = w.storage.readNoticeChanges({
        recipientUserId: "owner",
        cursor: { seq: Number(before.nextCursor), snapshotHead: null },
        limit: 200,
        nowMs: 10_001,
      });
      expect(after.notices).toEqual([
        expect.objectContaining({ noticeId: id, removed: true, body: "", target: null }),
      ]);
      expect(after.notices[0]!.wake).toBeUndefined();
      expect(w.list()).toEqual([]);
      const inspect = inspectDatabase(storagePath(w.storage));
      try {
        expect(
          inspect.prepare("SELECT count(*) AS n FROM sync_relay_automation_wakes").get()?.n,
        ).toBe(0);
      } finally {
        inspect.close();
      }
    },
  );

  it("refuses a former owner's dismissal", async () => {
    const w = await world();
    const id = w.post();
    const db = inspectDatabase(storagePath(w.storage));
    try {
      db.prepare(
        "UPDATE sync_relay_workspaces SET owner_user_id = 'other' WHERE workspace_id = ?",
      ).run(workspaceId);
    } finally {
      db.close();
    }
    const response = await w.handler(
      request(
        "owner",
        "/sync/notices/marks",
        jsonBody({ installId: "laptop", marks: [{ noticeId: id, mark: "dismissed" }] }),
      ),
    );
    expect(response.status).toBe(403);
  });

  it("rejects excess authority and invalid chain depth in a payload", async () => {
    const w = await world();
    for (const invalid of [
      { ...wake, depth: 0 },
      { ...wake, depth: 5 },
      { ...wake, body: "x".repeat(65_537) },
      { ...wake, command: "arbitrary-runner" },
    ]) {
      expect(() =>
        w.storage.postAutomationWake({
          workspaceId,
          ownerUserId: "owner",
          claimId: "claim",
          keySeed: "hash",
          effectId: "bad",
          startedAtMs: 10_000,
          wake: invalid,
          senderLabel: "Ice",
          nowMs: 10_000,
        }),
      ).toThrow();
    }
    expect(w.list()).toEqual([]);
  });
});
