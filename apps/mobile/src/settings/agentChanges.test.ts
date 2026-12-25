import { describe, expect, it } from "vitest";
import type { PersonalAgent, PersonalRoster } from "../server/api";
import { agentForm, startDraft, withLevel } from "./agentChanges";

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
    { workspaceId: "team", name: "Team", role: "owner" },
    { workspaceId: "gone", name: "Old", role: "ended" },
  ],
});

const plan = (a: PersonalAgent, r: PersonalRoster, draft = startDraft(a, r)) =>
  agentForm(a, r, draft).save();

describe("the agent editor's Save", () => {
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

  it("keeps a workspace the account doesn't own and one the roster doesn't list exactly as held, until Remove", () => {
    const a = agent({
      reach: [
        { workspaceId: "gone", level: "edit" },
        { workspaceId: "hidden", level: "view" },
      ],
    });
    const r = roster([a]);
    expect(plan(a, r, withLevel(startDraft(a, r), r, "team", "view"))).toEqual({
      changes: [
        {
          kind: "reach",
          reach: [
            { workspaceId: "team", level: "view" },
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
});
