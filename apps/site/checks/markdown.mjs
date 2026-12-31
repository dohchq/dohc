// node --test apps/site/checks/markdown.mjs (Node 24, no install or server)
import assert from "node:assert/strict";
import { test } from "node:test";
import { readChecklist, tasks, toggleTask } from "../src/canvas/checklist.ts";
import { home } from "../src/canvas/content.ts";
import { canvasMarkdown } from "../src/canvas/markdown.ts";
import { cellAt, lists, loadLists, sellPrint, undoSale } from "../src/canvas/store.ts";
import { shareOptions } from "../src/files.ts";
import { isHandheld } from "../src/handheld.ts";

const canvas = (id) => structuredClone(home.canvases.find((item) => item.id === id));
const list = (text) => canvasMarkdown(canvas("mine"), {}, () => text);

await test("a pasted list keeps duplicate lines, Unicode and ticks across a second export", () => {
  const expected = "- [x] 水 🌿\n- [ ] 水 🌿\n- [ ] Tea & milk\n";
  assert.equal(list("  * [X] 水 🌿\r\n\r\n• 水 🌿\nTea & milk"), expected);
  assert.equal(list("  \n"), "");
  const long = expected.repeat(2000);
  assert.equal(list(long), long);
  assert.equal(
    list("Pack\n  - charger\n  - [X] cable"),
    "- [ ] Pack\n  - [ ] charger\n  - [x] cable\n",
  );
});

await test("opening and ticking a Markdown copy keeps the surrounding page", async () => {
  const source = [
    "# Café 🌿",
    "",
    "- [X] Crème",
    "  * [ ] Crème  ",
    "  + [x] <img src=x>",
    "",
    "~~~md",
    "- [ ] example",
    "~~~",
    "Meet at −18°C.",
    "",
  ].join("\n");
  const file = new File(["\uFEFF" + source.replaceAll("\n", "\r\n")], "Café.md");
  const opened = await readChecklist(file);
  assert.deepEqual(opened, { name: "Café", text: source });
  const rows = tasks(opened.text, true);
  assert.deepEqual(
    rows.map(({ index, done, label }) => [index, done, label]),
    [
      [2, true, "Crème"],
      [3, false, "Crème"],
      [4, true, "<img src=x>"],
    ],
  );
  const lines = opened.text.split("\n");
  lines[3] = toggleTask(lines[3], true);
  const copy = canvas("mine");
  copy.widgets[0].checklist = "markdown";
  const saved = canvasMarkdown(copy, {}, () => lines.join("\n"));
  assert.equal(saved, source.replace("* [ ]", "* [x]"));
  assert.equal((await readChecklist(new File([saved], "Café.md"))).text, saved);
  const many = list("Clés\nClés\n🌿").repeat(2000);
  assert.equal((await readChecklist(new File([many], "My list.md"))).text, many);
});

await test("explains invalid files and refuses oversized files before reading", async () => {
  const error = async (file) => (await readChecklist(file)).error;
  assert.match(await error(new File(["- [x] Keys"], "keys.html")), /\.md/);
  assert.match(await error(new File(["# No tasks\n"], "Notes.md")), /- \[ \]/);
  assert.match(await error(new File(["- [ ] a\0b"], "Binary.md")), /UTF-8/);
  assert.match(await error(new File([new Uint8Array([255])], "Bad.md")), /UTF-8/);
  const large = { name: "Huge.md", size: 1234567, arrayBuffer: assert.fail };
  assert.match(await error(large), /1234567 bytes.*1048576 bytes/);
  const crowded = new File(["- [ ] x\n".repeat(10001)], "Crowded.md");
  assert.match(await error(crowded), /10001 tasks.*10000 tasks/);
});

await test("Print fair and Shop agree after a sale and cancellation, with separate notes", () => {
  loadLists(home.lists);
  sellPrint(0);
  sellPrint(1);
  undoSale();
  const fair = canvasMarkdown(canvas("fair"), lists, assert.fail);
  const shop = canvasMarkdown(canvas("shop"), lists, () => "Bring tape");
  assert.equal(fair.slice(fair.indexOf("## Stock")), shop.slice(shop.indexOf("## Stock")));
  assert.match(fair, /Last Ferry \| \$28 \| 0/);
  assert.match(fair, /Lemon Season \| \$24 \| Cancelled/);
  assert.match(fair, /Lemon Season \| \$24 \| 5/);
  assert.doesNotMatch(fair, /Bring tape/);
});

await test("trip includes one live table, posted messages and notes still on this canvas", () => {
  loadLists(home.lists);
  cellAt("Guests/1/3").set(true);
  const trip = canvas("trip");
  trip.room.push({ who: "You", text: "Meet at four" });
  const text = canvasMarkdown(trip, lists, () => "Keys\nDoor 8");
  assert.equal(text.match(/Leo \| Going \| 2027-05-07 \| Yes/g)?.length, 1);
  assert.ok(text.includes("Keys\nDoor 8") && text.includes("Meet at four"));
  trip.widgets = trip.widgets.filter(({ kind }) => kind !== "note" && kind !== "room");
  assert.doesNotMatch(canvasMarkdown(trip, lists, assert.fail), /Meet at four|Keys/);
});

await test("garden captures the visitor’s choice even while its scripted answer is pending", () => {
  const garden = canvas("garden");
  garden.threads.reminders.answer = "6 pm";
  garden.watered = [0];
  const text = canvasMarkdown(garden, home.lists, assert.fail);
  assert.match(text, /- \[x\] Basil — Watered today/);
  assert.match(text, /6 pm/);
});

await test("only offer a file to a compatible share sheet, with a text fallback", async (t) => {
  const text = list("Check 🌱");
  const device = { share: assert.fail, canShare: ({ files }) => files[0].name === "My list.md" };
  t.mock.getter(globalThis, "navigator", () => device);
  const options = () => shareOptions("My list.md", text);
  const [file] = options().files;
  assert.equal(file.type, "text/markdown");
  assert.equal(await file.text(), text);
  device.canShare = () => false;
  assert.deepEqual(options(), { text });
  device.canShare = () => {
    throw new Error("Blocked");
  };
  assert.deepEqual(options(), { text });
  delete device.share;
  assert.equal(options(), undefined);
});

await test("offer mobile and iPad visitors a checklist and keep desktop downloads", (t) => {
  const device = { platform: "MacIntel", maxTouchPoints: 5 };
  t.mock.getter(globalThis, "navigator", () => device);
  assert.ok(isHandheld());
  device.maxTouchPoints = 0;
  assert.equal(isHandheld(), false);
  device.platform = "Win32";
  device.maxTouchPoints = 10;
  assert.equal(isHandheld(), false);
  device.userAgentData = { mobile: true };
  assert.ok(isHandheld());
  device.userAgentData = { platform: "Android" };
  assert.ok(isHandheld());
});
