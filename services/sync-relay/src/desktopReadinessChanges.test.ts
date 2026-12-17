import { afterEach, expect, it, vi } from "vitest";
import { folderMarkerText, parseAccessRule } from "@dohc/security-contract/access-rules";
import { notifyDesktopReadiness, observeDesktopReadiness } from "./desktopReadinessChanges";
import { fixture as ticketFixture, scope } from "./liveTickets.test-helper";
import { hasRelayWriteObservers, notifyRelayWrite, observeRelayWrites } from "./relayWriteChanges";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { chatChannelCreate, moment, sequenced, sha256, type MomentOptions } from "./testing";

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
const MARKER = "docs/.dohc-access";

// A workspace whose members hold Edit on the members' Share, and whose path
// Share gives reader-1 Edit on docs/a.md. Three waits: a member's, the
// reader's, and one in another workspace.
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
  expect(
    storage.members.invite({
      workspaceId,
      actorUserId: "owner-1",
      workspaceName: "Plans",
      email: "sam@example.test",
      recipientUserId: "member-1",
      newMemberId: () => "member-entry",
      newGrantId: () => "member-grant",
      newShareId: () => "members-share",
      nowMs: 5,
    }),
  ).toMatchObject({ ok: true });
  const setLevel = (level: "view" | "edit") =>
    storage.members.setLevel({
      workspaceId,
      actorUserId: "owner-1",
      level,
      workspaceName: undefined,
      newShareId: () => "unused-share",
      nowMs: 6,
    });
  expect(setLevel("edit")).toEqual({ ok: true });
  initializeAccountDeletion(storage, KEY);
  const rule = (change: Parameters<typeof storage.changeFolderRule>[0]["change"]) => {
    const result = storage.changeFolderRule({
      workspaceId,
      actorUserId: "owner-1",
      change,
      nowMs: 7,
    });
    if (!result.ok) throw new Error(result.reason);
    return result;
  };
  const docsRule = (text: string) =>
    rule({ kind: "create", folder: "docs", rule: parseAccessRule(text)! });
  const setRole = (role: "admin" | "member") =>
    storage.members.setRole({
      workspaceId,
      actorUserId: "owner-1",
      memberId: "member-entry",
      role,
    });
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
  const markerObject = () =>
    storage.objectIdAtPathInVersion({ workspaceId, versionId: "main", path: MARKER })!;
  const markerText = () => {
    const { ruleId, revision } = storage.readFolderRules(workspaceId)[0]!;
    return folderMarkerText(ruleId, revision);
  };
  const raw = (sql: string, ...params: string[]) =>
    storage.tx(() => {
      expect(storage.db.prepare(sql).run(...params).changes).toBe(1);
    });
  const woke = new Set<string>();
  const waits = [
    ["member", { shareId: "members-share", workspaceId, path: "docs/a.md" }],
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
  return {
    storage,
    workspaceId,
    setLevel,
    rule,
    docsRule,
    setRole,
    capture,
    markerObject,
    markerText,
    raw,
    woken,
  };
}
type Home = Awaited<ReturnType<typeof home>>;

