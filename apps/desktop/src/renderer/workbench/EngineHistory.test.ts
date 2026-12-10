import { describe, expect, it } from "vitest";
import type { EngineMomentRecord } from "../../ipc/bridgeContract";
import {
  engineMomentSourceLabel,
  engineMomentSummary,
  momentDescription,
  fileMomentSteps,
  fileMomentSummary,
  groupTimeline,
} from "./EngineHistory";
import { resetChosenColorsForTests, setPersonalAgents } from "./chosenColors";

function moment(overrides: Partial<EngineMomentRecord> & { id: string }): EngineMomentRecord {
  return {
    versionId: "main",
    path: "notes/plan.md",
    recordedAtMs: 100,
    operation: "write",
    origin: "local-file",
    momentOrder: 0,
    ...overrides,
  };
}

describe("engineMomentSummary", () => {
  it("names the file a stored summary ends with by the display rule, in both Histories", () => {
    const restored = moment({ id: "m1", summary: "Restored notes/plan.md" });
    expect(engineMomentSummary(restored)).toBe("Restored notes/plan");
    expect(fileMomentSummary(restored)).toBe("Restored notes/plan");
    const shown = (path: string, summary: string) =>
      engineMomentSummary(moment({ id: "m2", path, summary }));
    expect(shown("notes/plan.md", "Updated plan.md")).toBe("Updated plan");
    expect(shown("plan.md", "Moved plan.md to the archive")).toBe("Moved plan to the archive");
    expect(shown("notes/trip plan.md", "Restored notes/trip plan.md")).toBe(
      "Restored notes/trip plan",
    );
    expect(shown("notes/plan.md backup.txt", "Restored notes/plan.md backup.txt")).toBe(
      "Restored notes/plan.md backup.txt",
    );
    expect(shown("guide.md", "Updated links to guide.md.notes.md")).toBe(
      "Updated links to guide.md.notes.md",
    );
    expect(shown("plan.md", "Restored myplan.md")).toBe("Restored myplan.md");
  });
});

describe("momentDescription", () => {
  it("names a single agent or automation by its kind, and a person or origin by name", () => {
    expect(
      momentDescription(
        moment({
          id: "agent",
          agentAuthorName: "Nova",
          authors: [{ kind: "agent", agentId: "nova" }],
        }),
      ),
    ).toMatch(/^Edited plan, Agent Nova, /);
    expect(
      momentDescription(
        moment({
          id: "unnamed",
          agentAuthorName: "Agent",
          authors: [{ kind: "agent", agentId: "a" }],
        }),
      ),
    ).toMatch(/^Edited plan, Agent, /);
    const connected = { group: "g-connected", hue: null, self: true, connected: true } as const;
    expect(
      momentDescription(
        moment({
          id: "connected",
          agentAuthorName: "Claude",
          authors: [{ kind: "agent", agentId: "dohc-mcp", agentName: "Claude" }],
          authorPresentations: [connected],
        }),
      ),
    ).toMatch(/^Edited plan, Connected agent Claude, /);
    expect(
      momentDescription(
        moment({ id: "person", namedAuthor: { userId: "sam", label: "Sam Rivera" } }),
      ),
    ).toMatch(/^Edited plan, Sam Rivera, /);
    expect(momentDescription(moment({ id: "local" }))).toMatch(
      /^Edited plan, Edited outside dohc, /,
    );
  });
});

describe("engineMomentSourceLabel", () => {
  it("names your personal agent from your roster, and keeps a claimed id's own name", () => {
    const grok = `p-${"g".repeat(26)}`;
    setPersonalAgents([{ agentId: grok, name: "Grok Bot", hue: "teal" }]);
    try {
      const edit = (self: boolean) =>
        moment({
          id: `edit-${self}`,
          agentAuthorName: "Old name",
          authors: [{ kind: "agent", agentId: grok }],
          authorPresentations: [{ group: "agent", hue: null, self }],
        });
      expect(engineMomentSourceLabel(edit(true))).toBe("Grok Bot");
      // Another account can write your agent's id on its own edit.
      expect(engineMomentSourceLabel(edit(false))).toBe("Old name");
    } finally {
      resetChosenColorsForTests();
    }
  });

  it("names a person the owner shared with, not the sync that carried their change", () => {
    expect(
      engineMomentSourceLabel(
        moment({
          id: "named",
          origin: "sync",
          namedAuthor: { userId: "user_ana", label: "ana@example.com (Edit)" },
        }),
      ),
    ).toBe("ana@example.com (Edit)");
    expect(engineMomentSourceLabel(moment({ id: "served", origin: "sync" }))).toBe("Sync");
  });
});

function groupEngineMoments(moments: EngineMomentRecord[]) {
  return groupTimeline(moments.map((entry) => ({ kind: "file" as const, moment: entry }))).flatMap(
    (item) => (item.kind === "files" ? [item.group] : []),
  );
}

