import assert from "node:assert/strict";
import test from "node:test";
import {
  archive,
  chars,
  find,
  firstEdition,
  leaf,
  limits,
  markdown,
  reopen,
  select,
} from "./app/notes.js";

test("dates come from the note, never the clock or an impossible day", () => {
  const { passages } = archive([
    {
      name: "2025-04-01.md",
      text: [
        "---",
        "date: 2025-01-15",
        "private: a frontmatter field",
        "---",
        "First.",
        "## 2024-02-29",
        "#### Morning",
        "- [x] Reach the [summit](map.png).",
        "<!--",
        "An aside.",
        "-->",
        "~~~md",
        "## 2021-01-01",
        "A code example.",
        "~~~",
        "Still here.",
        "## Next",
        "Go home.",
        "2024-04-05: Return.",
      ].join("\r\n"),
    },
    { name: "2025-02-29.md", text: "Unknown." },
    { name: "journal-2022-07-30.md", text: "Started here." },
  ]);
  assert.deepEqual(
    passages.map((p) => [p.date, p.line, p.text]),
    [
      ["2022-07-30", 1, "Started here."],
      ["2024-02-29", 8, "Reach the summit."],
      ["2024-02-29", 16, "Still here."],
      ["2024-04-05", 19, "Return."],
      ["2025-01-15", 5, "First."],
      ["2025-01-15", 18, "Go home."],
      ["", 1, "Unknown."],
    ],
  );
});

test("a refrain across files outranks repetition in one entry and the cut spans the archive", () => {
  const notes = Array.from({ length: 8 }, (_, i) => ({
    name: `2020-01-0${i + 1}.md`,
    text: `Ferry #${i + 1}.`,
  }));
  notes[0].text += "\nAcross town.\n".repeat(30);
  notes[7].text += "\nFerry #1.";
  const data = archive(notes.reverse());
  assert.equal(data.topics[0].term, "ferry");
  const book = firstEdition(data);
  assert.deepEqual(
    book.pages.map((p) => p.text),
    ["Ferry #1.", "Ferry #2.", "Ferry #4.", "Ferry #5.", "Ferry #7.", "Ferry #8."],
  );
  assert.equal(find(data.passages, " FERRY #6 ")[0].file, "2020-01-06.md");
  assert.equal(select(find(data.passages, "town")).filter((p) => p.text).length, 1);
});

test("long unspaced lines retain whole graphemes and the final passage", () => {
  const text = "🌿".repeat(limits.text - 1) + "👩🏽‍🌾" + "芽が出た。";
  const { passages } = archive([{ name: "園.txt", text }]);
  assert.equal(chars(passages[0].text).length, limits.text);
  assert.equal(passages[1].text, "芽が出た。");
  assert.equal(passages.map((p) => p.text).join(""), text);
});

test("the recipient gets editable pages without source names, hidden dates or discarded prose", () => {
  const data = archive([
    { name: "private-2025-06-10.md", text: "Original sentence.\nLeave this out." },
    { name: "diary-2025-09-01.txt", text: "A second source." },
  ]);
  const book = firstEdition(data);
  book.title = "Wind & rain";
  book.ink = "Lagoon";
  book.dedication = "For *you*.";
  book.pages[0].text = "![photo](secret.jpg) <img> [link] \\ * #";
  book.pages[1] = leaf();
  const dated = markdown(book);
  assert.doesNotMatch(dated, /private|diary|Original|Leave this|<img>|!\[photo\]/);
  const restored = reopen(dated.replaceAll("\n", "\r\n"));
  assert.equal(restored.pages[0].date, "2025-06-10");
  assert.equal(restored.pages[0].text, book.pages[0].text);
  assert.equal(restored.pages[1].text, "");
  assert.equal(restored.pages[2].text, "A second source.");
  assert.equal(restored.pages[2].source, undefined);
  assert.equal(markdown(restored), dated);
  book.dates = false;
  const undated = markdown(book);
  assert.doesNotMatch(undated, /2025/);
  assert.equal(markdown(reopen(undated)), undated);
  assert.equal(reopen(undated + "\nMore notes after the book."), null);

  // A multi-paragraph copy from a dohc page after pasting an edition as plain text.
  const page = String.raw`\# Wind \\&amp; rain

&#42;Second Look · Lagoon&#42;

\## 01 · 2025-06-10

&gt; Write to \\&lt;bo&#64;example&#46;com&#92;&gt;. Keep \\&amp;\\#64; as it is.

\## Back cover

&gt; For \\&#42;you\\&#42;.`;
  const fromPage = reopen(page);
  assert.equal(fromPage.title, book.title);
  assert.equal(fromPage.ink, book.ink);
  assert.equal(fromPage.pages[0].text, "Write to <bo@example.com>. Keep &#64; as it is.");
  assert.equal(fromPage.pages[0].date, "2025-06-10");
  assert.equal(fromPage.dedication, book.dedication);
  assert.equal(reopen(page + "\nMore notes after the book."), null);
});
