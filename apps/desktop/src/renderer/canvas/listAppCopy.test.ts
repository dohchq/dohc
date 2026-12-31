import assert from "node:assert/strict";
import { it } from "vitest";
import {
  describeApprovedDataset,
  parseAppDatasetReference,
  resolveAppDatasetReferenceBinding,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import {
  displayAppDatasetCapability,
  resolveAppDatasetCapability,
} from "@dohc/security-contract/dataset-authorization";
import { nameAppDatasetCall } from "@dohc/security-contract/dataset-call";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "@dohc/security-contract/dataset-schema";
import { datasetDefinitionFromDrafts } from "../collections/datasetDefinitionFromDrafts";
import { copyListApp, listAppChoices } from "./listAppCopy";

// Use independently created desktop lists, including the different field and operation IDs.
function list(name: string) {
  const definition = datasetDefinitionFromDrafts({
    name,
    schemaPath: name + "/schema.sql",
    operationsPath: name + "/operations.js",
    fields: [{ name: "Name", type: "text", required: false, unique: false }],
  });
  const revision = describeDatasetRevision({
    definition,
    revision: 1,
    schemaSql: generateDatasetSchema(definition),
    operationSource: generateDatasetOperations(definition),
  });
  const description = {
    ...describeApprovedDataset(revision, definition.operations, { owner: true }),
    datasetPath: name + "/dataset.json",
  };
  return { revision, description };
}

function capability(dataset: unknown, revision: DatasetRevision) {
  const binding = resolveAppDatasetReferenceBinding(
    parseAppDatasetReference(dataset),
    revision.datasetId,
    revision,
  );
  return displayAppDatasetCapability(
    resolveAppDatasetCapability(binding, revision),
    revision,
    true,
  );
}

function setup() {
  const from = list("Weekdays");
  const to = list("Weekends");
  const source = {
    version: 7,
    entryPath: "src/index.tsx",
    dataset: {
      kind: "dataset",
      fieldNames: true,
      operations: ["records.list", "records.edit"],
      datasetPath: from.description.datasetPath,
    },
  };
  const state = {
    sourceRevision: "approved",
    sourcePaths: ["tool/app.publish.json", "tool/src/index.tsx"],
    generated: true,
    inspectOriginal: false,
    folderUsed: false,
    stopAfterFirstWrite: false,
    current: to.description,
  };
  const files = new Map<string, string>();
  const controller = new AbortController();
  const { signal } = controller;
  const api = {
    async readWorkspaceText({ relativePath, expectedVersionId }: Record<string, string>) {
      assert.equal(expectedVersionId, "main");
      return { text: relativePath.endsWith(".json") ? JSON.stringify(source) : "original code" };
    },
    async createWorkspaceFolder({
      relativePath,
      exclusive,
      expectedVersionId,
    }: {
      relativePath: string;
      exclusive: boolean;
      expectedVersionId: string;
    }) {
      assert.equal(exclusive, true);
      assert.equal(expectedVersionId, "main");
      assert.notEqual(relativePath, "tool");
      return { path: relativePath };
    },
    async createWorkspaceFile(write: Record<string, unknown>) {
      assert.equal(write.exclusive, true);
      assert.equal(write.expectedVersionId, "main");
      files.set(String(write.relativePath), String(write.initialText));
      if (state.stopAfterFirstWrite) controller.abort();
      return { path: write.relativePath };
    },
    async publishOwnerApp({ appRoot, action, versionId, opening }: Record<string, string>) {
      assert.equal(versionId, "main");
      if (action === "listLocal")
        return { kind: "localListed", publications: state.folderUsed ? [{}] : [] };
      const original = capability(source.dataset, from.revision);
      if (action === "checkLocal")
        return {
          kind: "localChecked",
          review: "approved",
          approval: { versionId, active: true, datasetCapability: original },
          source: { sourcePaths: state.sourcePaths, sourceRevision: state.sourceRevision },
        };
      assert.equal(action, "prepareLocal");
      assert.equal(opening, "inspect");
      const path = appRoot + "/app.publish.json";
      assert.equal([...files.keys()].at(-1), path);
      const copy = capability(JSON.parse(files.get(path)!).dataset, to.revision);
      return { kind: "openingAccess", capabilities: [state.inspectOriginal ? original : copy] };
    },
    async dataset(request: Record<string, string>) {
      assert.equal(request.expectedDatasetId, to.revision.datasetId);
      assert.equal(request.datasetPath, to.description.datasetPath);
      if (request.action === "historyRevision")
        return {
          kind: "history-revision",
          generatedSources: state.generated,
          revision: to.revision,
        };
      assert.equal(request.action, "describe");
      return { kind: "description", dataset: state.current };
    },
  } as unknown as Parameters<typeof listAppChoices>[0];
  const choices = (others = [to.description]) =>
    listAppChoices(api, "home", "tool", [from.description, ...others], signal);
  const copy = async () => copyListApp(api, await choices(), to.description, "Draw", signal);
  return { api, choices, copy, controller, files, from, source, state, to };
}

it("lets a fresh approval review new rules, even when the original manifest pinned its own rules", async () => {
  const { copy, files, from, source, to } = setup();
  Object.assign(source.dataset, { revision: 1, revisionSha256: from.revision.revisionSha256 });
  const { root } = await copy();
  const { dataset } = JSON.parse(files.get(root + "/app.publish.json")!);
  const next = describeDatasetRevision({
    definition: to.revision.definition,
    revision: 2,
    schemaSql: generateDatasetSchema(to.revision.definition),
    operationSource: generateDatasetOperations(to.revision.definition),
  });
  assert.equal(capability(dataset, next).revision, 2);
});

it("accepts folder-relative inputs in approved entry and package paths", async () => {
  const { copy, source } = setup();
  source.entryPath = "./src/index.tsx";
  Object.assign(source, { packageMap: { ticket: "./src/index.tsx" } });
  await copy();
});

it("binds the new list and resolves the same edit to its own field", async () => {
  const { copy, files, from, source, to } = setup();
  const { root } = await copy();
  assert.deepEqual(
    [...files.keys()],
    ["src/index.tsx", "dohc.json", "app.publish.json"].map((path) => root + "/" + path),
  );
  assert.equal(files.get(root + "/src/index.tsx"), "original code");
  const manifest = JSON.parse(files.get(root + "/app.publish.json")!);
  assert.deepEqual(manifest, {
    ...source,
    inputs: [source.entryPath],
    dataset: {
      ...source.dataset,
      datasetPath: to.description.datasetPath,
    },
  });
  assert.notEqual(manifest.dataset.datasetPath, from.description.datasetPath);
  const cap = capability(manifest.dataset, to.revision);
  const call = nameAppDatasetCall(
    to.revision.definition,
    cap,
    cap.operations.find((op) => op.name === "records.edit")!.operationId,
    { values: { Name: "North" } },
    { kind: "owner" },
  );
  assert("input" in call);
  assert.deepEqual(call.input, {
    values: { [to.description.tables[0]!.fields[1]!.fieldId]: "North" },
  });
});

it("excludes lookalikes, retired lists, mounted shares and broader edits", async () => {
  const { choices, to } = setup();
  const wrongType = list("Dates").description;
  wrongType.tables[0]!.fields[1]!.type = "date";
  const wider = list("Wider").description;
  const edit = wider.operations.find((op) => op.kind === "edit")!;
  edit.fieldIds.push(wider.tables[0]!.fields[0]!.fieldId);
  const plan = await choices([
    { ...list("Other").description, datasetPath: "shared-with-me/a/dataset.json" },
    { ...list("Gone").description, archived: true },
    wrongType,
    wider,
    to.description,
  ]);
  assert.deepEqual(plan.choices, [to.description]);
});

it("rejects changed sources or rules, custom operations and outside inputs", async () => {
  const { api, choices, controller, files, from, state, to } = setup();
  const plan = await choices();
  const copy = () => copyListApp(api, plan, to.description, "Draw", controller.signal);
  state.generated = false;
  await assert.rejects(copy, /generated by dohc/);
  state.generated = true;
  state.current = from.description;
  await assert.rejects(copy, /changed/);
  state.current = { ...to.description, datasetPath: "Renamed/dataset.json" };
  await assert.rejects(copy, /changed/);
  state.current = to.description;
  state.sourceRevision = "different";
  await assert.rejects(copy, /changed/);
  state.sourcePaths.push("other/helper.ts");
  await assert.rejects(choices, /outside/);
  assert.equal(files.size, 0);
});

it("refuses old approvals and leaves an interrupted copy without a manifest", async () => {
  const { copy, files, state } = setup();
  state.folderUsed = true;
  await assert.rejects(copy, /used before/);
  assert.equal(files.size, 0);
  state.folderUsed = false;
  state.stopAfterFirstWrite = true;
  await assert.rejects(copy, /Couldn’t verify the copy/);
  assert.equal(files.size, 1);
  assert.match([...files.keys()][0]!, /\/src\/index\.tsx$/);
});

it("never hands off a retired request or a copy resolved to the original list", async () => {
  const { choices, api, controller, files, state, to } = setup();
  const plan = await choices();
  const copy = () => copyListApp(api, plan, to.description, "Draw", controller.signal);
  state.inspectOriginal = true;
  await assert.rejects(copy, /Couldn’t verify the copy/);
  const before = files.size;
  controller.abort();
  await assert.rejects(copy, { name: "AbortError" });
  assert.equal(files.size, before);
});
