import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerClient } from "../server/client";
import { createWorkLinks, FOUND_MS, GATHER_MS, UNAVAILABLE_MS } from "./workLinkAnswers";

const ref = (index: number) => `${index}`.padStart(43, "r");
const plan = { kind: "file", path: "docs/plan.md" } as const;

/** A server that answers each read as `answer` says, and keeps the references each read asked for. */
function server(answer: (references: readonly string[]) => Record<string, unknown> | Error) {
  const reads: string[][] = [];
  const client = {
    send: async (
      _method: string,
      _path: string,
      read: (body: unknown) => unknown,
      body: { references: string[] },
    ) => {
      reads.push(body.references);
      const found = answer(body.references);
      if (found instanceof Error) throw found;
      return read({ ok: true, result: { ok: true, references: found } });
    },
  } as unknown as ServerClient;
  return { client, reads };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("a conversation's work links", () => {
  it("ask together in one read, at most a batch at a time, and name where each opens", async () => {
    const { client, reads } = server((asked) =>
      Object.fromEntries(asked.map((each) => [each, each === ref(0) ? plan : null])),
    );
    const changed = vi.fn();
    const links = createWorkLinks(client, "ws-a", () => true, changed);
    for (let index = 0; index < 70; index++) links.need(ref(index));
    links.need(ref(0));
    expect(links.answer(ref(0))).toBeUndefined();
    await vi.advanceTimersByTimeAsync(GATHER_MS * 2);
    expect(reads.map((each) => each.length)).toEqual([64, 6]);
    expect(links.answer(ref(0))).toEqual(plan);
    expect(links.answer(ref(1))).toBeNull();
    expect(changed).toHaveBeenCalled();
  });

  it("read a failed read as unavailable, and ask again once that answer is old", async () => {
    let fail = true;
    const { client, reads } = server(() => (fail ? new Error("offline") : { [ref(0)]: plan }));
    const links = createWorkLinks(
      client,
      "ws-a",
      () => true,
      () => {},
    );
    links.need(ref(0));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(links.answer(ref(0))).toBeNull();
    fail = false;
    links.need(ref(0));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(UNAVAILABLE_MS);
    links.need(ref(0));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(links.answer(ref(0))).toEqual(plan);
    links.need(ref(0));
    await vi.advanceTimersByTimeAsync(FOUND_MS - UNAVAILABLE_MS);
    expect(reads).toHaveLength(2);
  });

  it("drop answers on their way once closed or signed out", async () => {
    const { client } = server(() => ({ [ref(0)]: plan }));
    let current = true;
    const signedOut = createWorkLinks(
      client,
      "ws-a",
      () => current,
      () => {},
    );
    signedOut.need(ref(0));
    current = false;
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(signedOut.answer(ref(0))).toBeUndefined();

    const closed = createWorkLinks(
      client,
      "ws-a",
      () => true,
      () => {},
    );
    closed.need(ref(0));
    closed.close();
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(closed.answer(ref(0))).toBeUndefined();
  });
});
