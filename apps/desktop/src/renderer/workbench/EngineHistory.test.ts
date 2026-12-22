import { describe, expect, it } from "vitest";
import type { EngineMomentRecord } from "../../ipc/bridgeContract";
import { engineMomentSourceLabel, groupTimeline } from "./EngineHistory";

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

describe("engineMomentSourceLabel", () => {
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

  it("names whoever an automation ran for", () => {
    const automationAuthor = { name: "Finish", collection: "Tasks" };
    expect(engineMomentSourceLabel(moment({ id: "own", automationAuthor }))).toBe(
      "Finish in Tasks",
    );
    expect(
      engineMomentSourceLabel(
        moment({
          id: "press",
          automationAuthor: { ...automationAuthor, person: "ana@example.com" },
        }),
      ),
    ).toBe("Finish in Tasks for ana@example.com");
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
