import { describe, expect, it } from "vitest";
import { addedAppAccess, type AppAccess } from "./appAccess";
import type { AppExternalOperation } from "./appExternal";
import type { AppDatasetCapability } from "./dataset";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const operation = (n: number, name: string, readOnly = true) => ({
  operationId: id(n),
  name,
  access: "helper" as const,
  readOnly,
});
const costs: AppDatasetCapability = {
  kind: "dataset",
  datasetId: id(1),
  name: "Trip costs",
  revision: 1,
  revisionSha256: "a".repeat(64),
  operationIds: [id(11), id(12)],
  operations: [operation(11, "list"), operation(12, "add", false)],
};
const more: AppDatasetCapability = {
  ...costs,
  operationIds: [...costs.operationIds, id(13)],
  operations: [...costs.operations, operation(13, "listAll")],
};
const guests: AppDatasetCapability = { ...costs, datasetId: id(2), name: "Guests" };
const responses = {
  kind: "collection-create" as const,
  collectionPath: "app/responses",
  schemaSha256: "b".repeat(64),
  allowedFields: ["name", "note"],
  requiredFields: ["name"],
  readFields: ["name", "note"],
};
const call: AppExternalOperation = {
  name: "notify",
  method: "POST",
  host: "example.com",
  path: "/send",
  query: {},
  headers: {},
  body: null,
  params: {},
  secret: { name: "TOKEN", header: "authorization", prefix: "Bearer " },
  response: { maxBytes: 1024 },
  access: "owner",
};
const app = (...capabilities: AppAccess["capabilities"]): AppAccess => ({ capabilities });
const restricted = (...fieldIds: string[]): AppDatasetCapability => ({
  ...costs,
  createFields: [{ operationId: id(12), fieldIds }],
});
const read = (...fieldIds: string[]): AppDatasetCapability => ({
  ...costs,
  linkReads: [{ operationId: id(11), fieldIds }],
});

