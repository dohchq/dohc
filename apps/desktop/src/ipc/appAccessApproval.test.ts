import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OwnerAppPublicationResult } from "@dohc/cli/app-publication";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { unguardedCollections } from "../testing/collectionsHolder";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { openedLocalState } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import type { AppApprover } from "../workspaces/appApproval";
import { compileClosedApp } from "../workspaces/closedAppCompiler";
import { generateDatasetSources } from "../workspaces/datasetGenerator";
import { generateDatasetSchemaChange } from "../workspaces/datasetSchemaChanges";
import { createLocalAppStore } from "../workspaces/localAppStore";
import { localDatasetAppStorage } from "../workspaces/localDatasetApps";
import { STORE_PATH } from "../workspaces/localDatasetFolders";
import { createLocalDatasetHost, type LocalDatasetHost } from "../workspaces/localDatasetHost";
import { prepareLocalAppPublication } from "../workspaces/ownerAppPublication";
import { createLocalOwnerAppPublicationHandler } from "./localOwnerAppPublication";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
const compile = createDatasetFixtureCompiler();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const LIST = id(11);
const LIST_ALL = id(12);
const field = (n: number, name: string, sqlColumn: string) => ({
  fieldId: id(n),
  name,
  sqlColumn,
  type: "text" as const,
  required: n < 5,
  unique: n === 3,
});
const read = (operationId: string, name: string, fields: number[]) => ({
  operationId,
  name,
  label: name,
  tableId: id(2),
  kind: "read" as const,
  access: "helper" as const,
  readOnly: true,
  fieldIds: fields.map(id),
});
const costs = (n = 1, name = "Trip costs", folder = "costs"): DatasetDefinition => ({
  formatVersion: 1,
  datasetId: id(n),
  name,
  schemaPath: `${folder}/schema.sql`,
  operationsPath: `${folder}/operations.js`,
  tables: [
    {
      tableId: id(2),
      name: "Costs",
      sqlName: "costs",
      primaryKey: "id",
      fields: [field(3, "ID", "id"), field(4, "What", "what"), field(5, "Private note", "note")],
    },
  ],
  operations: [
    read(LIST, "listCosts", [3, 4]),
    read(LIST_ALL, "listAll", [3, 4, 5]),
    // Generated rules add a new field to the owner's own actions.
    { ...read(id(13), "ownerList", [3, 4]), access: "owner" },
  ],
});

const agent = { kind: "agent", label: "Scout", labelSource: "agent-declared" } as const;
type Request = Parameters<ReturnType<typeof createLocalOwnerAppPublicationHandler>>[0];

