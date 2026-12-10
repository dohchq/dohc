import { afterEach, expect, it, vi } from "vitest";
import { MEMBER_OPEN_DEMAND_MS } from "./liveHostingLimits";
import { binding, scope } from "./liveTickets.test-helper";
import {
  personalRouteFixture,
  type PersonalRouteFixtureOptions,
} from "./personalLiveDocumentRoutes.test-helper";
import { request } from "./testing";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const ready = { ok: true, status: "ready", objectId: binding.objectId, binding };

async function expectCode(response: Response, status: number, code: string): Promise<void> {
  expect(response.status, await response.clone().text()).toBe(status);
  expect((await response.json()).code).toBe(code);
}

async function body(response: Response, status: number): Promise<unknown> {
  expect(response.status, await response.clone().text()).toBe(status);
  return await response.json();
}

const fixture = (options: PersonalRouteFixtureOptions = {}) =>
  personalRouteFixture((close) => {
    cleanup.push(close);
  }, options);

// Proves: an agent needs Edit to ask for hosting. At Comment its open writes
// nothing; at Edit the same open answers with the document's binding.
it("refuses an agent at Comment without writing, and answers an agent at Edit with the document's binding", async () => {
  const f = await fixture(),
    commenter = f.agent("commenter", "comment"),
    editor = f.agent("editor");
  f.ready();
  await expectCode(await commenter.open(), 403, "personal_agent_edit_needed");
  expect(f.read()).toBeNull();
  expect(await body(await editor.open(), 200)).toEqual(ready);
  expect(f.read()).toMatchObject({
    shareId: null,
    enabled: true,
    ownerDemand: false,
    demandAtMs: 2_000,
  });
});

// Proves: a document with no native history needs its owner, so the open
// ends at once. One with desktop history, no share and no relay activation
// yet waits until the host has it ready.
it("refuses a document with no native history at once, and holds one with no share or activation until it is ready", async () => {
  const f = await fixture(),
    a = f.agent("editor");
  f.revoke();
  f.blocked.set(binding.objectId, "without-lineage");
  await expectCode(await a.open(), 409, "live-document-without-lineage");
  expect(f.route.held()).toEqual({ waiters: 0, documents: 0 });
  f.blocked.clear();
  f.host.failing.mockReturnValue({ word: "relay-error", since: 0 });
  expect(await body(await a.open(), 409)).toEqual({
    ok: false,
    code: "live-start-failing",
    error:
      "The server can't start live editing for this document. Its owner can resume it to try again.",
  });
  expect(f.route.held()).toEqual({ waiters: 0, documents: 0 });
  f.host.failing.mockReturnValue(undefined);
  const held = a.open();
  await f.holding(1, 1);
  f.ready();
  f.route.evaluateWaiting();
  expect(await body(await held, 200)).toEqual(ready);
  expect(f.route.held()).toEqual({ waiters: 0, documents: 0 });
});

/** member-1 joins the fixture's workspace at Edit. */
function joinAtEdit(f: Awaited<ReturnType<typeof fixture>>): void {
  expect(
    f.storage.inviteWorkspaceMember({
      workspaceId: scope.workspaceId,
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
  expect(
    f.storage.setWorkspaceMemberLevel({
      workspaceId: scope.workspaceId,
      actorUserId: "owner-1",
      level: "edit",
      workspaceName: undefined,
      newShareId: () => "unused-share",
      nowMs: 6,
    }),
  ).toEqual({ ok: true });
}

// Proves: live documents stay owned only (22A). A member's agent at Edit in
// a workspace its person joined at Edit opens nothing and writes nothing.
it("refuses a member's agent at Edit in a workspace its person joined, without writing", async () => {
  const f = await fixture();
  joinAtEdit(f);
  f.ready();
  await expectCode(
    await f.agent("member-helper", "edit", "member-1").open(),
    403,
    "personal_agent_out_of_reach",
  );
  expect(f.read()).toBeNull();
});

// Proves: an agent's open of a page a member opened first is the agent's
// demand. The page stays hosted once the member is removed and after the
// member's window ends.
it("keeps a page an agent opened after a member once the member is removed and the member's window ends", async () => {
  const f = await fixture();
  f.revoke();
  expect(
    f.storage.inviteWorkspaceMember({
      workspaceId: scope.workspaceId,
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
  expect(
    f.storage.setWorkspaceMemberLevel({
      workspaceId: scope.workspaceId,
      actorUserId: "owner-1",
      level: "edit",
      workspaceName: undefined,
      newShareId: () => "unused-share",
      nowMs: 6,
    }),
  ).toEqual({ ok: true });
  f.storage.ensureOwnedLiveDocument({
    intent: "member-open",
    userId: "member-1",
    workspaceId: scope.workspaceId,
    path: binding.currentPath,
    nowMs: 1_000,
    guard() {},
  });
  expect(f.read()).toMatchObject({ shareId: "members-share", demandAtMs: 1_000 });
  const held = f.agent("editor").open();
  await f.holding(1, 1);
  f.ready();
  f.route.evaluateWaiting();
  expect(await body(await held, 200)).toEqual(ready);
  expect(f.read()).toMatchObject({ shareId: null, ownerDemand: false, demandAtMs: 2_000 });
  expect(
    f.storage.removeWorkspaceMember({
      workspaceId: scope.workspaceId,
      actorUserId: "owner-1",
      memberId: "member-entry",
      nowMs: 3_000,
    }),
  ).toEqual({ ok: true });
  const late = 2_000 + MEMBER_OPEN_DEMAND_MS;
  expect(
    f.storage.releaseServiceHostEnrollment({
      workspaceId: scope.workspaceId,
      objectId: binding.objectId,
      nowMs: late,
    }),
  ).toBeNull();
  expect(f.storage.serviceHostEnrollmentCovered(f.read()!, late)).toBe(true);
  expect(
    f.storage.serviceActivationRetirement({
      workspaceId: scope.workspaceId,
      objectId: binding.objectId,
    }),
  ).toBeNull();
});

it("ends a held open when its owner signs the agent out, and answers one whose agent stays signed in", async () => {
  const f = await fixture(),
    leaving = f.agent("leaving"),
    staying = f.agent("staying");
  const left = leaving.open(),
    stays = staying.open();
  await f.holding(2, 1);
  expect(
    (
      await f.h(
        request("owner-1", `/sync/personal-agents/${leaving.agentId}/sign-out`, { method: "POST" }),
      )
    ).status,
  ).toBe(200);
  expect((await left).status).toBe(404);
  expect(f.route.held()).toEqual({ waiters: 1, documents: 1 });
  f.ready();
  f.route.evaluateWaiting();
  expect(await body(await stays, 200)).toEqual(ready);
  expect(f.route.held()).toEqual({ waiters: 0, documents: 0 });
});

it("ends a held open when its agent's reach drops to Comment or to View, and keeps one whose agent stays at Edit", async () => {
  const f = await fixture(),
    commenter = f.agent("to-comment"),
    viewer = f.agent("to-view"),
    editor = f.agent("stays-edit");
  const toComment = commenter.open(),
    toView = viewer.open(),
    stays = editor.open();
  await f.holding(3, 1);
  await f.reach(commenter.agentId, "comment");
  await expectCode(await toComment, 403, "personal_agent_edit_needed");
  await f.reach(viewer.agentId, "view");
  await expectCode(await toView, 403, "personal_agent_edit_needed");
  await f.reach(editor.agentId, "edit");
  expect(f.route.held()).toEqual({ waiters: 1, documents: 1 });
  f.ready();
  f.route.evaluateWaiting();
  expect(await body(await stays, 200)).toEqual(ready);
});
