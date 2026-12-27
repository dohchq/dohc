import { matchMentionCandidates } from "@dohc/workspace-contracts/chat-mentions";
import { describe, expect, it } from "vitest";
import type { FieldChange } from "../../modules/chat-composer";
import {
  acceptsReport,
  activeMention,
  phoneMentions,
  replaceRequest,
  snapshotOf,
  type FieldSnapshot,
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
  snapshotOf(report(text, 4, 9, fields));

it("keeps the typed text and caret when a clear arrives late", () => {
  const cleared = report("", 5, 10, { cleared: 1 });
  const typed = report("AB", 6, 11, { selectionStart: 1, selectionEnd: 1 });
  expect(acceptsReport(cleared.sequence, typed)).toBe(true);
  const current = snapshotOf(typed);
  expect(acceptsReport(current.sequence, typed)).toBe(false);
  expect(acceptsReport(current.sequence, cleared)).toBe(false);
  expect(current).toEqual({
    text: "AB",
    revision: 6,
    sequence: 11,
    selectionStart: 1,
    selectionEnd: 1,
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
    return (
      active && matchMentionCandidates(active.query, people).map((candidate) => candidate.handle)
    );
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
});
