import { expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import { createShareChangeGate } from "./shareChangeGate";

const relay = "https://relay.test";
const post = { method: "POST" };

it("waits for share changes already sent, and holds later ones until the work ends", async () => {
  const first = deferred<Response>();
  const sent = vi.fn((_input: unknown) => first.promise);
  const gate = createShareChangeGate(sent as unknown as typeof fetch);
  void gate.fetch(`${relay}/sync/home/shares`, post);
  const work = deferred<string>();
  const started = vi.fn(() => work.promise);
  const held = gate.hold(started);
  await Promise.resolve();
  expect(started).not.toHaveBeenCalled();
  first.resolve(new Response());
  await vi.waitFor(() => expect(started).toHaveBeenCalled());

  const later = gate.fetch(`${relay}/sync/home/canvas-shares`, post);
  // The listing the work asks for, and everything that shares nothing, goes at once.
  await gate.fetch(`${relay}/sync/shares?workspaceId=home`);
  await gate.fetch(`${relay}/sync/home/shares/links`);
  await gate.fetch(`${relay}/sync/shares/s1/discussion`, post);
  expect(sent).toHaveBeenCalledTimes(4);
  work.resolve("done");
  expect(await held).toBe("done");
  await later;
  expect(sent).toHaveBeenCalledTimes(5);
});

it.each([
  "/sync/home/shares",
  "/sync/home/shares/links",
  "/sync/home/shares/s1/links",
  "/sync/home/canvas-shares",
  "/sync/shares/s1/grants/g1/retune",
  "/sync/shares/s1/grants/g1/promote",
  "/sync/shares/s1/links/g1/rotate",
  "/sync/shares/s1/undo",
  "/sync/shares/s1/move-path",
  "/sync/shares/s1/revoke",
])("holds %s", async (path) => {
  const sent = vi.fn(async (_input: unknown) => new Response());
  const gate = createShareChangeGate(sent as unknown as typeof fetch);
  const work = deferred<void>();
  const held = gate.hold(() => work.promise);
  const request = gate.fetch(new URL(path, relay), post);
  await Promise.resolve();
  expect(sent).not.toHaveBeenCalled();
  work.resolve();
  await Promise.all([held, request]);
  expect(sent).toHaveBeenCalledOnce();
});
