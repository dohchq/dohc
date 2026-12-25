import { describe, expect, it } from "vitest";
import type { DatasetRevision } from "@dohc/security-contract/dataset";
import { createAutomationTargets, type AutomationTargetDependencies } from "./automationTargets";

function revision(path: string, datasetId = path): DatasetRevision {
  return {
    datasetId,
    revision: 1,
    revisionSha256: "a".repeat(64),
    definitionSha256: "b".repeat(64),
    schemaSha256: "c".repeat(64),
    operationsSha256: "d".repeat(64),
    definition: {
      formatVersion: 1,
      datasetId,
      name: path,
      schemaPath: `${path}/schema.sql`,
      operationsPath: `${path}/operations.ts`,
      tables: [
        { tableId: "table", name: "Records", sqlName: "records", primaryKey: "id", fields: [] },
      ],
      operations: [
        {
          operationId: `${datasetId}-read`,
          name: "records.read",
          label: "Read",
          tableId: "table",
          kind: "read",
          access: "helper",
          readOnly: true,
          fieldIds: [],
        },
      ],
    },
  };
}

function workspace() {
  const files = new Map<string, string>([
    ["Budget/dataset.json", JSON.stringify({ datasetId: "Budget" })],
  ]);
  const approved = new Map([["Budget", revision("Budget")]]);
  const requests: string[] = [];
  const collections = new Set(["Tasks", "Budget"]);
  let grants = {
    workspaceId: "workspace",
    grants: [] as Array<{ principalKey: string; operationIds: string[] }>,
  };
  let online = true;
  let generated = true;
  const dependencies: AutomationTargetDependencies = {
    readText: async (path) => {
      requests.push(path);
      return files.has(path) ? { text: files.get(path)!, truncated: false } : null;
    },
    isCollection: (path) => collections.has(path),
    readSchemaFields: async () => null,
    withHost: async (work) =>
      online
        ? await work({
            revision: (id) => {
              const found = approved.get(id);
              if (!found) throw new Error("No approval");
              return found;
            },
            generated: () => generated,
            dataGrants: () => grants,
          })
        : null,
  };
  return {
    targets: createAutomationTargets(dependencies),
    files,
    approved,
    requests,
    setGrants: (next: typeof grants) => {
      grants = next;
    },
    setOnline: (next: boolean) => {
      online = next;
    },
    setGenerated: (next: boolean) => {
      generated = next;
    },
  };
}

describe("automation destinations", () => {
  it("loads a destination without automations, including its generated status and current grants", async () => {
    const w = workspace();
    const grants = {
      workspaceId: "workspace",
      grants: [{ principalKey: "ana", operationIds: ["Budget-read"] }],
    };
    w.setGrants(grants);
    expect(await w.targets.resolve("Budget")).toMatchObject({
      kind: "dataset",
      generated: true,
      grants,
    });
    expect(w.requests).toEqual(["Budget/dataset.json"]);
    w.setGrants({ workspaceId: "workspace", grants: [] });
    w.setGenerated(false);
    expect(await w.targets.resolve("Budget")).toMatchObject({
      kind: "dataset",
      generated: false,
      grants: { grants: [] },
    });
  });

  it("distinguishes missing Collections, invalid descriptors and unavailable hosts, and propagates revision errors", async () => {
    const w = workspace();
    expect(await w.targets.resolve("Missing")).toMatchObject({ kind: "problem", code: "missing" });
    w.files.set("Budget/dataset.json", "{ broken");
    expect(await w.targets.resolve("Budget")).toMatchObject({
      kind: "problem",
      code: "invalid-descriptor",
    });
    w.files.set("Budget/dataset.json", JSON.stringify({ datasetId: "unapproved" }));
    await expect(w.targets.resolve("Budget")).rejects.toThrow("No approval");
    w.setOnline(false);
    expect(await w.targets.resolve("Budget")).toMatchObject({
      kind: "problem",
      code: "host-unavailable",
    });
    expect(w.requests.some((path) => path === "Budget/collection.yaml")).toBe(false);
  });

  it("rejects a descriptor pointing at approved rules in another Collection", async () => {
    const w = workspace();
    w.approved.set("Elsewhere", revision("Elsewhere"));
    w.files.set("Budget/dataset.json", JSON.stringify({ datasetId: "Elsewhere" }));
    expect(await w.targets.resolve("Budget")).toMatchObject({
      kind: "problem",
      code: "descriptor-mismatch",
    });
  });

  it("rejects received shares before reading their metadata", async () => {
    const w = workspace();
    expect(await w.targets.resolve("shared-with-me/Ana/Budget")).toMatchObject({
      kind: "problem",
      code: "denied",
    });
    expect(w.requests).toEqual([]);
  });

  it("rechecks descriptor associations and approvals on each resolution", async () => {
    const w = workspace();
    expect(await w.targets.resolve("Budget")).toMatchObject({ kind: "dataset" });
    w.files.set("Budget/dataset.json", JSON.stringify({ datasetId: "replacement" }));
    await expect(w.targets.resolve("Budget")).rejects.toThrow("No approval");
    w.approved.set("replacement", revision("Budget", "replacement"));
    expect(await w.targets.resolve("Budget")).toMatchObject({
      kind: "dataset",
      approved: { datasetId: "replacement" },
    });
    w.approved.delete("replacement");
    await expect(w.targets.resolve("Budget")).rejects.toThrow("No approval");
  });
});

it("keeps the base target after approval of revision 2", async () => {
  const number = 2;
  const w = workspace();
  const approved = revision("Budget");
  approved.revision = number;
  approved.definition.schemaPath = `Budget/revisions/${number}-00000000-0000-4000-8000-000000000099/schema.sql`;
  w.approved.set("Budget", approved);
  expect(await w.targets.resolve("Budget")).toMatchObject({
    kind: "dataset",
    approved: { revision: number },
  });
  w.files.set(
    `Budget/revisions/${number}-00000000-0000-4000-8000-000000000099/dataset.json`,
    JSON.stringify(approved.definition),
  );
  expect(
    await w.targets.resolve(`Budget/revisions/${number}-00000000-0000-4000-8000-000000000099`),
  ).toMatchObject({ kind: "problem", code: "descriptor-mismatch" });
});