// Each write that can narrow a waiting open wakes the waits on the Share or
// Workspace it touched, once it commits. A wake is a re-check, never a grant.
it.each<[string, ((h: Home) => unknown) | null, (h: Home) => unknown, string[]]>([
  ["the members' level drops to View", null, (h) => h.setLevel("view"), ["member"]],
  [
    "the owner removes the member",
    null,
    (h) =>
      h.storage.members.remove({
        workspaceId: h.workspaceId,
        actorUserId: "owner-1",
        memberId: "member-entry",
        nowMs: 7,
      }),
    ["member", "reader"],
  ],
  [
    "the member leaves",
    null,
    (h) => h.storage.members.leave({ workspaceId: h.workspaceId, userId: "member-1", nowMs: 7 }),
    ["member", "reader"],
  ],
  [
    "the owner ends membership",
    null,
    (h) => h.storage.members.end({ workspaceId: h.workspaceId, actorUserId: "owner-1", nowMs: 7 }),
    ["member", "reader"],
  ],
  ["the owner sets a View rule", null, (h) => h.docsRule("members: view\n"), ["member", "reader"]],
  [
    "the owner changes a rule",
    (h) => h.docsRule("members: edit\n"),
    (h) => {
      const { ruleId, revision } = h.storage.readFolderRules(h.workspaceId)[0]!;
      return h.rule({
        kind: "change",
        ruleId,
        revision,
        rule: parseAccessRule("members: view\n")!,
      });
    },
    ["member", "reader"],
  ],
  [
    "the owner clears a rule",
    (h) => h.docsRule("members: edit\n"),
    (h) => {
      const { ruleId, revision } = h.storage.readFolderRules(h.workspaceId)[0]!;
      return h.rule({ kind: "clear", ruleId, revision });
    },
    ["member", "reader"],
  ],
  [
    "an Admin becomes a Member",
    (h) => h.setRole("admin"),
    (h) => h.setRole("member"),
    ["member", "reader"],
  ],
  [
    "the owner's computer captures a rule's marker in the page's folder",
    (h) => h.rule({ kind: "create", folder: "plans", rule: parseAccessRule("members: view\n")! }),
    (h) => {
      const { ruleId, revision } = h.storage.readFolderRules(h.workspaceId)[0]!;
      h.capture(MARKER, folderMarkerText(ruleId, revision), { objectId: "copied-marker" });
    },
    ["member", "reader"],
  ],
  [
    "the owner's computer moves a rule's marker to another folder",
    (h) => h.docsRule("members: edit\n"),
    (h) => {
      const marker = h.markerText();
      h.capture("plans/.dohc-access", marker, {
        objectId: h.markerObject(),
        operation: "rename",
        beforePath: MARKER,
        beforeContent: marker,
      });
    },
    ["member", "reader"],
  ],
  [
    "the reader's grant drops to View",
    null,
    (h) =>
      h.storage.retuneNamedShareGrant({
        shareId: scope.shareId,
        grantId: scope.grantId,
        access: "view",
        changedAtMs: 7,
        guard: () => {},
      }),
    ["reader"],
  ],
  [
    "the reader's grant is revoked",
    null,
    (h) =>
      h.storage.revokeShareGrant({
        shareId: scope.shareId,
        grantId: scope.grantId,
        revokedAtMs: 7,
      }),
    ["reader"],
  ],
  [
    "the owner removes the reader",
    null,
    (h) =>
      h.storage.removeShareAccess({
        shareId: scope.shareId,
        actorUserId: "owner-1",
        grantId: scope.grantId,
        nowMs: 7,
      }),
    ["reader"],
  ],
  [
    "the owner revokes the path Share",
    null,
    (h) => h.storage.revokeShare(scope.shareId, 7),
    ["reader"],
  ],
  [
    "the owner deletes their account",
    null,
    (h) => fenceAccount(h.storage, KEY, "owner-1", "owner@example.test"),
    ["member", "reader"],
  ],
  [
    "the member deletes their account",
    null,
    (h) => fenceAccount(h.storage, KEY, "member-1", "sam@example.test"),
    ["member"],
  ],
  [
    "the member's verified email changes",
    (h) => h.storage.refreshAccountEmail("member-1", { verifiedEmail: "sam@example.test" }, 6),
    (h) => h.storage.refreshAccountEmail("member-1", { verifiedEmail: "sam@other.test" }, 7),
    ["member"],
  ],
  [
    "a Share's selector changes",
    null,
    (h) =>
      h.raw(
        `UPDATE sync_relay_shares SET selector_json = '{"paths":["docs/c.md"],"versionId":null}' WHERE share_id = ?`,
        scope.shareId,
      ),
    ["reader"],
  ],
  [
    "the workspace's owner changes",
    null,
    (h) =>
      h.raw(
        "UPDATE sync_relay_workspaces SET owner_user_id = 'owner-2' WHERE workspace_id = ?",
        h.workspaceId,
      ),
    ["member", "reader"],
  ],
  // Writes that narrow nothing wake nobody.
  [
    "a chat channel is created",
    null,
    (h) => {
      const ops = sequenced(
        [
          chatChannelCreate("c".repeat(26), {
            kind: "channel",
            name: "Events",
            type: "both",
            folderPath: "events",
          }),
        ],
        h.storage.maxOriginSeq(h.workspaceId, "owner-desktop") + 1,
      );
      h.storage.appendLogBatch({
        workspaceId: h.workspaceId,
        originId: "owner-desktop",
        ops: ops.map(({ payload, ...op }) => ({ ...op, payloadJson: JSON.stringify(payload) })),
      });
    },
    [],
  ],
  ["the owner's computer writes a file", null, (h) => h.capture("notes/c.md", "hello"), []],
  // ADR 0017: the rule holds until its marker is captured elsewhere.
  [
    "the owner's computer deletes a rule's marker",
    (h) => h.docsRule("members: edit\n"),
    (h) =>
      h.capture(MARKER, h.markerText(), {
        objectId: h.markerObject(),
        operation: "delete",
        beforeContent: h.markerText(),
        afterContent: null,
        afterPath: null,
      }),
    [],
  ],
  [
    "a discussion message or a link pause on the members' Share",
    null,
    (h) =>
      h.raw(
        "UPDATE sync_relay_shares SET discussion_revision = discussion_revision + 1, link_writes_paused_at_ms = 8 WHERE share_id = ?",
        "members-share",
      ),
    [],
  ],
  [
    "the workspace is renamed",
    null,
    (h) =>
      h.raw(
        "UPDATE sync_relay_workspaces SET display_name = 'Garden' WHERE workspace_id = ?",
        h.workspaceId,
      ),
    [],
  ],
  [
    "the member's email refresh finds the same email",
    (h) => h.storage.refreshAccountEmail("member-1", { verifiedEmail: "sam@example.test" }, 6),
    (h) => h.storage.refreshAccountEmail("member-1", { verifiedEmail: "SAM@example.test" }, 7),
    [],
  ],
])("%s", async (_, before, change, expected) => {
  const h = await home();
  before?.(h);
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
      .prepare("UPDATE sync_relay_share_grants SET access = ? WHERE grant_id = 'member-grant'")
      .run(access);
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
  expect(await h.woken()).toEqual(["member"]);
  const stop = observeRelayWrites(h.storage, () => {});
  try {
    h.storage.tx(() => narrow("edit"));
    expect(await h.woken()).toEqual(["member"]);
  } finally {
    stop();
  }
});
