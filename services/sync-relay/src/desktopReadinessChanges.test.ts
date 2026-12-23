import { afterEach, expect, it, vi } from "vitest";
import { notifyDesktopReadiness, observeDesktopReadiness } from "./desktopReadinessChanges";
import { fixture as ticketFixture, scope } from "./liveTickets.test-helper";
import { hasRelayWriteObservers, notifyRelayWrite, observeRelayWrites } from "./relayWriteChanges";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { moment, sha256, type MomentOptions } from "./testing";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

it("routes share, workspace and path changes without waking other waits or following global writes", async () => {
  const storage = {},
    first = vi.fn(),
    second = vi.fn(),
    otherStorage = vi.fn();
  const stops = [
    observeDesktopReadiness(
      storage,
      { shareId: "first", workspaceId: "workspace", path: "docs/a.md" },
      first,
    ),
    observeDesktopReadiness(
      storage,
      { shareId: "second", workspaceId: "workspace", path: "docs/b.md" },
      second,
    ),
    observeDesktopReadiness(
      {},
      { shareId: "first", workspaceId: "workspace", path: "docs/a.md" },
      otherStorage,
    ),
  ];
  notifyRelayWrite(storage);
  notifyDesktopReadiness(storage, { workspaceId: "workspace", path: "docs/a.md" });
  await new Promise<void>(queueMicrotask);
  expect(first).toHaveBeenCalledOnce();
  expect(second).not.toHaveBeenCalled();
  expect(otherStorage).not.toHaveBeenCalled();
  notifyDesktopReadiness(storage, { shareId: "second" });
  await new Promise<void>(queueMicrotask);
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  notifyDesktopReadiness(storage, { workspaceId: "workspace" });
  notifyDesktopReadiness(storage, { workspaceId: "other" });
  await new Promise<void>(queueMicrotask);
  expect(first).toHaveBeenCalledTimes(2);
  expect(second).toHaveBeenCalledTimes(2);
  expect(otherStorage).not.toHaveBeenCalled();
  notifyDesktopReadiness(storage, { shareId: "first" });
  stops.forEach((stop) => stop());
  await new Promise<void>(queueMicrotask);
  expect(first).toHaveBeenCalledTimes(2);
});

const KEY = "k".repeat(32);

// A workspace whose path Share gives reader-1 Edit on docs/a.md. Two waits:
// the reader's, and one in another workspace.
async function home() {
  const f = await ticketFixture();
  cleanups.push(f.close);
  const storage = f.storage as StorageContext,
    workspaceId = scope.workspaceId;
  storage.claimWorkspaceIdentity({
    workspaceId,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  initializeAccountDeletion(storage, KEY);
  // The owner's computer writes a file.
  const capture = (path: string, content: string, options: MomentOptions = {}) => {
    storage.putBlob({
      workspaceId,
      sha256: sha256(content),
      content: new TextEncoder().encode(content),
      createdAtMs: 8,
    });
    const { payload, ...op } = moment(path, content, {
      originSeq: storage.maxOriginSeq(workspaceId, "owner-desktop") + 1,
      ...options,
    });
    storage.appendLogBatch({
      workspaceId,
      originId: "owner-desktop",
      ops: [{ ...op, payloadJson: JSON.stringify(payload) }],
    });
  };
  const raw = (sql: string, ...params: string[]) =>
    storage.tx(() => {
      expect(storage.db.prepare(sql).run(...params).changes).toBe(1);
    });
  const woke = new Set<string>();
  const waits = [
    ["reader", { shareId: scope.shareId, workspaceId, path: "docs/b.md" }],
    ["elsewhere", { shareId: "other-share", workspaceId: "workspace-2", path: "docs/a.md" }],
  ] as const;
  for (const [who, wait] of waits) {
    const stop = observeDesktopReadiness(storage, wait, () => woke.add(who));
    cleanups.push(async () => stop());
  }
  const woken = async () => {
    await new Promise<void>(queueMicrotask);
    const names = [...woke].sort();
    woke.clear();
    return names;
  };
  return { storage, workspaceId, capture, raw, woken };
}
type Home = Awaited<ReturnType<typeof home>>;

// Each write that can narrow a waiting open wakes the waits on the Share or
// Workspace it touched, once it commits. A wake is a re-check, never a grant.
it.each<[string, (h: Home) => unknown, string[]]>([
  [
    "the reader's grant is revoked",
    (h) =>
      h.storage.revokeShareGrant({
        shareId: scope.shareId,
        grantId: scope.grantId,
        revokedAtMs: 7,
      }),
    ["reader"],
  ],
  ["the owner revokes the path Share", (h) => h.storage.revokeShare(scope.shareId, 7), ["reader"]],
  [
    "the owner deletes their account",
    (h) => fenceAccount(h.storage, KEY, "owner-1", "owner@example.test"),
    ["reader"],
  ],
  [
    "the workspace's owner changes",
    (h) =>
      h.raw(
        "UPDATE sync_relay_workspaces SET owner_user_id = 'owner-2' WHERE workspace_id = ?",
        h.workspaceId,
      ),
    ["reader"],
  ],
  // Writes that narrow nothing wake nobody.
  ["the owner's computer writes a file", (h) => h.capture("notes/c.md", "hello"), []],
])("%s", async (_, change, expected) => {
  const h = await home();
  await h.woken();
  const result = change(h);
  if (result && typeof result === "object" && "ok" in result)
    expect(result).toMatchObject({ ok: true });
  expect(await h.woken()).toEqual(expected);
});

it("wakes after commit from either write path, and not for a write that rolls back", async () => {
  const h = await home();
  const narrow = (access: "view" | "edit") =>
    h.storage.db
      .prepare("UPDATE sync_relay_share_grants SET access = ? WHERE grant_id = ?")
      .run(access, scope.grantId);
  expect(hasRelayWriteObservers(h.storage)).toBe(false);
  expect(() =>
    h.storage.tx(() => {
      narrow("view");
      throw new Error("rolled back");
    }),
  ).toThrow("rolled back");
  expect(await h.woken()).toEqual([]);
  // A rolled-back row is not delivered by the next commit.
  h.storage.tx(() => {});
  expect(await h.woken()).toEqual([]);
  h.storage.quietTx(() => narrow("view"));
  expect(await h.woken()).toEqual(["reader"]);
  const stop = observeRelayWrites(h.storage, () => {});
  try {
    h.storage.tx(() => narrow("edit"));
    expect(await h.woken()).toEqual(["reader"]);
  } finally {
    stop();
  }
});