const hosts: LocalDatasetHost[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function home() {
  const rootPath = await mkdtemp(join(tmpdir(), "dohc-app-access-"));
  roots.push(rootPath);
  await openedLocalState({ workspaceId: "w", rootPath });
  const host = await createLocalDatasetHost({
    holder: unguardedCollections,
    localPersonId: () => "person-local",
    workspaceId: "w",
    workspaceRoot: rootPath,
    capacityBytes: 4 * 1024 * 1024,
    compile,
  });
  hosts.push(host);
  const files = new Map<string, string>();
  const createList = async (definition: DatasetDefinition) => {
    const generated = generateDatasetSources(definition);
    for (const [path, source] of Object.entries(generated.files)) files.set(path, source);
    const descriptorPath = Object.keys(generated.files).find((path) =>
      path.endsWith("/dataset.json"),
    )!;
    const prepared = await host.prepare({ descriptorPath, adapter: sourceCaptureAdapter(files) });
    return host.approve({
      preparationId: prepared.preparationId,
      revisionSha256: prepared.revision.revisionSha256,
    });
  };
  await createList(costs());
  // A new one for each use, as file changes make the engine's adapter read the lists' addresses again.
  const adapter = () => {
    const source = sourceCaptureAdapter(files);
    return Object.assign(source, {
      getActiveVersion: async () => null,
      listVersions: async () => [{ id: "main" }, { id: "draft" }],
    }) as unknown as VersionedLiveAdapter;
  };
  const operation = {
    workspace: { workspaceId: "w", rootPath },
    signal: new AbortController().signal,
    assertCurrent() {},
  };
  const handler = createLocalOwnerAppPublicationHandler({
    datasetForWorkspace: async () => host,
    approvedArtifacts: async (_workspace, datasetId) => host.approvedArtifacts(datasetId),
    listRules: async () => ({
      current: async (datasetId) => host.approvedArtifacts(datasetId),
      saved: async (datasetId, revisionSha256) =>
        host.historyRevision({ datasetId, revisionSha256 }),
    }),
    flushCapture: async () => ({ deferredWrites: [] }),
    withAdapter: async (_workspace, work) => work(adapter()),
    compile: compileClosedApp,
  });
  let edits = 0;
  /** Saves the app's source, asking for these actions of each list. Null asks for no data. */
  const save = (operationIds: string[] | null, more: object = {}) => {
    files.set("app/index.js", `document.title = "v${++edits}";`);
    files.set(
      "app/app.publish.json",
      JSON.stringify({
        entryPath: "index.js",
        inputs: ["index.js"],
        packageMap: {},
        ...(operationIds
          ? { dataset: { kind: "dataset", datasetPath: "costs/dataset.json", operationIds } }
          : {}),
        ...more,
      }),
    );
  };
  const caller = (window: boolean, attribution: typeof agent | null) => {
    const call = (input: Request) =>
      handler(input, window ? "window" : "cli", operation, attribution, window);
    return {
      call,
      prepare: async (input: object = {}) => {
        const result = await call({
          action: "prepareLocal",
          workspaceId: "w",
          appRoot: "app",
          ...input,
        } as Request);
        if (result?.kind !== "prepared")
          throw new Error(`Expected preparation, got ${result?.kind}`);
        return result;
      },
      approve: (prepared: Extract<OwnerAppPublicationResult, { kind: "prepared" }>) =>
        call({
          action: "approve",
          workspaceId: "w",
          approvalId: prepared.approvalId,
          candidateDigest: prepared.candidateDigest,
        }),
    };
  };
  const person = caller(true, null);
  const scout = caller(false, agent);
  /** The person's own terminal, which main can't tell from an agent's. */
  const terminal = caller(false, null);
  const open = async (by: typeof person, input?: object) => by.approve(await by.prepare(input));
  const check = async () => {
    const result = await person.call({ action: "checkLocal", workspaceId: "w", appRoot: "app" });
    if (result?.kind !== "localChecked") throw new Error("Expected a check.");
    return result;
  };
  /** What the active approval lets the app run, and who gave it that. */
  const active = async () => {
    const { approval } = await check();
    return (
      approval && {
        runs:
          "datasetCapability" in approval
            ? approval.datasetCapability.operations.map(({ name }) => name)
            : [],
        by: approval.accessApproval?.by,
        publicationId: approval.publicationId,
        authorityRevision: approval.authorityRevision,
      }
    );
  };
  const withdraw = async () => {
    const { publicationId, authorityRevision } = (await active())!;
    await host.apps.withdraw(publicationId, authorityRevision);
  };
  const changeRules = async (
    change: Parameters<typeof generateDatasetSchemaChange>[0]["change"],
  ) => {
    const now = host.approvedArtifacts(id(1));
    const next = generateDatasetSchemaChange({ ...now, change });
    const revision = describeDatasetRevision({
      definition: next.definition,
      revision: now.revision.revision + 1,
      schemaSql: next.schemaSql,
      operationSource: next.operationSource,
    });
    const candidate = await host.prepareMigrationCandidate({
      workspaceId: "w",
      revision,
      expected: now.cursor,
      schemaSql: next.schemaSql,
      operationSource: next.operationSource,
      migrationSql: next.migrationSql,
    });
    await host.approveMigrationCandidate({
      workspaceId: "w",
      datasetId: id(1),
      candidateId: candidate.candidateId,
      checkpointSha256: candidate.checkpointSha256,
    });
  };
  return {
    host,
    handler,
    operation,
    files,
    createList,
    save,
    person,
    scout,
    terminal,
    open,
    check,
    active,
    withdraw,
    changeRules,
  };
}

const prepareSource = (h: Awaited<ReturnType<typeof home>>) =>
  prepareLocalAppPublication(
    { workspaceId: "w", appRoot: "app", versionId: "main" },
    {
      adapter: sourceCaptureAdapter(h.files),
      compile: compileClosedApp,
      signal: h.operation.signal,
      assertCurrent() {},
      deferredWrites: [],
      resolveDatasetRevision: async () => h.host.approvedArtifacts(id(1)).revision,
    },
  );

describe("who may widen what an app reaches", () => {
  it("keeps the active access when an agent widens an app, is refused, and puts it back", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    const given = await h.active();
    expect(given).toMatchObject({ runs: ["listCosts"], by: "person" });

    h.save([LIST, LIST_ALL]);
    for (const by of [h.scout, h.terminal]) {
      const refusal = h.open(by);
      await expect(refusal).rejects.toThrow('This app asks to run "listAll" in Trip costs');
      await expect(refusal).rejects.toThrow("waiting for a person to approve it in dohc");
    }
    // The wider source waits, apart from what the app may use.
    expect(await h.active()).toEqual(given);
    expect(await h.check()).toMatchObject({ review: "changed" });

    h.save([LIST]);
    expect(await h.active()).toEqual(given);
    await h.open(h.scout);
    expect(await h.active()).toMatchObject({ runs: ["listCosts"], by: "person" });

    h.save([LIST, LIST_ALL]);
    await h.open(h.person);
    expect(await h.active()).toMatchObject({ runs: ["listCosts", "listAll"], by: "person" });
  });

  it("lets an agent narrow an app, which then can't widen again", async () => {
    const h = await home();
    h.save([LIST, LIST_ALL]);
    await h.open(h.person);
    h.save([LIST]);
    await h.open(h.scout);
    expect(await h.active()).toMatchObject({ runs: ["listCosts"], by: "person" });
    h.save([LIST, LIST_ALL]);
    await expect(h.open(h.scout)).rejects.toThrow("listAll");
  });

  it("says what an approval from before dohc kept this shows, and keeps it as the limit", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    const forget = (by: object | null) => {
      const db = new DatabaseSync(join(h.operation.workspace.rootPath, STORE_PATH));
      db.prepare(
        "UPDATE local_app_approval_provenance SET provenance=json_set(json_remove(provenance,'$.access'),'$.agent',json(?))",
      ).run(JSON.stringify(by));
      db.close();
    };
    forget(null);
    expect(await h.active()).toMatchObject({ by: "unknown" });
    forget(agent);
    expect(await h.active()).toMatchObject({ by: "agent" });
    h.save([LIST]);
    await h.open(h.terminal);
    expect(await h.active()).toMatchObject({ by: "agent" });
    h.save([LIST, LIST_ALL]);
    await expect(h.open(h.scout)).rejects.toThrow("listAll");
  });

  it("leaves a new app that uses data to a person, and opens one that uses none", async () => {
    const h = await home();
    h.save([LIST]);
    await expect(h.open(h.scout)).rejects.toThrow("use Trip costs, which no one has approved yet");
    expect(await h.active()).toBeNull();
    h.save(null);
    await h.open(h.scout);
    expect(await h.active()).toMatchObject({ runs: [], by: "agent" });
    // The person approving the same build takes the access on.
    await h.open(h.person);
    expect(await h.active()).toMatchObject({ runs: [], by: "person" });
  });

  it("counts sign-in as access", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    h.save([LIST], { signIn: true });
    await expect(h.open(h.scout)).rejects.toThrow("let visitors sign in");
  });

  it("keeps an approval a person removed removed, before and after an agent prepared the app", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    const prepared = await h.scout.prepare();
    h.save([LIST]);
    await h.withdraw();
    await expect(h.scout.approve(prepared)).rejects.toThrow("approval was removed");
    await expect(h.open(h.scout)).rejects.toThrow("Only a person can approve it again");
    // Even with nothing left to use.
    h.save(null);
    await expect(h.open(h.scout)).rejects.toThrow("approval was removed");
    expect(await h.active()).toBeNull();
    await h.open(h.person);
    expect(await h.active()).toMatchObject({ by: "person" });
  });

  it("compares with the approval as it is when the commit runs, not when the app was prepared", async () => {
    const h = await home();
    h.save([LIST, LIST_ALL]);
    await h.open(h.person);
    h.save([LIST, LIST_ALL]);
    const wide = await h.scout.prepare();
    h.save([LIST]);
    await h.open(h.person);
    await expect(h.scout.approve(wide)).rejects.toThrow("listAll");
    expect(await h.active()).toMatchObject({ runs: ["listCosts"] });
  });

  it("restores an earlier version within the access, and points a wider one to Earlier versions", async () => {
    const h = await home();
    h.save([LIST, LIST_ALL]);
    await h.open(h.person);
    h.save([LIST]);
    await h.open(h.person);
    h.save([LIST]);
    await h.open(h.person);
    const history = (await h.check()).history!;
    expect(history).toHaveLength(2);
    const restore = async (by: typeof h.person, publicationId: string) => {
      const prepared = await by.call({
        action: "reviewReactivation",
        workspaceId: "w",
        publicationId,
      });
      if (prepared?.kind !== "prepared") throw new Error("Expected preparation.");
      return by.approve(prepared);
    };
    const refusal = restore(h.scout, history[1]!.publicationId);
    await expect(refusal).rejects.toThrow("open the app's Earlier versions and choose Review");
    await expect(refusal).rejects.not.toThrow("App access");
    await restore(h.scout, history[0]!.publicationId);
    expect(await h.active()).toMatchObject({ runs: ["listCosts"], by: "person" });
  });

  it("holds a version's preview to Main's approval, unless a person opens it", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    await h.open(h.scout, { versionId: "draft" });
    h.save([LIST, LIST_ALL]);
    const refusal = h.open(h.scout, { versionId: "draft" });
    await expect(refusal).rejects.toThrow("Merge this version into Main first");
    await h.open(h.person, { versionId: "draft" });
    // A wider preview a person opened gives an agent nothing more.
    h.save([LIST, LIST_ALL]);
    await expect(h.open(h.scout, { versionId: "draft" })).rejects.toThrow("Merge this version");
    await h.withdraw();
    h.save([LIST]);
    await expect(h.open(h.scout, { versionId: "draft" })).rejects.toThrow("approval was removed");
  });

  it("opens a Room's new app on the list its run made, and nothing else", async () => {
    const h = await home();
    const { revision } = h.host.approvedArtifacts(id(1));
    const room = (created: Array<[string, string]>) => ({
      runId: "run",
      created: new Map(created),
      check() {},
    });
    const openIn = async (build: ReturnType<typeof room>) => {
      const call = (input: Request) =>
        h.handler(input, "room:run", h.operation, agent, false, build);
      const prepared = await call({ action: "prepareLocal", workspaceId: "w", appRoot: "app" });
      if (prepared?.kind !== "prepared") throw new Error("Expected preparation.");
      return call({
        action: "approve",
        workspaceId: "w",
        approvalId: prepared.approvalId,
        candidateDigest: prepared.candidateDigest,
      });
    };
    h.save([LIST]);
    await expect(openIn(room([]))).rejects.toThrow("owner can allow");
    const made = room([[id(1), revision.revisionSha256]]);
    await openIn(made);
    expect(await h.active()).toMatchObject({ runs: ["listCosts"], by: "agent" });
    // It opens a new app once. After that the app has an approval to stay within.
    h.save([LIST, LIST_ALL]);
    await expect(openIn(made)).rejects.toThrow("owner can allow");
    await h.withdraw();
    await expect(openIn(made)).rejects.toThrow("owner can allow");
  });

  it("holds a Room to its lists in the store too, for an app never approved here", async () => {
    const h = await home();
    h.save([LIST]);
    const prepared = await prepareSource(h);
    const { revisionSha256 } = h.host.approvedArtifacts(id(1)).revision;
    const activate = (created: Array<[string, string]>) =>
      h.host.apps.activate(prepared, h.operation.signal, { agent, roomLists: new Map(created) });
    await expect(activate([])).rejects.toThrow("owner can allow");
    await expect(activate([[id(1), "0".repeat(64)]])).rejects.toThrow("owner can allow");
    await activate([[id(1), revisionSha256]]);
    expect(await h.active()).toMatchObject({ runs: ["listCosts"], by: "agent" });
  });

  it("reads the approval again inside the commit", async () => {
    const h = await home();
    h.save([LIST]);
    const first = await prepareSource(h);
    h.save([LIST]);
    const update = await prepareSource(h);
    const db = new DatabaseSync(":memory:");
    const store = createLocalAppStore({
      db,
      sources: [localDatasetAppStorage(db)],
      assertCurrent() {},
      transaction: (work) => work(),
      charge() {},
    });
    const activate = (prepared: typeof first, by: AppApprover, before = () => {}) =>
      store.activate(
        {
          kind: "dataset",
          resourceId: id(1),
          publicationId: prepared.candidate.sourceRevision,
          prepared,
          by,
        },
        h.operation.signal,
        (_previous, _displaced, commit) => {
          before();
          commit();
        },
      );
    const given = activate(first, { window: true });
    // The approval ends once the first check has passed.
    const end = () =>
      void store.withdraw(given.publicationId, given.authorityRevision, (_row, commit) => commit());
    expect(() => activate(update, { agent }, end)).toThrow("approval was removed");
    expect(store.approval("app").active).toBeNull();
    db.close();
  });
});

