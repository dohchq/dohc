import { describe, expect, it } from "vitest";
import {
  type ReachViewer,
  accessRuleSet,
  fileLevel,
  folderLevel,
  parseFolderMarker,
} from "./accessRules";
import type { ShareAccess } from "./shareSelector";

const rules = (entries: Record<string, ShareAccess | null>) =>
  accessRuleSet(Object.entries(entries));
const member = (level: ShareAccess): ReachViewer => ({ role: "member", level });

describe("folderLevel and fileLevel", () => {
  const set = rules({ Team: null, Drafts: "view", Reader: "edit", "Team/Open": "edit" });

  it("leaves members out of a folder with an empty rule, and everything in it", () => {
    expect(folderLevel(set, member("edit"), "Team")).toBeNull();
    // A rule further down never shows a folder inside one they can't reach.
    expect(folderLevel(set, member("edit"), "Team/Open")).toBeNull();
    expect(fileLevel(set, member("edit"), "Team/plan.md")).toBeNull();
  });

  it("hides a folder whose twin spelling is hidden, but never widens one through it", () => {
    // On a disk that ignores case, "TEAM" is the hidden "Team".
    expect(folderLevel(set, member("edit"), "TEAM")).toBeNull();
    expect(fileLevel(set, member("edit"), "team/plan.md")).toBeNull();
    // An unruled "drafts" beside "Drafts" keeps the level above it.
    expect(folderLevel(set, member("comment"), "drafts")).toBe("comment");
    const twins = rules({ "": "view", Open: "edit" });
    expect(folderLevel(twins, member("edit"), "open")).toBe("view");
    expect(folderLevel(twins, member("edit"), "Open")).toBe("edit");
  });

  it("hides a folder whose rule couldn't be read", () => {
    expect(folderLevel(rules({ Broken: null }), member("edit"), "Broken/x")).toBeNull();
  });

  it("uses the level of the folder when it has a rule", () => {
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
