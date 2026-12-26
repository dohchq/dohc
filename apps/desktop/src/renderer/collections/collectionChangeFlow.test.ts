import { expect, it } from "vitest";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import {
  datasetChangeDigest,
  describeDatasetRevision,
} from "@dohc/security-contract/dataset-artifacts";
import {
  applyCollectionChange,
  loadCollectionChange,
  readCollectionChangeProposal,
} from "./collectionChangeFlow";
import {
  ask,
  asked,
  base,
  claude,
  fixtureSources,
  ice,
  id,
  proposalPath,
  world,
  type World,
} from "./collectionChangeFlow.testHarness";

const { schemaSql, operationSource, migrationSql } = fixtureSources;
const load = async (place: World) => {
  const proposal = await readCollectionChangeProposal(place.api, "w", proposalPath);
  return (
    proposal && loadCollectionChange(place.api, { workspaceId: "w", proposal, postedAtMs: 3_000 })
  );
};

it.each(["locked", "truncated"] as const)(
  "offers a retry for a %s source file, then recognizes the waiting change",
  async (failure) => {
    const place = world();
    ask(place);
    const read = place.api.readWorkspaceText;
    place.api.readWorkspaceText = async (input) => {
      if (input.relativePath !== asked.schemaPath) return read(input);
      if (failure === "locked") throw new Error("The file is in use.");
      return { text: "", truncated: true, contentHash: null };
    };
    await expect(load(place)).rejects.toThrow();
    place.api.readWorkspaceText = read;
    expect((await load(place))?.state).toEqual({ kind: "waiting" });
  },
);

it("retries a migration when its folder cannot be read", async () => {
  const place = world();
  const { migrationPath } = ask(place);
  const read = place.api.readWorkspaceText;
  place.api.readWorkspaceText = async (input) => {
    if (input.relativePath === migrationPath) throw new Error("Permission denied.");
    return read(input);
  };
  place.api.fileTokens = async ({ paths }) => ({
    tokens: paths.map((path) => (path === migrationPath ? null : "gone")),
  });
  await expect(load(place)).rejects.toThrow("Permission denied.");
  place.api.readWorkspaceText = read;
  expect((await load(place))?.state).toEqual({ kind: "waiting" });
});

it("treats a confirmed missing source file as an edit", async () => {
  const place = world();
  ask(place);
  delete place.files[asked.operationsPath];
  expect((await load(place))?.state.kind).toBe("edited");
});

it("applies the rows the card showed, whatever the attached file says after it loaded", async () => {
  const place = world();
  const proposal = ask(place);
  const change = (await load(place))!;
  // Someone with write access hides the deletion in the attached file.
  place.files[proposalPath] = JSON.stringify({
    ...proposal,
    rows: proposal.rows.filter((row) => row.kind !== "field-removed"),
  });
  const reads = place.reads.length;
  await expect(applyCollectionChange(place.api, "w", change)).resolves.toMatchObject({
    kind: "applied",
  });
  expect(place.reads.length).toBe(reads);
  expect(place.calls.find((call) => call.action === "approveMigration")).toMatchObject({
    changeSha256: proposal.changeSha256,
  });
  expect(place.head().revisionSha256).toBe(proposal.revisionSha256);
  expect((await load(place))!.state).toEqual({ kind: "applied", current: true });
});

it("names nobody for code only dohc rewrote", async () => {
  const place = world();
  const proposal = ask(place);
  const code = { kind: "code-changed" as const, key: "code" };
  place.files[proposalPath] = JSON.stringify({ ...proposal, rows: [code] });
  const wrote = async (text: string) => {
    place.moments.push(
      place.moment(9, base.definition.operationsPath, 400, { personAuthorName: "Ice" }, text),
    );
    const source = (await load(place))!.rows[0]!.source;
    place.moments.pop();
    return source!.author;
  };
  expect(await wrote("export default { mine: true };")).toEqual(ice);
  // The file is as it was approved, so its last author changed nothing here.
  expect(await wrote(operationSource)).toBeNull();
});

it("applies nothing when the files changed after the card loaded, and then says who changed them", async () => {
  const place = world();
  ask(place);
  const change = (await load(place))!;
  const later: DatasetDefinition = structuredClone(asked);
  later.tables[0]!.fields.push({
    fieldId: id(10),
    name: "Phone",
    sqlColumn: "phone",
    type: "text",
    required: false,
    unique: false,
  });
  place.files["volunteers/dataset.json"] = JSON.stringify(later);
  place.moments.push(
    place.moment(
      5,
      "volunteers/dataset.json",
      4_000,
      { personAuthorName: "Ice" },
      JSON.stringify(later),
    ),
  );
  await expect(applyCollectionChange(place.api, "w", change)).resolves.toEqual({ kind: "edited" });
  expect(place.actions()).not.toContain("approveMigration");
  expect(place.head().revisionSha256).toBe(base.revisionSha256);
  const reloaded = (await load(place))!;
  expect(reloaded.state).toEqual({ kind: "edited", by: ice, atMs: 4_000 });
  // The rows are still the ones the message asked about, made before it was sent.
  expect(reloaded.rows.map((row) => row.source?.author)).toEqual([claude, claude, ice, claude]);
});

it("applies nothing when records changed after it loaded so that it deletes more than shown", async () => {
  const place = world();
  ask(place);
  const change = (await load(place))!;
  place.recount(13);
  await expect(applyCollectionChange(place.api, "w", change)).resolves.toEqual({
    kind: "deletes-more",
    was: { records: 0, values: 12 },
    now: { records: 0, values: 13 },
  });
  expect(place.actions().slice(-2)).toEqual(["prepareMigration", "discardMigration"]);
  expect(place.head().revisionSha256).toBe(base.revisionSha256);
});

it("refuses to auto-rebase a data-only SQL migration when the Collection revision moved", async () => {
  const place = world();
  place.files["volunteers/dataset.json"] = JSON.stringify(base.definition, null, 2);
  const dataNext = describeDatasetRevision({
    definition: base.definition,
    revision: 4,
    schemaSql,
    operationSource,
  });
  const dataChangeSha = datasetChangeDigest({
    revisionSha256: dataNext.revisionSha256,
    migrationSql,
  });
  const dataProposal = {
    kind: "dohc-collection-change" as const,
    version: 1 as const,
    datasetId: base.datasetId,
    name: base.definition.name,
    datasetPath: "volunteers/dataset.json",
    migrationPath: "volunteers/migrate.sql",
    base: { revision: base.revision, revisionSha256: base.revisionSha256 },
    revisionSha256: dataNext.revisionSha256,
    changeSha256: dataChangeSha,
    files: ["volunteers/migrate.sql"],
    rows: [
      {
        key: "migration",
        kind: "migration" as const,
        file: "volunteers/migrate.sql",
        records: 12,
      },
    ],
    note: null,
  };
  const baseAt5 = describeDatasetRevision({
    definition: base.definition,
    revision: 5,
    schemaSql,
    operationSource,
  });
  place.setHead(baseAt5);
  await expect(
    applyCollectionChange(place.api, "w", { proposal: dataProposal, rows: dataProposal.rows }),
  ).resolves.toEqual({ kind: "edited" });
  expect(place.actions()).not.toContain("approveMigration");
});
