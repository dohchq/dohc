// @vitest-environment jsdom
import { CURRENT_READING, markdownToYDoc, yDocToArtifactMarkdown } from "@dohc/ydoc-projection";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { previewUpdate } from "./rippleEdit";
import { prosePlaces } from "./rippleNotes";
import { changedWording, exactPlaces, singleEdit } from "./rippleWords";

it("uses literal words from the two saves, with the reader’s selection taking precedence", () => {
  expect(changedWording("Doors at 4 PM.", "Doors at 6 PM.")).toEqual({
    from: 9,
    before: "4 PM",
    after: "6 PM",
  });
  expect(changedWording("Meet North Pier", "Meet South Pier")).toEqual({
    from: 5,
    before: "North Pier",
    after: "South Pier",
  });
  expect(changedWording("Show on May 4, 2027.", "Show on May 14, 2027.")).toEqual({
    from: 8,
    before: "May 4, 2027",
    after: "May 14, 2027",
  });
  expect(changedWording("Meet at Gate 4", "Meet at Gate 7", { from: 5, to: 14 })).toEqual({
    from: 5,
    before: "at Gate 4",
    after: "at Gate 7",
  });
  expect(changedWording("4", "6")).toBeUndefined();
  expect(changedWording("Meet at 4", "Meet at 4 PM")).toBeUndefined();
  expect(changedWording("First\nSecond", "Next\nLast")).toBeUndefined();
  expect(changedWording("Doors at 4 PM.", "Doors at 6 PM.", { from: 0, to: 5 })).toBeUndefined();
});

it("keeps source offsets and rejects lookalikes, code, quotes, links and properties", () => {
  const text = [
    "---",
    "time: 4 PM",
    "---",
    "14 PM, 4 PMish, 4 pm and 4 PM-2",
    "",
    "> 4 PM",
    "",
    "[4 PM](schedule) and `4 PM`",
    "",
    "[[4 PM]]",
    "",
    "~~~",
    "4 PM",
    "~~~",
    "",
    "🎟 Doors at **4 PM**.",
  ].join("\r\n");
  expect(prosePlaces(text, "4 PM")).toEqual([text.lastIndexOf("4 PM")]);
  expect(prosePlaces("14:00, 4:00:30, 4:00pm", "4:00")).toEqual([]);
  expect(prosePlaces("May 14 / 1 May / tomorrow", "May 1")).toEqual([]);
});

it("finds prose on both sides of prices, links and math without editing their contents", () => {
  const text = [
    "🎟 Doors at 4 PM. Tickets $10, $12 after 4 PM.",
    "See [[4 PM|**4 PM**]] or https://show.test and www.show.test for 4 PM.",
    "~~4 PM~~ $4 PM$ {{atom:time 4 PM}} <a href='/'>4 PM</a> 4 PM.",
    "$$",
    "4 PM",
    "$$",
    "Crew at 4 PM.",
  ].join("\r\n");
  expect(prosePlaces(text, "4 PM")).toEqual(
    ["at 4 PM", "after 4 PM", "for 4 PM", "</a> 4 PM", "Crew at 4 PM"].map(
      (s) => text.indexOf(s) + s.indexOf("4 PM"),
    ),
  );
  const links = 'Pier "www.show.test?q=Pier" https://show.test/#Pier [[Pier]] Pier';
  expect(prosePlaces(links, "Pier")).toEqual([0, links.lastIndexOf("Pier")]);
  const price = "[[Flyer|Tickets $10]] 4 PM. https://show.test/$price";
  expect(prosePlaces(price, "4 PM")).toEqual([price.indexOf("4 PM")]);
  const escaped = "Doors at 4 PM. Tickets \\$10 &amp;[[4 PM]]. &#49;4 PM. ~~4 PM www.show.test~~";
  expect(prosePlaces(escaped, "4 PM")).toEqual([9]);
  const email = "Doors@4 PM. 4 PM at help+Pier@show.test, Pier.";
  expect(prosePlaces(email, "4 PM")).toEqual([6, email.lastIndexOf("4 PM")]);
  expect(prosePlaces(email, "Pier")).toEqual([email.lastIndexOf("Pier")]);
});

