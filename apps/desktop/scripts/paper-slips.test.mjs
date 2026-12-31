// Run without a build or installs: node --test apps/desktop/scripts/paper-slips.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import "../src/renderer/editor/paper/marks.js";
import "../src/renderer/editor/paper/reader.js";
import { MAX_SLIPS, PAPER_FORMAT, readOrder } from "../src/renderer/editor/paper/order.ts";
import { orderText } from "../src/renderer/editor/paper/orderText.js";

const { makeDeck, markerSvg, readCodes, readPhoto } = globalThis.PaperCuts;
const id = "0123456789abcdef".repeat(2) + "." + "c".repeat(64);
const identity = async (salt) => salt + id.slice(32);
const words = readFileSync(new URL("../e2e/fixtures/at-six.md", import.meta.url), "utf8")
  .replaceAll("**", "")
  .trimEnd()
  .split(/\r?\n\r?\n/);
const deck = makeDeck(id, words);
const order = [4, 5, 6, 1, 2, 3];
const codes = order.map((n) => deck.slips[n - 1].code);
const file = (data) => new File([data], "Paper.order.txt");

// Draw what was actually sent to print, without asking the decoder for its bit grid.
function scan(labels, cell, columns = 1, offsets = []) {
  const width = columns * cell * 18 + Math.max(0, ...offsets);
  const height = Math.ceil(labels.length / columns) * cell * 17;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  labels.forEach((label, i) => {
    const svg = markerSvg(label);
    for (const [, x, y] of svg.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
      for (let row = 0; row < cell; row++) {
        const u = ((i % columns) * 18 + 2 + Number(x)) * cell + (offsets[i] ?? 0);
        const v = (Math.floor(i / columns) * 17 + 1 + Number(y)) * cell + row;
        for (let k = 0; k < cell; k++) {
          const offset = (v * width + u + k) * 4;
          data.fill(0, offset, offset + 3);
        }
      }
    }
  });
  return { width, height, data };
}

test("reopen, photograph or type two identical lines and read back the same order", async () => {
  const reopened = makeDeck(id, words);
  assert.notEqual(codes[0], codes[4]);
  const byHand = readCodes(reopened, codes.join("\n").toLowerCase());
  assert.deepEqual(byHand.order, order);
  const text = await orderText(PAPER_FORMAT, id, words, byHand.order);
  assert.deepEqual(await readOrder(file(text), words, identity), order);
  assert.ok(!text.includes(id));
  for (const word of words) assert.ok(!text.includes(word));
  let count = 0;
  for (const cell of [3, 5, 8, 11]) {
    for (let i = 0; i < codes.length; i++) {
      const rotated = codes.slice(i).concat(codes.slice(0, i));
      const photo = readPhoto(reopened, scan(rotated, cell));
      const copy = file(await orderText(PAPER_FORMAT, id, words, photo.order));
      const returned = await readOrder(copy, words, identity);
      assert.deepEqual(returned, order.slice(i).concat(order.slice(0, i)));
      count++;
    }
  }
  console.log(count, "SVG photo orders matched. Six-slip return file:", file(text).size, "bytes.");
});

test("refuse crops, sideways rows, extra, damaged, foreign and repeated slips", () => {
  const foreign = makeDeck("1" + id.slice(1), words).slips[0].code;
  for (const labels of [
    codes.slice(1),
    [...codes, codes[1]],
    [...codes, foreign],
    [foreign, ...codes.slice(1)],
    [codes[1], ...codes.slice(1)],
    [codes[0].slice(0, -2) + (codes[0].endsWith("00") ? "11" : "00"), ...codes.slice(1)],
  ]) {
    assert.equal(readCodes(deck, labels.join(" ")).ok, false);
    assert.equal(readPhoto(deck, scan(labels, 5)).ok, false);
  }
  assert.equal(readPhoto(deck, scan(codes, 5, 2)).reason, "ambiguous");
  // Staggered rows can still form two separate columns. The second example
  // has a gradual drift so each adjacent pair of marks overlaps horizontally.
  for (const offsets of [
    [0, 70, 0, 70, 0, 70],
    [0, 16, 32, 48, 64, 80],
  ]) {
    assert.equal(readPhoto(deck, scan(codes, 5, 1, offsets)).reason, "ambiguous");
  }
  assert.deepEqual(readPhoto(deck, scan(codes, 5, 1, [0, 11, 17, 8, 13, 3])).order, order);
  const image = scan(codes, 5);
  image.height -= 40;
  image.data = image.data.slice(0, image.width * image.height * 4);
  assert.equal(readPhoto(deck, image).ok, false);
});

test("the largest valid set fits, and Desktop independently rejects arbitrary return data", async () => {
  const all = Array.from({ length: MAX_SLIPS }, (_, i) => MAX_SLIPS - i);
  const same = all.map(() => "Same.");
  const full = makeDeck(id, same);
  const typed = readCodes(
    full,
    full.slips
      .map((s) => s.code)
      .reverse()
      .join(" "),
  );
  const largest = file(await orderText(PAPER_FORMAT, id, same, typed.order));
  assert.deepEqual(await readOrder(largest, same, identity), all);
  console.log(MAX_SLIPS, "identical lines returned in", largest.size, "bytes.");
  const valid = await orderText(PAPER_FORMAT, id, words, order);
  const header = valid.split("\n")[0];
  for (const data of [
    "hello",
    "<script>bad()</script>",
    new Uint8Array([255]),
    valid + "\nreplace",
    valid.replace(header, "other"),
    valid.replace("v2", "v1"),
    await orderText(PAPER_FORMAT, id, words.toReversed(), order),
    ...[
      "4 6 5 1 2 3",
      "1 2 3",
      "1 2 3 4 5 5",
      "0 1 2 3 4 5",
      "1 2 3 4 5 7",
      "1 2 3 4 5 6.0",
      "1 2 3 4 5 X",
    ].map((line) => header + "\n" + line),
  ]) {
    await assert.rejects(readOrder(file(data), words, identity));
  }
  await assert.rejects(readOrder({ size: 8193 }, words, identity), /8193 bytes.*8192 bytes/);
});