describe("when a list's rules change", () => {
  const addField = {
    kind: "addField" as const,
    tableId: id(2),
    field: { name: "Paid by", type: "text" as const, required: false, unique: false },
  };

  it("offers the same source for approval again, and takes an update whose actions gained nothing", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    expect(await h.check()).not.toHaveProperty("rulesChanged");
    await h.changeRules(addField);
    expect(await h.check()).toMatchObject({ review: "approved", rulesChanged: true });
    // The app keeps working meanwhile, and the same source prepares against the new rules.
    expect((await h.check()).approval).toMatchObject({ active: true });
    await h.open(h.scout);
    expect(await h.active()).toMatchObject({ runs: ["listCosts"], by: "person" });
    expect(await h.check()).not.toHaveProperty("rulesChanged");
  });

  it("waits for a person when an action the app uses gained a field", async () => {
    const h = await home();
    h.save([id(13)]);
    await h.open(h.person);
    await h.changeRules(addField);
    await expect(h.open(h.scout)).rejects.toThrow("use the changed rules of Trip costs");
    await h.open(h.person);
    expect(await h.check()).not.toHaveProperty("rulesChanged");
  });
});

describe("a staged review", () => {
  it("changes nothing for an agent when it creates a list or asks for more, and works for a person", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    const guests = generateDatasetSources(costs(21, "Guests", "guests"));
    for (const [path, source] of Object.entries(guests.files)) h.files.set(path, source);
    h.save(null, {
      datasets: {
        costs: { kind: "dataset", datasetPath: "costs/dataset.json", operationIds: [LIST] },
        guests: { kind: "dataset", datasetPath: "guests/dataset.json", operationIds: [LIST] },
      },
    });
    const staged = await h.scout.call({ action: "stage", workspaceId: "w", appRoot: "app" });
    if (staged?.kind !== "staged") throw new Error("Expected a staged review.");
    const approve = (by: typeof h.person) =>
      by.call({
        action: "approveStaged",
        workspaceId: "w",
        stageId: staged.stage.stageId,
        reviewDigest: staged.stage.reviewDigest,
      });
    await expect(approve(h.scout)).rejects.toThrow("use Guests");
    expect(() => h.host.approvedArtifacts(id(21))).toThrow("not set up yet");
    expect(await h.active()).toMatchObject({ runs: ["listCosts"] });
    await expect(approve(h.person)).resolves.toMatchObject({ kind: "stagedApproved" });
  });
});
