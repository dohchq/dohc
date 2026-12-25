import { describe, expect, it } from "vitest";
import { clipLine, compareTexts, groupChanges, readFileChanges } from "./fileChanges";
import { signedIn } from "./testApps";
import { testServer } from "./testServer";

const path = "/sync/ws-1/ops/fileChanges";
const found = {
  ok: true,
  path: "a.md",
  since: { atMs: 1 },
  changes: [{ id: "2", atMs: 2, by: [{ kind: "you" }] }],
  more: false,
  clashed: false,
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

describe("the comparison", () => {
  const shown = (before: string, after: string) => {
    const result = compareTexts(before, after);
    return "lines" in result
      ? result.lines.filter(({ kind }) => kind !== "context").map((l) => `${l.kind} ${l.text}`)
      : result;
  };
  const body = (count: number, edits: Record<number, string> = {}) =>
    Array.from({ length: count }, (_, i) => `${edits[i] ?? `Line ${i}`}\n`).join("");

  it("shows one edit in a long file as that edit", () => {
    expect(shown(body(5000), body(5000, { 4000: "Edited" }))).toEqual([
      "removed Line 4000",
      "added Edited",
    ]);
    expect(shown(body(5000), body(5001))).toEqual(["added Line 5000"]);
    // One long insertion is exact too, cut to what's drawn.
    const lines = body(10).split("\n");
    const middle = Array.from({ length: 40_000 }, (_, i) => `New ${i}`);
    const longer = [...lines.slice(0, 5), ...middle, ...lines.slice(5)];
    const inserted = shown(lines.join("\n"), longer.join("\n"));
    expect(inserted).toContain("added New 0");
  });

  it("never calls the lines between two distant edits removed", () => {
    const edits = { 6: "First", 596: "Last" };
    expect(shown(body(600), body(600, edits))).toEqual({ tooLong: 591 });
    expect(shown(body(300), body(300, { 6: "First", 290: "Last" }))).toEqual([
      "removed Line 6",
      "added First",
      expect.stringMatching(/^note \d+ unchanged lines hidden$/u),
      "removed Line 290",
      "added Last",
    ]);
  });

  it("says when only the ending differs, or nothing does", () => {
    expect(shown("a\n", "a")).toEqual(["note Only line endings or the final newline changed"]);
    expect(shown("a\n", "a\n")).toEqual(["note No text changes"]);
  });

  it("shows where two very long lines part", () => {
    const long = "x".repeat(120_000);
    const result = compareTexts(`${long}old\n`, `${long}new\n`);
    const drawn = "lines" in result ? result.lines.map((l) => clipLine(l.text, l.words).text) : [];
    expect(drawn.map((text) => text.slice(-3))).toEqual(["old", "new"]);
    // One word longer than what's drawn, with more after it.
    const word = "x".repeat(3000);
    const rest = ` ${"y".repeat(5000)}`;
    const parted = compareTexts(`${word}old${rest}\n`, `${word}new${rest}\n`);
    const cut = "lines" in parted ? parted.lines.map((l) => clipLine(l.text, l.words)) : [];
    expect(cut.map(({ text, words }) => words.map(([a, b]) => text.slice(a, b)))).toEqual([
      ["old"],
      ["new"],
    ]);
  });
});
