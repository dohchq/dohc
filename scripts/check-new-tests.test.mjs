import assert from "node:assert/strict";
import test from "node:test";
import { explainsNewTests, newTests } from "./check-new-tests.mjs";

const change = (path, lines, { from = path, to = path } = {}) =>
  [`diff --git a/${path} b/${path}`, `--- a/${from}`, `+++ b/${to}`, "@@ -1 +1 @@", ...lines].join(
    "\n",
  );
const total = (diff) => [...newTests(diff).values()].reduce((sum, count) => sum + count, 0);

test("only new test declarations count, and a moved test counts as nothing", () => {
  const added = [
    '+  it("a", () => {',
    "+  it.each([",
    "+test.skipIf(windows)('b', () => {",
    '+  describe("group", () => {',
    "+  test.beforeEach(() => {",
    '+  test.skip(!engine, "needs the engine");',
    '+  await waitFor(() => expect(it("x")).toBe(1));',
  ];
  assert.equal(total(change("a/x.test.ts", added)), 3);
  assert.equal(total(change("a/helper.ts", added)), 0, "a file that holds no tests");
  assert.equal(total(change("a/lib.rs", ["+    #[test]", '+    #[tokio::test(flavor = "x")]'])), 2);
  const moved = [change("a.test.ts", ['-it("a", f);']), change("b.test.ts", ['+it("a", f);'])];
  assert.equal(total(moved.join("\n")), 0);
});

test("the untouched template and an empty section explain nothing", () => {
  const section = (text) =>
    `## Change\r\n\r\nWords.\r\n\r\n## New tests\r\n${text}\r\n## Verification\r\nRan.`;
  assert.equal(explainsNewTests(null), false);
  assert.equal(explainsNewTests("## Verification\nNew tests pass."), false);
  assert.equal(explainsNewTests(section("\r\n<!-- For each group\r\nof tests -->\r\n")), false);
  assert.equal(explainsNewTests(section("None.")), false);
  assert.equal(
    explainsNewTests(section("- `x.test.ts`: a lost answer moves the widget twice.")),
    true,
  );
});