it("leaves international addresses and adjacent URL queries out of corrections", () => {
  for (const contact of [
    "Email Pier@café.test",
    ...Array.from("!#$%&'*+-/=?^_`{|}~.", (sign) => "Email Pier" + sign + "Co@café.test"),
    'Email "Pier Co"@café.test',
    'Email "Pier \\"Co\\""@café.test',
    "Email Pier@col·legi.cat",
    "Email Pier@ד״ר.test",
    "Email Pier@א׳.test",
    "Email Pier@͵α.test",
    "Email Pier\\_Co@café.test",
    "Email Pier+Main\\*Co@café.test",
    "Email Pier@例子。测试",
    "Email Pier@東京・店.例子",
    "Email Pier@cafe\u200dshop.test",
    "Email Pier@[127.0.0.1]",
    "Email Pier@[IPv6:2001:db8::1]",
    "Email Pier🛟@café.test",
    "2-slack://open?q=Pier",
    "Email Pier@cafe\u0301.test",
    "Email 港+Pier@例子.测试",
    "Email café+Pier@港.例子",
    "Email cafe\u0301+Pier@x.cafe\u0301",
    "[Map](https://a.test),slack://open?q=Pier",
    "[Map](https://a.test),https://b.test?q=Pier",
    "~~Old https://a.test~~,slack://open?q=Pier",
  ]) {
    const text = `${contact}. Meet at Pier. Doors@4 PM.\n`;
    expect.soft(prosePlaces(text, "Pier"), text).toEqual([text.lastIndexOf("Pier")]);
    expect(prosePlaces(text, "4 PM"), text).toEqual([text.indexOf("4 PM")]);
  }
  const adjacent = "[Map](https://a.test),Pier";
  expect(prosePlaces(adjacent, "Pier")).toEqual([adjacent.indexOf("Pier")]);
  for (const [text, phrase] of [
    ["Doors at 4 PM—help@show.test.", "4 PM"],
    ["Pier…help@show.test", "Pier"],
    ["Email help@show.test。Pier opens at noon.", "Pier"],
    ["Gate 4--https://show.test", "Gate 4"],
    ["Doors@4.30 PM", "4.30 PM"],
  ] as const)
    expect.soft(prosePlaces(text, phrase), text).toEqual([text.indexOf(phrase)]);

  const text = "Email Pier@café.test. Meet at Pier.\n";
  const doc = markdownToYDoc(text, CURRENT_READING);
  try {
    const wording = { before: "Pier", after: "Dock" };
    expect(() => previewUpdate(doc, text, text.indexOf("Pier"), wording)).toThrow();
    const plan = previewUpdate(doc, text, text.lastIndexOf("Pier"), wording);
    Y.applyUpdate(doc, plan.update);
    expect(yDocToArtifactMarkdown(doc)).toBe("Email Pier@café.test. Meet at Dock.\n");
  } finally {
    doc.destroy();
  }
});

it("keeps crossed-out exceptions separate from live text after a link", () => {
  const original = "~~Old https://show.test~~. Doors at 4 PM. ~~4 PM~~.";
  expect(prosePlaces(original, "4 PM")).toEqual([original.indexOf("4 PM")]);
  for (const end of [",", "?!", "…).", "”", "。", "—", ""]) {
    for (const link of ["https://show.test", "www.show.test", "box@show.test", "[old](show)"]) {
      const lead = `🎟 ~~4 PM at ${link}~~${end} Doors@`;
      const text = lead + "4 PM. ~~4 PM~~.\r\n";
      expect(prosePlaces(text, "4 PM"), text).toEqual([lead.length]);
    }
  }
  const path = "https://show.test/a~~b Doors at 4 PM. ~~4 PM~~.";
  expect(prosePlaces(path, "4 PM")).toEqual([path.indexOf("4 PM")]);
  const nested = "**~~4 PM at www.show.test~~**. Doors at 4 PM. ~~4 PM~~.";
  expect(prosePlaces(nested, "4 PM")).toEqual([nested.indexOf("4 PM.")]);
  const line = "~~Doors at 4 PM~~ now 4 PM, see www.x.test\n";
  const live = line.lastIndexOf("4 PM");
  expect(prosePlaces(line.repeat(1_000), "4 PM")).toEqual(
    Array.from({ length: 1_000 }, (_, i) => i * line.length + live),
  );

  // The editor can spell a struck bare link as a Markdown link. Check
  // both the original file above and the spelling a save produces.
  const doc = markdownToYDoc(original + "\n", CURRENT_READING);
  try {
    const saved = yDocToArtifactMarkdown(doc);
    expect(prosePlaces(saved, "4 PM")).toEqual([saved.indexOf("4 PM")]);
    const wording = { before: "4 PM", after: "11 AM" };
    expect(() => previewUpdate(doc, saved, saved.lastIndexOf("4 PM"), wording)).toThrow();
    expect(yDocToArtifactMarkdown(doc)).toBe(saved);
  } finally {
    doc.destroy();
  }
});