describe("addedAppAccess", () => {
  // Every row widens from left to right and narrows from right to left.
  it.each<[string, AppAccess, AppAccess, string]>([
    ["a list", app(costs), app(costs, guests), "use Guests"],
    ["any list, from none", app(), app(costs), "use Trip costs"],
    ["an action", app(costs), app(more), 'run "listAll" in Trip costs'],
    [
      "a field it may write",
      app(restricted(id(21))),
      app(restricted(id(21), id(22))),
      'write more fields with "add" in Trip costs',
    ],
    [
      "every field it may write, by dropping the limit",
      app(restricted(id(21))),
      app(costs),
      'write more fields with "add" in Trip costs',
    ],
    [
      "a read for link visitors",
      app(costs),
      app(read(id(21))),
      'show "list" in Trip costs to anyone with its link',
    ],
    [
      "a field link visitors read",
      app(read(id(21))),
      app(read(id(21), id(22))),
      'show "list" in Trip costs to anyone with its link',
    ],
    [
      "a field in a document Collection",
      app({ ...responses, allowedFields: ["name"], readFields: ["name"] }),
      app(responses),
      "use more of app/responses",
    ],
    ["an outside call", app(), { ...app(), external: [call] }, "call example.com"],
    ["the work summary", app(), { ...app(), workSummary: true }, "read the daily work summary"],
    ["agent messages", app(), { ...app(), agent: true }, "message an agent"],
    ["visitor sign-in", app(), { ...app(), signIn: true }, "let visitors sign in"],
  ])("counts %s as wider, and dropping it as within", (_name, held, next, words) => {
    expect(addedAppAccess(held, next)).toEqual([words]);
    expect(addedAppAccess(next, held)).toEqual([]);
    expect(addedAppAccess(next, structuredClone(next))).toEqual([]);
  });

  it.each<[string, AppAccess, AppAccess]>([
    [
      "another host",
      { ...app(), external: [call] },
      { ...app(), external: [{ ...call, host: "other.example" }] },
    ],
    [
      "another secret",
      { ...app(), external: [call] },
      { ...app(), external: [{ ...call, secret: { ...call.secret, name: "OTHER" } }] },
    ],
    [
      "another audience for an action",
      app(costs),
      app({
        ...costs,
        operations: [{ ...costs.operations[0]!, access: "link" }, costs.operations[1]!],
      }),
    ],
    [
      "an action that now writes",
      app(costs),
      app({
        ...costs,
        operations: [{ ...costs.operations[0]!, readOnly: false }, costs.operations[1]!],
      }),
    ],
    [
      "another document Collection",
      app(responses),
      app({ ...responses, collectionPath: "app/other" }),
    ],
    ["another schema", app(responses), app({ ...responses, schemaSha256: "c".repeat(64) })],
    ["a required field it may now skip", app(responses), app({ ...responses, requiredFields: [] })],
  ])("counts %s as wider", (_name, held, next) => {
    expect(addedAppAccess(held, next)).toHaveLength(1);
  });

  it("counts a field it doesn't know as wider, wherever it sits, until the approval holds the same value", () => {
    const unknown = { bulk: true };
    const operations = [{ ...costs.operations[0]!, ...unknown }, costs.operations[1]!];
    for (const next of [
      { ...app(costs), ...unknown },
      app({ ...costs, ...unknown }),
      app({ ...costs, operations }),
    ] as AppAccess[]) {
      expect(addedAppAccess(app(costs), next)).toHaveLength(1);
      expect(addedAppAccess(next, structuredClone(next))).toEqual([]);
    }
    const files = { ...responses, ...unknown };
    expect(addedAppAccess(app(responses), app(files))).toHaveLength(1);
  });

  it("counts a kind of access it doesn't know, and one that shares a known kind's address", () => {
    const strange = { ...costs, kind: "stream" } as unknown as AppDatasetCapability;
    expect(addedAppAccess(app(), app(strange))).toHaveLength(1);
    expect(addedAppAccess(app(costs), app(strange))).toHaveLength(1);
    expect(addedAppAccess(app(strange), app(costs))).toEqual(["use Trip costs"]);
    expect(addedAppAccess(app(strange), app(structuredClone(strange)))).toEqual([]);
    const files = { ...responses, kind: "collection-stream" } as unknown as typeof responses;
    expect(addedAppAccess(app(responses), app(files))).toHaveLength(1);
    expect(addedAppAccess(app(files), app(responses))).toHaveLength(1);
  });

  it("counts a field it doesn't know as wider when it's dropped, since it may be a limit", () => {
    const limit = { maxRows: 10 };
    const limited = { ...costs.operations[0]!, ...limit };
    for (const held of [
      { ...app(costs), ...limit },
      app({ ...costs, ...limit }),
      app({ ...costs, operations: [limited, costs.operations[1]!] }),
      app({ ...responses, ...limit }),
    ] as AppAccess[]) {
      const next = held.capabilities[0]!.kind === "dataset" ? app(costs) : app(responses);
      expect(addedAppAccess(held, next)).toHaveLength(1);
    }
  });

  it("compares the work summary, agent messages and sign-in by value", () => {
    for (const key of ["workSummary", "agent", "signIn"] as const) {
      const wide = { ...app(), [key]: { all: true } } as unknown as AppAccess;
      expect(addedAppAccess({ ...app(), [key]: true }, wide)).toHaveLength(1);
      expect(addedAppAccess(wide, structuredClone(wide))).toEqual([]);
    }
  });

  it("counts a link read that names no fields", () => {
    expect(addedAppAccess(app(costs), app(read()))).toHaveLength(1);
  });

  it("ignores what an app is built from, its alias and a list's name", () => {
    const next = { ...app({ ...costs, alias: "costs", name: "Costs" }), sourceRevision: "2" };
    expect(addedAppAccess({ ...app(costs), sourceRevision: "1" } as AppAccess, next)).toEqual([]);
  });

  it("takes a list's changed rules as wider unless the caller checked those two revisions", () => {
    const next = { ...costs, revision: 2, revisionSha256: "d".repeat(64) };
    expect(addedAppAccess(app(costs), app(next))).toEqual(["use the changed rules of Trip costs"]);
    const kept = (held: AppDatasetCapability, now: AppDatasetCapability) =>
      held.revisionSha256 === costs.revisionSha256 && now.revisionSha256 === next.revisionSha256;
    expect(addedAppAccess(app(costs), app(next), kept)).toEqual([]);
    expect(addedAppAccess(app(next), app(costs), kept)).toHaveLength(1);
    // Changed rules never hide what else the app asks of that list.
    expect(
      addedAppAccess(app(costs), app({ ...more, revision: 2, revisionSha256: "d".repeat(64) })),
    ).toEqual(["use the changed rules of Trip costs", 'run "listAll" in Trip costs']);
    // Kept rules never excuse an action the approval lacks.
    expect(
      addedAppAccess(
        app(costs),
        app({ ...more, revision: 2, revisionSha256: "d".repeat(64) }),
        kept,
      ),
    ).toEqual(['run "listAll" in Trip costs']);
  });
});
