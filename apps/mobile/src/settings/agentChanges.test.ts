import { accountWords } from "@dohc/interface-words/account";
import { describe, expect, it } from "vitest";
import type { PersonalAgent, PersonalRoster } from "../server/api";
import { agentForm, mergeRosterPreservingRemoved, startDraft, withLevel } from "./agentChanges";

const agent = (fields: Partial<PersonalAgent> = {}): PersonalAgent => ({
  agentId: "p-1",
  name: "Claude",
  hue: "olive",
  status: "active",
  reach: [],
  ...fields,
});

const roster = (agents: PersonalAgent[], revision = 3): PersonalRoster => ({
  revision,
  agents,
  workspaces: [
    { workspaceId: "own", name: "Home", role: "owner" },
    { workspaceId: "joined", name: "Team", role: "member" },
    { workspaceId: "gone", name: "Old", role: "ended" },
  ],
});

const plan = (a: PersonalAgent, r: PersonalRoster, draft = startDraft(a, r)) =>
  agentForm(a, r, draft).save();

describe("the agent editor's Save", () => {
  it("sends nothing for an untouched draft", () => {
    const a = agent();
    expect(plan(a, roster([a]))).toEqual({ changes: [] });
    expect(agentForm(a, roster([a]), startDraft(a, roster([a]))).dirty).toBe(false);
  });

  it("sends reach first, at the revision it was chosen from, then the name and color", () => {
    const a = agent();
    const r = roster([a]);
    const draft = {
      ...withLevel(startDraft(a, r), r, "own", "edit"),
      name: "  Helper  ",
      hue: "teal" as const,
    };
    expect(plan(a, r, draft)).toEqual({
      changes: [
        { kind: "reach", reach: [{ workspaceId: "own", level: "edit" }], revision: 3 },
        { kind: "name", name: "Helper" },
        { kind: "hue", hue: "teal" },
      ],
    });
  });

  it("keeps an ended membership and a workspace the roster doesn't list exactly as held, until Remove", () => {
    const a = agent({
      reach: [
        { workspaceId: "gone", level: "edit" },
        { workspaceId: "hidden", level: "view" },
      ],
    });
    const r = roster([a]);
    expect(plan(a, r, withLevel(startDraft(a, r), r, "joined", "view"))).toEqual({
      changes: [
        {
          kind: "reach",
          reach: [
            { workspaceId: "joined", level: "view" },
            { workspaceId: "gone", level: "edit" },
            { workspaceId: "hidden", level: "view" },
          ],
          revision: 3,
        },
      ],
    });
    const removed = withLevel(startDraft(a, r), r, "gone", "none");
    expect(agentForm(a, r, removed).ended).toEqual([]);
    expect(plan(a, r, removed)).toEqual({
      changes: [{ kind: "reach", reach: [{ workspaceId: "hidden", level: "view" }], revision: 3 }],
    });
  });

  it("shows Edit in a joined workspace as Comment, as the server keeps it", () => {
    const a = agent({ reach: [{ workspaceId: "joined", level: "edit" }] });
    const r = roster([a]);
    const form = agentForm(a, r, startDraft(a, r));
    expect(form.chosen(r.workspaces[1]!)).toBe("comment");
    expect(form.dirty).toBe(false);
  });

  it("drops choices made against an older roster and says what changed", () => {
    const a = agent();
    const draft = withLevel(startDraft(a, roster([a], 3)), roster([a], 3), "own", "view");
    const newer = roster([a], 4);
    expect(agentForm(a, newer, draft).chosen(newer.workspaces[0]!)).toBe("none");
    expect(plan(a, newer, draft)).toEqual({ problem: accountWords.agentReachChanged("Claude") });
  });

  it("sends the rest again after a Save whose reach went through and whose rename didn't", () => {
    const a = agent();
    const draft = {
      ...withLevel(startDraft(a, roster([a], 3)), roster([a], 3), "own", "view"),
      name: "Helper",
    };
    const saved = agent({ reach: [{ workspaceId: "own", level: "view" }] });
    expect(plan(saved, roster([saved], 4), draft)).toEqual({
      changes: [{ kind: "name", name: "Helper" }],
    });
  });

  it("refuses more workspaces than the server takes", () => {
    const held = Array.from({ length: 20 }, (_, index) => ({
      workspaceId: `hidden-${index}`,
      level: "view" as const,
    }));
    const a = agent({ reach: held });
    const r = roster([a]);
    expect(plan(a, r, withLevel(startDraft(a, r), r, "own", "view"))).toEqual({
      problem: accountWords.agentReachLimit(20),
    });
  });

  it("refuses an empty, too long, or taken name before sending anything", () => {
    const a = agent();
    const other = agent({ agentId: "p-2", name: "Helper" });
    const gone = agent({ agentId: "p-3", name: "Old Friend", status: "removed" });
    const r = roster([a, other, gone]);
    const named = (name: string) => plan(a, r, { ...startDraft(a, r), name });
    expect(named("   ")).toEqual({ problem: accountWords.agentNameEmpty });
    expect(named("x".repeat(41))).toEqual({ problem: accountWords.agentNameTooLong(40) });
    expect(named("helper")).toEqual({ problem: accountWords.agentNameTaken });
    expect(named("Old Friend")).toEqual({ changes: [{ kind: "name", name: "Old Friend" }] });
  });

  it("keeps locally removed agents for Restore across a roster reload unless restored elsewhere", () => {
    const removedHere = agent({ agentId: "p-a", name: "Alice", status: "removed" });
    const removedElsewhere = agent({ agentId: "p-b", name: "Bob", status: "active" });
    const kept = agent({ agentId: "p-c", name: "Carol", status: "active" });
    const previous = roster([removedHere, removedElsewhere, kept], 4);
    // Reload after Bob returned 404 (removed on another session): server omits both Alice and Bob.
    const reloaded = mergeRosterPreservingRemoved(roster([kept], 5), previous);
    expect(reloaded.agents.map((entry) => [entry.agentId, entry.status])).toEqual([
      ["p-c", "active"],
      ["p-a", "removed"],
    ]);

    // If Alice was restored on another device, the server's active/signed_out entry replaces the removed one.
    const aliceRestored = agent({ agentId: "p-a", name: "Alice", status: "signed_out" });
    const afterRestore = mergeRosterPreservingRemoved(roster([kept, aliceRestored], 6), reloaded);
    expect(afterRestore.agents.map((entry) => [entry.agentId, entry.status])).toEqual([
      ["p-c", "active"],
      ["p-a", "signed_out"],
    ]);
  });
});
