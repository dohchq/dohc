import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import { createShareChangeGate } from "./shareChangeGate";

const relay = "https://relay.test";
const post = (workspaceId?: string) => ({
  method: "POST",
  body: JSON.stringify(workspaceId ? { workspaceId } : {}),
});
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function gated(answer: (path: string) => Promise<Response> = async () => new Response()) {
  const sent: string[] = [];
  const gate = createShareChangeGate(async (input) => {
    const { pathname } = new URL(input as string);
    sent.push(pathname);
    return answer(pathname);
  });
  const fetch = (path: string, init?: RequestInit) => gate.fetch(relay + path, init);
  return { hold: gate.hold, fetch, sent };
}
const settled = () => vi.advanceTimersByTimeAsync(0);

it("waits for share changes already sent, and holds later ones until the work ends", async () => {
  const first = deferred<Response>();
  const gate = gated((path) =>
    path === "/sync/home/shares" ? first.promise : Promise.resolve(new Response()),
  );
  void gate.fetch("/sync/home/shares", post());
  const work = deferred<string>();
  const started = vi.fn(() => work.promise);
  const held = gate.hold("home", started);
  await settled();
  expect(started).not.toHaveBeenCalled();
  first.resolve(new Response());
  await settled();
  expect(started).toHaveBeenCalled();

  const later = gate.fetch("/sync/home/canvas-shares", post());
  await settled();
  expect(gate.sent).not.toContain("/sync/home/canvas-shares");
  work.resolve("done");
  expect(await held).toBe("done");
  await later;
  expect(gate.sent).toContain("/sync/home/canvas-shares");
});

it.each([
  ["/sync/home/shares"],
  ["/sync/home/shares/links"],
  ["/sync/home/shares/s1/links"],
  ["/sync/home/canvas-shares"],
  ["/sync/shares/s1/grants/g1/retune", "home"],
  ["/sync/shares/s1/grants/g1/promote", "home"],
  ["/sync/shares/s1/links/g1/rotate", "home"],
  // These name no home, so they wait for any.
  ["/sync/shares/s1/undo"],
  ["/sync/shares/s1/move-path"],
])("holds %s in its home", async (path, workspaceId?: string) => {
  const gate = gated();
  const work = deferred<void>();
  const held = gate.hold("home", () => work.promise);
  await settled();
  const request = gate.fetch(path, post(workspaceId));
  await settled();
  expect(gate.sent).toEqual([]);
  work.resolve();
  await Promise.all([held, request]);
  expect(gate.sent).toEqual([path]);
});

it.each([
  ["taking access away", "/sync/shares/s1/revoke", post()],
  ["ending one person's access", "/sync/shares/s1/grants/g1/revoke", post("home")],
  ["ending a link", "/sync/shares/s1/links/g1/revoke", post("home")],
  ["sending an invitation email again", "/sync/shares/s1/grants/g1/invitation-email", post("home")],
  ["another home's share", "/sync/other/shares", post()],
  ["another home's link", "/sync/shares/s1/links/g1/retune", post("other")],
  ["a listing", "/sync/home/shares/links", undefined],
  ["a discussion", "/sync/shares/s1/discussion", post("home")],
])("lets %s through at once", async (_what, path, init) => {
  const gate = gated();
  const work = deferred<void>();
  const held = gate.hold("home", () => work.promise);
  await settled();
  const request = gate.fetch(path, init);
  await settled();
  expect(gate.sent).toEqual([path]);
  work.resolve();
  await Promise.all([held, request]);
});

it("gives up when a share change already sent gets no answer, and holds nothing after", async () => {
  const gate = gated((path) =>
    path.endsWith("/links") ? new Promise(() => undefined) : Promise.resolve(new Response()),
  );
  void gate.fetch("/sync/home/shares/links", post());
  const started = vi.fn(async () => undefined);
  let failed: unknown;
  void gate.hold("home", started).catch((error: unknown) => (failed = error));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(failed).toBeInstanceOf(Error);
  expect(started).not.toHaveBeenCalled();
  await gate.fetch("/sync/home/shares", post());
  expect(gate.sent).toEqual(["/sync/home/shares/links", "/sync/home/shares"]);
});