describe("groupTimeline", () => {
  it("groups consecutive moments sharing a correlationId into one entry", () => {
    const groups = groupEngineMoments([
      moment({
        id: "m3",
        path: "b.md",
        momentOrder: 3,
        summary: "Changed while dohc was closed",
        correlationId: "reconcile-1",
      }),
      moment({
        id: "m2",
        path: "a.md",
        momentOrder: 2,
        summary: "Changed while dohc was closed",
        correlationId: "reconcile-1",
      }),
      moment({ id: "m1", momentOrder: 1 }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].summary).toBe("Changed while dohc was closed");
    expect(groups[0].moments.map((entry) => entry.path)).toEqual(["b.md", "a.md"]);
    expect(groups[1].moments.map((entry) => entry.id)).toEqual(["m1"]);
  });

  const byAgent = (
    id: string,
    overrides: Partial<EngineMomentRecord> = {},
    agentId = "nova",
    name = "Nova",
  ) => moment({ id, agentAuthorName: name, authors: [{ kind: "agent", agentId }], ...overrides });

  it("folds an agent's consecutive edits to one file into a run, keyed by its oldest edit", () => {
    const items = groupTimeline(
      [
        byAgent("m6"),
        byAgent("m5"),
        byAgent("m4"),
        byAgent("m3", { path: "notes/other.md" }),
        byAgent("m2", { path: "notes/other.md" }, "pat", "Pat"),
        moment({ id: "m1", path: "notes/other.md" }),
      ].map((entry) => ({ kind: "file" as const, moment: entry })),
    );
    expect(
      items.map((item) =>
        item.kind === "files"
          ? [item.key, item.group.run, item.group.moments.map((entry) => entry.id)]
          : null,
      ),
    ).toEqual([
      ["m4", true, ["m6", "m5", "m4"]],
      ["m3", false, ["m3"]],
      ["m2", false, ["m2"]],
      ["m1", false, ["m1"]],
    ]);
    expect(
      groupTimeline(
        [byAgent("m7"), byAgent("m6")].map((entry) => ({ kind: "file" as const, moment: entry })),
      )[0]!.key,
    ).toBe("m6");
  });

  it("never folds your personal agent's edits with another account's that claim its id", () => {
    const grok = `p-${"g".repeat(26)}`;
    const edit = (id: string, self: boolean) => ({
      kind: "file" as const,
      moment: byAgent(
        id,
        {
          authorPresentations: [{ group: "agent", hue: null, self }],
        },
        grok,
        "Grok Bot",
      ),
    });
    expect(
      groupTimeline([edit("m4", true), edit("m3", true), edit("m2", false), edit("m1", false)]).map(
        (item) => (item.kind === "files" ? item.group.moments.map((entry) => entry.id) : null),
      ),
    ).toEqual([
      ["m4", "m3"],
      ["m2", "m1"],
    ]);
  });

  const byPerson = (id: string, overrides: Partial<EngineMomentRecord> = {}, humanId = "maya") =>
    moment({ id, authors: [{ kind: "human", humanId }], ...overrides });

  it("never folds a delete, a restore, kept typing, a multi-file pass, another day, or edits with no single author", () => {
    const day = new Date(2026, 9, 16, 12).getTime();
    const cases: Array<[EngineMomentRecord[], number[]]> = [
      [
        [byAgent("a"), byAgent("b", { operation: "delete" })],
        [1, 1],
      ],
      [
        [
          byPerson("a"),
          byPerson("b", { origin: "restore" }),
          byPerson("c", { origin: "capture-recovery" }),
        ],
        [1, 1, 1],
      ],
      [
        [
          byAgent("a"),
          byAgent("b", { correlationId: "pass" }),
          byAgent("c", { correlationId: "pass", path: "notes/other.md" }),
        ],
        [1, 2],
      ],
      [
        [
          byAgent("a", { correlationId: "pass" }),
          byAgent("b", { correlationId: "pass", path: "notes/other.md" }),
          byAgent("c", { path: "notes/other.md" }),
        ],
        [2, 1],
      ],
      [
        [byAgent("a", { recordedAtMs: day }), byAgent("b", { recordedAtMs: day - 86_400_000 })],
        [1, 1],
      ],
      [
        [moment({ id: "a" }), moment({ id: "b" })],
        [1, 1],
      ],
      [
        [
          byPerson("a", {
            authors: [
              { kind: "human", humanId: "maya" },
              { kind: "human", humanId: "jun" },
            ],
          }),
          byPerson("b", {
            authors: [
              { kind: "human", humanId: "maya" },
              { kind: "human", humanId: "jun" },
            ],
          }),
        ],
        [1, 1],
      ],
    ];
    for (const [moments, sizes] of cases)
      expect(groupEngineMoments(moments).map((group) => group.moments.length)).toEqual(sizes);
  });
});

describe("fileMomentSteps", () => {
  it("steps to the nearest older and newer change of the same file, across other rows", () => {
    const steps = fileMomentSteps([
      { kind: "file", moment: moment({ id: "m4" }) },
      { kind: "file", moment: moment({ id: "m3", path: "b.md" }) },
      {
        kind: "version",
        version: {
          id: "draft",
          workspaceId: "workspace",
          kind: "named",
          name: "Draft",
          createdAtMs: 90,
        },
      },
      { kind: "file", moment: moment({ id: "m2" }) },
      { kind: "file", moment: moment({ id: "m1" }) },
    ]);
    const plan = (momentId: string) => ({ momentId, path: "notes/plan.md" });
    expect(steps.get("m4")).toEqual({ newer: null, older: plan("m2") });
    expect(steps.get("m2")).toEqual({ newer: plan("m4"), older: plan("m1") });
    expect(steps.get("m1")).toEqual({ newer: plan("m2"), older: null });
    expect(steps.get("m3")).toEqual({ newer: null, older: null });
  });
});
