import { describe, expect, it } from "vitest";
import type { ClearRequest, FieldChange } from "../../modules/chat-composer";
import { clearedBy, EMPTY_DRAFT, fieldChanged, type Draft } from "./conversationWrites";
import {
  acceptsReport,
  activeMention,
  latestSnapshot,
  mentionCompletion,
  mentionMatches,
  NO_REPLACING,
  phoneMentions,
  replacementAnswered,
  replaceRequest,
  snapshotOf,
  type FieldSnapshot,
  type Replacing,
} from "./mentionDraft";

/** A report from the native field, with the caret at the text's end unless `fields` say more. */
const report = (
  text: string,
  revision: number,
  sequence: number,
  fields: Partial<FieldChange> = {},
): FieldChange => ({
  text,
  revision,
  sequence,
  selectionStart: text.length,
  selectionEnd: text.length,
  cleared: 0,
  refused: 0,
  ...fields,
});

const snap = (text: string, fields: Partial<FieldChange> = {}): FieldSnapshot =>
  latestSnapshot(null, report(text, 4, 9, fields));

describe("the field's latest report", () => {
  it("drops a report older than, or as old as, the one it has", () => {
    const current = latestSnapshot(null, report("Hello", 5, 7));
    expect(latestSnapshot(current, report("Hell", 4, 6))).toBe(current);
    expect(latestSnapshot(current, report("Other", 5, 7))).toBe(current);
  });
});

describe("a report that comes late", () => {
  /** What the composer holds once it has taken `changes` in order, as its field handler takes them. */
  function take(changes: readonly FieldChange[], request: ClearRequest, start: Replacing) {
    let accepted = 0;
    let field: FieldSnapshot | null = null;
    let draft: Draft = EMPTY_DRAFT;
    let replacing = start;
    let refused = 0;
    const texts: string[] = [];
    let clears = 0;
    for (const change of changes) {
      if (change.replaced !== undefined) replacing = replacementAnswered(replacing, change);
      if (!acceptsReport(accepted, change)) continue;
      accepted = change.sequence;
      field = snapshotOf(change);
      if (change.refused !== 0) refused = change.refused;
      draft = fieldChanged(draft, change, request, null);
      texts.push(change.text);
      if (clearedBy(change, request)) clears += 1;
    }
    return { accepted, field, draft, replacing, refused, texts, clears };
  }

  it("changes nothing when sequence 10 comes after 11, even a clear already answered", () => {
    const request = { revision: 4, token: 1 };
    const cleared = report("", 5, 10, { cleared: 1 });
    const typed = report("AB", 6, 11, { selectionStart: 1, selectionEnd: 1 });
    const taken = take(
      [cleared, typed, report("A", 5, 10, { refused: 2 }), cleared],
      request,
      NO_REPLACING,
    );
    expect(taken.accepted).toBe(11);
    expect(taken.field).toEqual(snapshotOf(typed));
    expect(taken.draft).toMatchObject({ text: "AB", textRevision: 6 });
    expect(taken.texts).toEqual(["", "AB"]);
    expect(taken.refused).toBe(0);
    expect(taken.clears).toBe(1);
  });
});

describe("a replacement request", () => {
  it("counts UTF-16 code units, and refuses a range or caret inside a surrogate pair", () => {
    // "😀" is two UTF-16 code units, so the query after it starts at 3.
    const text = "😀 @sa";
    expect(
      replaceRequest(snap(text), { start: 3, end: 6, replacement: "@sam ", caret: 8 }, 1),
    ).toMatchObject({
      expected: "@sa",
    });
    expect(replaceRequest(snap(text), { start: 1, end: 6, replacement: "x", caret: 2 }, 1)).toBe(
      "surrogate",
    );
    const after = snap("@sa😀", { selectionStart: 4, selectionEnd: 4 });
    expect(replaceRequest(after, { start: 0, end: 4, replacement: "@", caret: 1 }, 1)).toBe(
      "surrogate",
    );
    expect(replaceRequest(snap(text), { start: 3, end: 6, replacement: "🙂", caret: 4 }, 1)).toBe(
      "surrogate",
    );
  });
});

describe("the @name menu", () => {
  const people = phoneMentions([
    { kind: "person", handle: "maya", label: "Maya" },
    { kind: "person", handle: "mark", label: "Mark Chen" },
    { kind: "agent", handle: "nova", label: "Nova", computers: ["Ice's Mac"] },
    { kind: "personalAgent", handle: "claude", label: "Claude" },
  ]);
  const handles = (text: string, fields: Partial<FieldChange> = {}) => {
    const active = activeMention(snap(text, fields));
    return active && mentionMatches(active, people).map((candidate) => candidate.handle);
  };

  it("offers the matches for an @ at the start and mid-sentence, best first", () => {
    expect(handles("Can @may")).toEqual(["maya"]);
    // Equal matches go agents first, then by name.
    expect(handles("@ma")).toEqual(["mark", "maya"]);
    expect(handles("Can @ma")).toEqual(["mark", "maya"]);
    expect(handles("Can @")).toEqual(["claude", "nova", "mark", "maya"]);
    expect(handles("Can @zz")).toEqual([]);
    expect(handles("email@ma")).toBeNull();
    expect(handles("Can @maya ")).toBeNull();
  });

  it("offers nothing for an @ in inline code or a code fence", () => {
    expect(handles("Run `x @ma` now", { selectionStart: 10, selectionEnd: 10 })).toBeNull();
    expect(handles("```\nping @ma")).toBeNull();
    expect(handles("```\ncode\n```\nping @ma")).toEqual(["mark", "maya"]);
  });

  it("lists both candidates of a colliding handle, and either writes the same text", () => {
    const twins = phoneMentions([
      { kind: "person", handle: "sam", label: "Sam" },
      { kind: "agent", handle: "sam", label: "Sam", computers: ["Studio"] },
    ]);
    const snapshot = snap("hi @sa");
    const active = activeMention(snapshot);
    if (!active) throw new Error("no menu");
    const [first, second] = mentionMatches(active, twins);
    expect(first && second && first.id !== second.id).toBe(true);
    if (!first || !second) return;
    expect(mentionCompletion(snapshot, active, first)).toEqual(
      mentionCompletion(snapshot, active, second),
    );
  });
});
