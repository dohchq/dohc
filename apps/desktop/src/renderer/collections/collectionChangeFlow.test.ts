import { expect, it } from "vitest";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import {
  datasetChangeDigest,
  describeDatasetRevision,
} from "@dohc/security-contract/dataset-artifacts";
import {
  applyCollectionChange,
  collectionChangeDigest,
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

it("computes the digest the server checks", async () => {
  const next = describeDatasetRevision({
    definition: asked,
    revision: 4,
    schemaSql,
    operationSource,
  });
  await expect(
    collectionChangeDigest({
      definition: asked,
      revision: 4,
      schemaSql,
      operationSource,
      migrationSql,
    }),
  ).resolves.toBe(datasetChangeDigest({ revisionSha256: next.revisionSha256, migrationSql }));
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

it("finds a change that landed without its confirmation already applied, and prepares nothing again", async () => {
  const place = world();
  ask(place);
  const change = (await load(place))!;
  place.control.unconfirmed = true;
  await expect(applyCollectionChange(place.api, "w", change)).rejects.toThrow(
    "The server did not confirm this Collection change.",
  );
  expect(place.head().revisionSha256).toBe(change.proposal.revisionSha256);
  const before = place.actions().length;
  await expect(applyCollectionChange(place.api, "w", change)).resolves.toEqual({
    kind: "applied",
    proposal: change.proposal,
  });
  expect(place.actions().slice(before)).toEqual(["describe"]);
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

it("still applies an unchanged proposal when the Collection moved to an equivalent revision number, reconciles lost confirmation, and rejects a mutated base", async () => {
  const place = world();
  ask(place);
  const change = (await load(place))!;
  // Mutated base (different operationSource at rev 5) must be rejected so intervening edits are never overwritten.
  const mutatedBase = describeDatasetRevision({
    definition: base.definition,
    revision: 5,
    schemaSql,
    operationSource: `${operationSource}\n// security fix`,
  });
  place.setHead(mutatedBase);
  await expect(applyCollectionChange(place.api, "w", change)).resolves.toEqual({ kind: "edited" });

  // Equivalent base at rev 5 (e.g. edit + undo) succeeds; if confirmation is lost, retry reconciles without re-approving.
  const baseAt5 = describeDatasetRevision({
    definition: base.definition,
    revision: 5,
    schemaSql,
    operationSource,
  });
  place.setHead(baseAt5);
  place.control.unconfirmed = true;
  await expect(applyCollectionChange(place.api, "w", change)).rejects.toThrow(
    "The server did not confirm this Collection change.",
  );
  const beforeRetry = place.actions().length;
  const reconciled = await applyCollectionChange(place.api, "w", change);
  expect(reconciled.kind).toBe("applied");
  if (reconciled.kind === "applied") {
    expect(reconciled.proposal.base.revision).toBe(5);
    expect(place.head().revisionSha256).toBe(reconciled.proposal.revisionSha256);
  }
  expect(place.actions().slice(beforeRetry)).toEqual(["describe"]);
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