it("isolates the last of thousands of identical lines without drifting into the first", () => {
  const text = "4 PM\n".repeat(10_000);
  const places = exactPlaces(text, "4 PM", [{ from: 0, to: text.length }]);
  expect(places).toHaveLength(10_000);
  const edit = singleEdit(text, places.at(-1)!, { before: "4 PM", after: "11 AM" }, 0)!;
  expect(text.replace(edit.find, edit.replacement)).toBe("4 PM\n".repeat(9_999) + "11 AM\n");
  expect(singleEdit(text, 1, { before: "4 PM", after: "11 AM" }, 0)).toBeUndefined();
});

it("dry-runs the exact Y.Doc delta, isolates the second occurrence and refuses a stale undo", () => {
  const text = "Crew arrives at 4 PM. Doors open at 4 PM.\n";
  const at = text.lastIndexOf("4 PM");
  const doc = markdownToYDoc(text, CURRENT_READING);
  try {
    const wording = { before: "4 PM", after: "11 AM" };
    const plan = previewUpdate(doc, text, at, wording);
    expect(yDocToArtifactMarkdown(doc)).toBe(text);
    Y.applyUpdate(doc, plan.update);
    expect(yDocToArtifactMarkdown(doc)).toBe("Crew arrives at 4 PM. Doors open at 11 AM.\n");
    const undo = { before: "11 AM", after: "4 PM" };
    expect(() => previewUpdate(doc, plan.expected.replace("Crew", "Band"), at, undo)).toThrow();
    expect(yDocToArtifactMarkdown(doc)).toBe(plan.expected);
    Y.applyUpdate(doc, previewUpdate(doc, plan.expected, at, undo).update);
    expect(yDocToArtifactMarkdown(doc)).toBe(text);
  } finally {
    doc.destroy();
  }
});

it("distinguishes repeated times without splitting a Windows line ending on edit or Undo", () => {
  // The first eight characters of context after the time end with a lone CR.
  const text = "🎟 Show\r\n\r\nDoors at 4 PM today.\r\n\r\nCrew at 4 PM today.\r\n";
  const at = text.lastIndexOf("4 PM");
  const doc = markdownToYDoc(text, CURRENT_READING);
  try {
    const plan = previewUpdate(doc, text, at, { before: "4 PM", after: "11 AM" });
    Y.applyUpdate(doc, plan.update);
    expect(yDocToArtifactMarkdown(doc)).toBe(text.slice(0, at) + "11 AM today.\r\n");
    const undo = previewUpdate(doc, plan.expected, at, { before: "11 AM", after: "4 PM" });
    Y.applyUpdate(doc, undo.update);
    expect(yDocToArtifactMarkdown(doc)).toBe(text);
  } finally {
    doc.destroy();
  }
});

it("refuses a change past the review limit before submitting the update", () => {
  const text = "🎟".repeat(24_996) + " 4 PM.\n";
  expect(text).toHaveLength(49_999);
  const doc = markdownToYDoc(text, CURRENT_READING);
  try {
    const at = text.indexOf("4 PM");
    expect(() => previewUpdate(doc, text, at, { before: "4 PM", after: "4:30PM" })).toThrow(
      /50\D?001 UTF-16 units.*50\D?000/,
    );
    expect(yDocToArtifactMarkdown(doc)).toBe(text);
  } finally {
    doc.destroy();
  }
});
