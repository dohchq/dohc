import { describe, expect, it } from "vitest";
import {
  type AccessRule,
  type AccessRuleSet,
  type ReachViewer,
  accessRuleSet,
  fileLevel,
  folderLevel,
  formatAccessRule,
  parseAccessRule,
  parseFolderMarker,
} from "./accessRules";
import vectors from "./accessRules.vectors.json";

type VectorRule = {
  members: AccessRule["members"];
  people: Record<string, NonNullable<AccessRule["members"]>>;
} | null;
const plain = (parsed: AccessRule | null): VectorRule =>
  parsed && {
    members: parsed.members,
    people: Object.fromEntries([...parsed.people].sort(([a], [b]) => (a < b ? -1 : 1))),
  };

describe("shared vectors", () => {
  it.each(vectors.parsed)("parses $name", ({ text, rule: expected }) => {
    expect(plain(parseAccessRule(text))).toEqual(expected);
  });
});

const rule = (text: string): AccessRule => {
  const parsed = parseAccessRule(text);
  if (!parsed) throw new Error(`unreadable: ${text}`);
  return parsed;
};
const rules = (entries: Record<string, string | null>): AccessRuleSet =>
  accessRuleSet(
    Object.entries(entries).map(
      ([folder, text]) => [folder, text === null ? null : rule(text)] as const,
    ),
  );
const member = (
  level: "view" | "comment" | "edit",
  verifiedEmail: string | null = null,
): ReachViewer => ({ role: "member", level, verifiedEmail });

describe("parseAccessRule", () => {
  it("refuses a rule over the size cap", () => {
    expect(parseAccessRule(`members: view\n#${"x".repeat(64 * 1024)}\n`)).toBeNull();
  });

  it("reads back what it formats, quoting a key that would read as something else", () => {
    const parsed = rule("people:\n  sam@example.com: edit\nmembers: comment\n");
    expect(parseAccessRule(formatAccessRule(parsed)!)).toEqual(parsed);
    expect(formatAccessRule(rule(""))).toBe("");
    // Written plain, the first would be a comment and the rest unreadable.
    const tricky = rule(
      "members: edit\npeople:\n  \"#sam@example.com\": view\n  'a:b@example.com': view\n  '&x@example.com': view\n" +
        '  "o\'neil@example.com": view\n  a\'b"c@example.com: view\n',
    );
    expect(parseAccessRule(formatAccessRule(tricky)!)).toEqual(tricky);
    for (const text of vectors.parsed
      .map(({ text }) => parseAccessRule(text))
      .filter((r): r is AccessRule => r !== null)) {
      expect(parseAccessRule(formatAccessRule(text)!)).toEqual(text);
    }
  });
});

describe("folderLevel and fileLevel", () => {
  // The plan's four examples.
  const set = rules({
    Team: "",
    Drafts: "members: view\npeople:\n  sam@example.com: edit\n",
    Reader: "members: edit\npeople:\n  sam@example.com: view\n",
    "Team/Open": "members: edit\n",
  });

  it("leaves members out of a folder with an empty rule, and everything in it", () => {
    expect(folderLevel(set, member("edit"), "Team")).toBeNull();
    // A rule further down never shows a folder inside one they can't reach.
    expect(folderLevel(set, member("edit"), "Team/Open")).toBeNull();
    expect(fileLevel(set, member("edit"), "Team/plan.md")).toBeNull();
  });

  it("lets a person's own entry win over Members, in both directions", () => {
    expect(folderLevel(set, member("comment", "sam@example.com"), "Drafts")).toBe("edit");
    expect(folderLevel(set, member("comment", "ana@example.com"), "Drafts")).toBe("view");
    expect(folderLevel(set, member("comment", "sam@example.com"), "Reader")).toBe("view");
    expect(folderLevel(set, member("view", "ana@example.com"), "Reader")).toBe("edit");
  });

  it("hides a folder whose twin spelling is hidden, but never widens one through it", () => {
    // On a disk that ignores case, "TEAM" is the hidden "Team".
    expect(folderLevel(set, member("edit"), "TEAM")).toBeNull();
    expect(fileLevel(set, member("edit"), "team/plan.md")).toBeNull();
    // An unruled "drafts" beside "Drafts" keeps the level above it.
    expect(folderLevel(set, member("comment", "sam@example.com"), "drafts")).toBe("comment");
    const twins = rules({ "": "members: view\n", Open: "members: edit\n" });
    expect(folderLevel(twins, member("edit"), "open")).toBe("view");
    expect(folderLevel(twins, member("edit"), "Open")).toBe("edit");
  });

  it("hides a folder whose rule couldn't be read", () => {
    expect(folderLevel(rules({ Broken: null }), member("edit"), "Broken/x")).toBeNull();
  });

  it("gives a member with no verified email the Members level, whatever entry names their address", () => {
    expect(folderLevel(set, member("comment"), "Drafts")).toBe("view");
    expect(folderLevel(set, member("view"), "Reader")).toBe("edit");
  });

  it("never limits owners and admins", () => {
    expect(folderLevel(set, { role: "admin" }, "Team")).toBe("edit");
    expect(fileLevel(set, { role: "owner" }, "Team/.dohc-access")).toBe("edit");
  });

  it("hides folder markers from members, however they are spelled", () => {
    expect(fileLevel(set, member("edit"), "Elsewhere/.dohc-access")).toBeNull();
    expect(fileLevel(set, member("edit"), "Elsewhere/.DOHC-Access")).toBeNull();
    expect(fileLevel(set, member("edit"), ".dohc-access")).toBeNull();
    expect(fileLevel(set, member("edit"), "Elsewhere/notes.md")).toBe("edit");
  });
});

describe("folder markers", () => {
  const id = `fr_${"a1".repeat(16)}`;

  it("names no rule when it can't be read", () => {
    expect(parseFolderMarker("")).toBeNull();
    expect(parseFolderMarker(`rule ${id}\nrule ${id}\n`)).toBeNull();
    expect(parseFolderMarker(`rule ${id.toUpperCase()}\n`)).toBeNull();
    expect(parseFolderMarker("members: view\n")).toBeNull();
  });
});
