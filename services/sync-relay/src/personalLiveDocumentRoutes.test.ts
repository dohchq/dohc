import { afterEach, expect, it, vi } from "vitest";
import { binding } from "./liveTickets.test-helper";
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
