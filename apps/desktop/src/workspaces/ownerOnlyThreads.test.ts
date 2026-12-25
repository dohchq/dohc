import { expect, it, vi } from "vitest";
import { ownerOnlyThreadsReader } from "./ownerOnlyThreads";

it("asks the server once which threads on a file only its owner reads", async () => {
  const ask = vi.fn(async () => ({ ok: true, threadIds: ["a", "b"] }));
  expect([...(await ownerOnlyThreadsReader(ask)("home 1", "file 1"))]).toEqual(["a", "b"]);
  expect(ask.mock.calls).toEqual([["home 1", "/sync/home%201/owner-only-threads?objectId=file+1"]]);
});

it("knows none when the server isn't asked, can't be reached, or answers something else", async () => {
  for (const ask of [
    async () => null,
    async () => {
      throw new Error("offline");
    },
    // An older server.
    async () => ({ ok: false, error: "not found" }),
    async () => ({ ok: true, threadIds: "a" }),
  ])
    expect((await ownerOnlyThreadsReader(ask)("home", "file")).size).toBe(0);
});
