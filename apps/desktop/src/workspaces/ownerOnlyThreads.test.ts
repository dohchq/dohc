import { expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import { ownerOnlyThreadsReader } from "./ownerOnlyThreads";

it("asks the server once which threads on a file only its owner reads", async () => {
  const ask = vi.fn(async () => ({ ok: true, threadIds: ["a", "b"] }));
  expect(await ownerOnlyThreadsReader(ask)("home 1", "file 1")).toEqual(new Set(["a", "b"]));
  expect(ask.mock.calls).toEqual([["home 1", "/sync/home%201/owner-only-threads?objectId=file+1"]]);
});

it("doesn't know when the server isn't asked, can't be reached, or answers something else", async () => {
  for (const ask of [
    async () => null,
    async () => {
      throw new Error("offline");
    },
    // An older server.
    async () => ({ ok: false, error: "not found" }),
    async () => ({ ok: true, threadIds: "a" }),
  ])
    expect(await ownerOnlyThreadsReader(ask)("home", "file")).toBeNull();
});

it("asks about a file once at a time, and answers whoever asked meanwhile with a later question", async () => {
  const answers = [deferred<unknown>(), deferred<unknown>()];
  let asked = 0;
  const ask = vi.fn((_workspaceId: string, path: string) =>
    path.endsWith("=other") ? Promise.resolve({ threadIds: [] }) : answers[asked++]!.promise,
  );
  const read = ownerOnlyThreadsReader(ask);
  const first = read("home", "file");
  const later = [read("home", "file"), read("home", "file"), read("home", "file")];
  expect(await read("home", "other")).toEqual(new Set());
  expect(asked).toBe(1);
  answers[0]!.resolve({ threadIds: ["before"] });
  expect(await first).toEqual(new Set(["before"]));
  answers[1]!.resolve({ threadIds: ["after"] });
  for (const each of later) expect(await each).toEqual(new Set(["after"]));
  expect(asked).toBe(2);
});
