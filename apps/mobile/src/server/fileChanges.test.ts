import { describe, expect, it } from "vitest";
import { clipLine, groupChanges, readFileChanges } from "./fileChanges";
import { signedIn } from "./testApps";
import { testServer } from "./testServer";

const path = "/sync/ws-1/ops/fileChanges";
const found = {
  ok: true,
  since: { atMs: 1 },
  changes: [{ id: "2", atMs: 2, by: [{ kind: "you" }] }],
  more: false,
  comparison: { kind: "text", before: "a", after: "b" },
};

describe("what changed in a file, from the server", () => {
  const read = (body: unknown, status = 200) => {
    const server = testServer();
    server.on("POST", path, { status, body });
    return readFileChanges(signedIn(server, () => true).client, "ws-1", "o", "1");
  };

  it("tells a missing file from a server that doesn't know the question", async () => {
    expect(await read({ ok: true, result: found })).toEqual({ status: "found", answer: found });
    expect(await read({ ok: true, result: { ok: false, refusal: "missing" } })).toEqual({
      status: "missing",
    });
    expect(await read({ ok: false, code: "not_found" }, 404)).toEqual({ status: "unsupported" });
    await expect(read({ ok: false }, 503)).rejects.toMatchObject({ problem: "server-busy" });
    await expect(read({ ok: true, result: { ok: true } })).rejects.toMatchObject({
      problem: "invalid",
    });
  });

  it("reads an author or a comparison a newer server adds as one it can't show", async () => {
    const newer = {
      ...found,
      changes: [{ id: "2", atMs: 2, by: [{ kind: "you" }, { kind: "planet" }] }],
      comparison: { kind: "hologram" },
    };
    expect(await read({ ok: true, result: newer })).toMatchObject({
      answer: { changes: [{ by: [{ kind: "you" }, null] }], comparison: { kind: "unsupported" } },
    });
  });
});

it("puts changes in a row by the same people on one line", () => {
  const you = [{ kind: "you" as const }];
  const agent = [{ kind: "agent" as const, name: "Nova" }];
  const list = [you, agent, agent, agent, you, []].map((by, i) => ({
    id: `${i}`,
    atMs: 10 - i,
    by,
  }));
  expect(groupChanges(list)).toEqual([
    { by: you, count: 1, firstMs: 10, lastMs: 10 },
    { by: agent, count: 3, firstMs: 7, lastMs: 9 },
    { by: you, count: 1, firstMs: 6, lastMs: 6 },
    { by: [], count: 1, firstMs: 5, lastMs: 5 },
  ]);
});

it("cuts a very long line around its first changed word, and keeps the marks on their words", () => {
  expect(clipLine("short", [[0, 5]])).toEqual({ text: "short", words: [[0, 5]] });
  const long = `${"a".repeat(5000)}NEW${"b".repeat(5000)}`;
  const { text, words } = clipLine(long, [[5000, 5003]]);
  expect(text.length).toBeLessThan(2100);
  expect(text.startsWith("…") && text.endsWith("…")).toBe(true);
  expect(words.map(([start, end]) => text.slice(start, end))).toEqual(["NEW"]);
  expect(clipLine(long).text.startsWith("aaa")).toBe(true);
});
