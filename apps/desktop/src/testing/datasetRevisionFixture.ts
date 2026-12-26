import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type { DatasetDefinition, DatasetRevision } from "@dohc/security-contract/dataset";
import type { DatasetSchemaChange } from "@dohc/cli/dataset";
import { createDatasetHandler } from "../ipc/datasetIpc";
import { invalidateDatasetAddresses } from "../workspaces/datasetAddress";
import { generateDatasetSources } from "../workspaces/datasetGenerator";
import { createLocalDatasetHost, type LocalDatasetHost } from "../workspaces/localDatasetHost";
import { unguardedCollections } from "./collectionsHolder";
import { createDatasetFixtureCompiler } from "./datasetFixtureCompiler";
import { openedLocalState } from "./preparedLocalState";
import { sourceCaptureAdapter } from "./sourceCaptureAdapter";

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "People",
  schemaPath: "people/schema.sql",
  operationsPath: "people/operations.js",
  tables: [
    {
      tableId: id(2),
      name: "People",
      sqlName: "people",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: id(4),
          name: "Name",
          sqlColumn: "name",
          type: "text",
          required: true,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: id(5),
      name: "list",
      label: "List",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
    {
      operationId: id(6),
      name: "add",
      label: "Add",
      tableId: id(2),
      kind: "create",
      access: "owner",
      readOnly: false,
      fieldIds: [id(4)],
    },
    {
      operationId: id(7),
      name: "edit",
      label: "Edit",
      tableId: id(2),
      kind: "edit",
      access: "owner",
      readOnly: false,
      fieldIds: [id(4)],
    },
    {
      operationId: id(8),
      name: "submit",
      label: "Submit",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4)],
    },
  ],
};

export function createDatasetRevisionFixture() {
  const compileFixture = createDatasetFixtureCompiler();
  const cleanups: Array<() => Promise<void>> = [];
  async function fixture(
    initial: DatasetDefinition = definition,
    remote = false,
    numberMarks = { group: ",", decimal: "." },
  ) {
    const root = await mkdtemp(join(tmpdir(), "dohc-schema-evolution-"));
    // Workers and exports live in .dohc/local, which an engine open prepares.
    await openedLocalState({ workspaceId: "w", rootPath: root });
    const host = await createLocalDatasetHost({
      holder: unguardedCollections,
      localPersonId: () => "person-local",
      workspaceId: "w",
      workspaceRoot: root,
      capacityBytes: 1024 * 1024,
      compile: compileFixture,
    });
    cleanups.push(async () => {
      await host.close();
      await rm(root, { recursive: true, force: true });
    });
    const files = new Map(Object.entries(generateDatasetSources(initial).files));
    const adapter = sourceCaptureAdapter(files);
    const main = {
      id: "main",
      workspaceId: "w",
      kind: "main",
      name: "Main",
      createdAtMs: 1,
    } as const;
    adapter.getActiveVersion = async () => main;
    adapter.listVersions = async () => [main];
    const datasetPath = posix.join(posix.dirname(initial.schemaPath), "dataset.json");
    const first = await host.prepare({ descriptorPath: datasetPath, adapter });
    const revision = await host.approve({
      preparationId: first.preparationId,
      revisionSha256: first.revision.revisionSha256,
    });
    const workspace = { workspaceId: "w", rootPath: root };
    const signal = new AbortController().signal,
      scope = "window:1";
    let credentialGeneration = 1;
    let alterSources: ((paths: string[]) => void) | undefined;
    const local = remote
      ? ({
          approvedArtifacts() {
            throw new Error("Local store is fenced");
          },
          prepareMigrationCandidate() {
            throw new Error("Local store is fenced");
          },
          approveMigrationCandidate() {
            throw new Error("Local store is fenced");
          },
        } as unknown as LocalDatasetHost)
      : host;
    const policy = { local: !remote, drafts: false };
    const handler = createDatasetHandler({
      numberMarks: () => numberMarks,
      privateHome: () => policy.local,
      hasDrafts: async () => policy.drafts,
      collectionPlace: async () =>
        remote ? { kind: "server", host: "example.com" } : { kind: "here" },
      withMainVersionLock: async (_workspace, work) => work(),
      flushSourceCapture: async () => ({ heldFiles: [], deferredWrites: [] }),
      withWorkspaceOperation: async (_caller, _id, work) => {
        let active = true;
        try {
          return await work({
            workspace,
            signal,
            scope,
            assertCurrent() {
              if (!active) throw new Error("This workspace authority lease was released.");
            },
          });
        } finally {
          active = false;
        }
      },
      currentCredentialGeneration: () => credentialGeneration,
      hostForWorkspace: async () => local,
      ...(remote
        ? {
            dataForWorkspace: async () =>
              ({
                approvedArtifacts: async (datasetId: string) => host.approvedArtifacts(datasetId),
                prepareMigrationCandidate: host.prepareMigrationCandidate,
                approveMigrationCandidate: host.approveMigrationCandidate,
                discardMigrationCandidate: host.discardMigrationCandidate,
                migrationPreviewPage: host.migrationPreviewPage,
              }) as unknown as import("../workspaces/remoteDataset").OwnerDatasetData,
          }
        : {}),
      withAdapter: async (_workspace, work) => work(adapter),
      createSources: async (_workspace, sources) => {
        for (const [path, source] of Object.entries(sources)) {
          if (files.has(path)) throw new Error("Existing source");
          files.set(path, source);
        }
        invalidateDatasetAddresses({ workspaceId: "w" });
        alterSources?.(Object.keys(sources));
      },
    });
    async function prepare(
      change: DatasetSchemaChange,
      current = host.approvedArtifacts(id(1)).revision,
      checkUnused = false,
    ) {
      const result = await handler("owner", {
        action: "prepareSchemaChange",
        ...(checkUnused ? { checkUnused: true } : {}),
        workspaceId: "w",
        datasetPath,
        revision: current.revision,
        revisionSha256: current.revisionSha256,
        change,
      });
      if (result.kind !== "migration-prepared") throw new Error("Expected a review");
      return result;
    }
    return {
      host,
      files,
      datasetPath,
      adapter,
      revision,
      prepare,
      handler,
      root,
      policy,
      tamper(fn: (paths: string[]) => void) {
        alterSources = fn;
      },
      changeCredentials() {
        credentialGeneration++;
      },
    };
  }

  type Setup = Awaited<ReturnType<typeof fixture>>;
  const approve = async (
    setup: Setup,
    review: Awaited<ReturnType<Setup["prepare"]>>,
    guarded = false,
  ) => {
    const result = await setup.handler("owner", {
      action: "approveMigration",
      ...(guarded ? { onlyIfUnused: true } : {}),
      workspaceId: "w",
      preparationId: review.preparationId,
      revisionSha256: review.revision.revisionSha256,
      approvalDigest: review.approvalDigest,
    });
    if (result.kind !== "migrated") throw new Error("Expected migration");
    return result;
  };

  async function cleanup() {
    for (const run of cleanups.splice(0).reverse()) await run();
  }
  return { fixture, approve, cleanup };
}

export const call = (revision: DatasetRevision, operationId: string, input = {}, key = "read") => ({
  datasetId: id(1),
  revision: revision.revision,
  revisionSha256: revision.revisionSha256,
  operationId,
  input,
  idempotencyKey: key,
});
