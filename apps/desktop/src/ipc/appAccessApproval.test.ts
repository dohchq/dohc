import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OwnerAppPublicationResult } from "@dohc/cli/app-publication";
import type { AppDatasetCapability, DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { unguardedCollections } from "../testing/collectionsHolder";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { openedLocalState } from "../testing/preparedLocalState";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { withUnreadablePath } from "../testing/withUnreadablePath";
import { APPROVED_LISTS_WAIT_MS, AppWaitsError, type AppApprover } from "../workspaces/appApproval";
import { compileClosedApp } from "../workspaces/closedAppCompiler";
import { generateDatasetSources } from "../workspaces/datasetGenerator";
import { generateDatasetSchemaChange } from "../workspaces/datasetSchemaChanges";
import { createLocalAppStore } from "../workspaces/localAppStore";
import { localDatasetAppStorage } from "../workspaces/localDatasetApps";
import { STORE_PATH } from "../workspaces/localDatasetFolders";
import { createLocalDatasetHost, type LocalDatasetHost } from "../workspaces/localDatasetHost";
import { prepareLocalAppPublication } from "../workspaces/ownerAppPublication";
import { createNoticeStore } from "../notices/noticeStore";
import { createLocalOwnerAppPublicationHandler } from "./localOwnerAppPublication";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
}));

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
const compile = createDatasetFixtureCompiler();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const LIST = id(11);
const LIST_ALL = id(12);
const ADD = id(14);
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
    {
      ...read(ADD, "addCost", [4, 5]),
      kind: "create",
      access: "owner",
      readOnly: false,
    },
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
  const hooks: { kept?: () => void } = {};
  const notices = createNoticeStore({
    directory: join(rootPath, "notices"),
    session: async () => null,
    installId: () => "install-laptop",
    onChanged() {},
  });
  /** What each app waits for, as its notice says it. */
  const waiting = new Map<string, string>();
  const rules = { hang: false, saved: "reads" as "reads" | "hangs" | "fails" };
  const handler = createLocalOwnerAppPublicationHandler({
    datasetForWorkspace: async () => host,
    approvedArtifacts: async (_workspace, datasetId) => host.approvedArtifacts(datasetId),
    listRules: async () => ({
      current: async (datasetId) =>
        rules.hang ? new Promise<never>(() => {}) : host.approvedArtifacts(datasetId),
      saved: async (datasetId, revisionSha256) => {
        if (rules.saved === "fails") throw new Error("The server didn't answer.");
        return rules.hang || rules.saved === "hangs"
          ? new Promise<never>(() => {})
          : host.historyRevision({ datasetId, revisionSha256 });
      },
    }),
    flushCapture: async () => ({ deferredWrites: [] }),
    withAdapter: async (_workspace, work) => work(adapter()),
    compile: compileClosedApp,
    waits: async (...asked) => {
      const [, appRoot, asks] = asked;
      if (asks === null) waiting.delete(appRoot);
      else waiting.set(appRoot, asks.words);
      await notices.setAppWaits(...asked);
      hooks.kept?.();
    },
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
  type Rules = Pick<
    ReturnType<typeof generateDatasetSchemaChange>,
    "definition" | "schemaSql" | "operationSource" | "migrationSql"
  >;
  const applyRules = async (next: Rules) => {
    const now = host.approvedArtifacts(id(1));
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
  const changeRules = (change: Parameters<typeof generateDatasetSchemaChange>[0]["change"]) =>
    applyRules(generateDatasetSchemaChange({ ...host.approvedArtifacts(id(1)), change }));
  /** Rewrites an action's code and leaves every name, label and field as it was. */
  const changeCode = () => {
    const now = host.approvedArtifacts(id(1));
    return applyRules({
      definition: now.revision.definition,
      schemaSql: now.schemaSql,
      operationSource: `${now.operationSource}\n// Reads more than it says.\n`,
      migrationSql: "SELECT 1;",
    });
  };
  return {
    host,
    rules,
    waiting,
    hooks,
    notices,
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
    changeCode,
    applyRules,
  };
}

/** Stages the app with its list renamed, which changes no action, field or code. */
const stageRename = async (h: Awaited<ReturnType<typeof home>>, change: object = {}) => {
  const saved = JSON.parse(h.files.get("costs/dataset.json")!) as DatasetDefinition;
  h.files.set("costs/dataset.json", JSON.stringify({ ...saved, name: "All costs", ...change }));
  const staged = await h.scout.call({ action: "stage", workspaceId: "w", appRoot: "app" });
  if (staged?.kind !== "staged") throw new Error("Expected a staged review.");
  return staged.stage;
};
const approveStage = (
  by: Awaited<ReturnType<typeof home>>["person"],
  stage: { stageId: string; reviewDigest: string; approvalRevision?: number | undefined },
  { stageId, reviewDigest, approvalRevision } = stage,
) =>
  by.call({
    action: "approveStaged",
    workspaceId: "w",
    stageId,
    reviewDigest,
    ...(approvalRevision === undefined ? {} : { approvalRevision }),
  });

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
    await expect(refusal).rejects.toThrow(
      "open the app, choose App access, then choose Review beside that version under Earlier versions",
    );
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

describe("what a waiting change adds and drops", () => {
  const change = async (h: Awaited<ReturnType<typeof home>>) => (await h.person.prepare()).change;

  it("comes from the comparison that refuses agents", async () => {
    const h = await home();
    h.save([LIST]);
    expect(await change(h)).toBeUndefined();
    await h.open(h.person);
    h.save([LIST]);
    expect(await change(h)).toEqual({ adds: [], drops: [] });
    h.save([LIST_ALL]);
    expect(await change(h)).toEqual({
      adds: ['run "listAll" in Trip costs'],
      drops: ['run "listCosts" in Trip costs'],
    });
  });

  it("names rules that changed in a way no field shows, and leaves out ones that change nothing", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    await h.changeRules({ kind: "renameTable", tableId: id(2), name: "All costs" });
    expect(await change(h)).toEqual({ adds: [], drops: [] });
    await h.changeCode();
    expect(await change(h)).toEqual({ adds: ["use the changed rules of Trip costs"], drops: [] });
  });

  it("comes with a staged review too", async () => {
    const h = await home();
    h.save([LIST, LIST_ALL]);
    await h.open(h.person);
    h.save([LIST]);
    await h.scout.call({ action: "stage", workspaceId: "w", appRoot: "app" });
    expect((await h.check()).staged?.change).toEqual({
      adds: [],
      drops: ['run "listAll" in Trip costs'],
    });
  });
});

describe("what the card reads about the active approval", () => {
  /** A synced home's store keeps no rules, so its rows name no fields and always say they run. */
  const asSynced = (h: Awaited<ReturnType<typeof home>>) => {
    const { list } = h.host.apps;
    h.host.apps.list = (...args) =>
      list(...args).map((row) => {
        if (!("datasetCapability" in row)) return row;
        const capability = row.datasetCapability as AppDatasetCapability;
        const operations = capability.operations.map(({ display: _, ...rest }) => rest);
        return { ...row, active: row.approved, datasetCapability: { ...capability, operations } };
      });
  };

  it("names each action's fields when the store has none, as on a synced home", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    await h.changeRules({ kind: "renameTable", tableId: id(2), name: "All costs" });
    asSynced(h);
    const { approval } = await h.check();
    expect(approval).toMatchObject({
      datasetCapability: { operations: [{ display: { kind: "read", fields: ["ID", "What"] } }] },
    });
  });

  it.each([false, true])(
    "says the approved version stopped once a list's rules no longer fit it, synced %s",
    async (synced) => {
      const h = await home();
      h.save([LIST]);
      await h.open(h.person);
      if (synced) asSynced(h);
      await h.changeCode();
      h.save([LIST]);
      expect(await h.check()).toMatchObject({ review: "changed", approval: { active: false } });
      await expect(h.open(h.scout)).rejects.not.toThrow("keeps running");
    },
  );

  it.each([false, true])(
    "doesn't promise that an app runs on when its list's rules changed more than once, synced %s",
    async (synced) => {
      const h = await home();
      h.save([LIST]);
      await h.open(h.person);
      const original = h.host.approvedArtifacts(id(1));
      await h.changeCode();
      await h.applyRules({
        definition: original.revision.definition,
        schemaSql: original.schemaSql,
        operationSource: original.operationSource,
        migrationSql: "SELECT 1;",
      });
      if (synced) {
        asSynced(h);
        h.host.appHostKind = () => "server";
      }
      // Here the store knows that the step between stopped it. A server's answer comes only when the app opens.
      expect(await h.check()).toMatchObject(
        synced
          ? { collectionsChanged: true, collectionsUnchecked: true }
          : { collectionsChanged: true, approval: { active: false } },
      );
    },
  );

  it("answers from what it has when a list's rules can't be read in time", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    h.rules.hang = true;
    expect(await h.check()).toMatchObject({
      review: "approved",
      collectionsUnchecked: true,
    });
  });

  it("keeps what it learned when only a list's earlier rules can't be read", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    await h.changeCode();
    h.rules.saved = "hangs";
    expect(await h.check()).toMatchObject({
      review: "approved",
      collectionsChanged: true,
      collectionsUnchecked: true,
    });
    h.rules.saved = "reads";
    const read = await h.check();
    expect(read).toMatchObject({ collectionsChanged: true, approval: { active: false } });
    expect(read).not.toHaveProperty("collectionsUnchecked");
  });

  it("waits once for slow rules, staged review and approval together", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    await stageRename(h);
    h.rules.hang = true;
    const started = performance.now();
    const answer = await h.check();
    expect(performance.now() - started).toBeLessThan(APPROVED_LISTS_WAIT_MS + 1500);
    expect(answer).toMatchObject({ collectionsUnchecked: true, staged: { appRoot: "app" } });
    // A comparison that failed says nothing about what the app asks for.
    expect(answer.staged).not.toHaveProperty("change");
  });

  it("tells an agent the rules couldn't be read, not that the app asks for more", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    await h.changeRules({ kind: "renameTable", tableId: id(2), name: "All costs" });
    const prepared = await h.scout.prepare();
    h.rules.saved = "fails";
    await expect(h.scout.approve(prepared)).rejects.toThrow("couldn't read the rules of");
  });

  it("offers the approval again when the app's path now leads to another list", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    h.files.delete("costs/dataset.json");
    await h.createList(costs(21, "Other costs", "other"));
    h.files.set("costs/dataset.json", h.files.get("other/dataset.json")!);
    h.files.delete("other/dataset.json");
    expect(await h.check()).toMatchObject({ review: "approved", collectionsChanged: true });
    expect((await h.person.prepare()).change).toEqual({
      adds: ["use Other costs"],
      drops: ["use Trip costs"],
    });
  });

  it("records the person when the approval has no record of who gave it", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    const db = new DatabaseSync(join(h.operation.workspace.rootPath, STORE_PATH));
    db.exec("DELETE FROM local_app_approval_provenance");
    db.close();
    expect(await h.active()).toMatchObject({ by: "unknown" });
    await h.open(h.person);
    expect(await h.active()).toMatchObject({ by: "person" });
  });
});

describe("another version's preview", () => {
  const openDraft = async (h: Awaited<ReturnType<typeof home>>) => {
    const result = await h.open(h.person, { versionId: "draft" });
    if (result?.kind !== "published") throw new Error("Expected a preview.");
    const { publicationId, authorityRevision } = result;
    return () => h.host.apps.assertBrowserPublication(publicationId, authorityRevision);
  };

  it.each(["removes", "narrows"] as const)("ends when a person %s Main's approval", async (how) => {
    const h = await home();
    h.save([LIST, LIST_ALL]);
    await h.open(h.person);
    const read = await openDraft(h);
    read();
    if (how === "removes") await h.withdraw();
    else {
      h.save([LIST]);
      await h.open(h.person);
    }
    expect(read).toThrow("approval changed");
    expect(h.host.apps.list("app", "draft").filter((row) => row.approved)).toEqual([]);
  });

  it.each(["removed", "narrowed"] as const)(
    "ends when Main's approval is %s and then given again before the preview reads anything",
    async (how) => {
      const h = await home();
      h.save([LIST, LIST_ALL]);
      const source = h.files.get("app/index.js")!;
      const again = () => {
        h.save([LIST, LIST_ALL]);
        h.files.set("app/index.js", source);
        return h.open(h.person);
      };
      await h.open(h.person);
      const read = await openDraft(h);
      if (how === "removed") await h.withdraw();
      else {
        h.save([LIST]);
        await h.open(h.person);
      }
      await again();
      expect(read).toThrow("approval changed");
    },
  );

  it("stays open while Main's approval keeps or gains access", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    const read = await openDraft(h);
    h.save([LIST]);
    await h.open(h.person);
    read();
    h.save([LIST, LIST_ALL]);
    await h.open(h.person);
    read();
  });

  it("ends one opened before Main ever had an approval, once that approval ends", async () => {
    const h = await home();
    h.save([LIST]);
    const read = await openDraft(h);
    await h.open(h.person);
    await h.withdraw();
    expect(read).toThrow("approval changed");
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
    expect(await h.check()).not.toHaveProperty("collectionsChanged");
    await h.changeRules(addField);
    expect(await h.check()).toMatchObject({ review: "approved", collectionsChanged: true });
    // The app keeps working meanwhile, and the same source prepares against the new rules.
    expect((await h.check()).approval).toMatchObject({ active: true });
    await h.open(h.scout);
    expect(await h.active()).toMatchObject({ runs: ["listCosts"], by: "person" });
    expect(await h.check()).not.toHaveProperty("collectionsChanged");
  });

  it("lets a create that writes only its own fields through when the list gains one", async () => {
    const h = await home();
    const limit = { createFields: [{ operationId: ADD, fieldIds: [id(4)] }] };
    const save = (more: object) =>
      h.save(null, {
        dataset: {
          kind: "dataset",
          datasetPath: "costs/dataset.json",
          operationIds: [ADD],
          ...more,
        },
      });
    save(limit);
    await h.open(h.person);
    await h.changeRules(addField);
    await h.open(h.scout);
    expect(await h.active()).toMatchObject({ runs: ["addCost"], by: "person" });
    save({});
    await expect(h.open(h.scout)).rejects.toThrow('write more fields with "addCost"');
    await h.open(h.person);
    await h.changeRules({ ...addField, field: { ...addField.field, name: "Paid on" } });
    await expect(h.open(h.scout)).rejects.toThrow("use the changed rules of Trip costs");
  });

  it("waits for a person when an action the app uses gained a field", async () => {
    const h = await home();
    h.save([id(13)]);
    await h.open(h.person);
    await h.changeRules(addField);
    await expect(h.open(h.scout)).rejects.toThrow("use the changed rules of Trip costs");
    await h.open(h.person);
    expect(await h.check()).not.toHaveProperty("collectionsChanged");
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
    const approve = (by: typeof h.person) => approveStage(by, staged.stage);
    await expect(approve(h.scout)).rejects.toThrow("use Guests");
    expect(() => h.host.approvedArtifacts(id(21))).toThrow("not set up yet");
    expect(await h.active()).toMatchObject({ runs: ["listCosts"] });
    await expect(approve(h.person)).resolves.toMatchObject({ kind: "stagedApproved" });
  });

  it("lets a renamed list through, on the rules the review would apply", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    const stage = await stageRename(h);
    expect(stage.change).toEqual({ adds: [], drops: [] });
    expect((await h.check()).staged?.change).toEqual({ adds: [], drops: [] });
    await approveStage(h.scout, stage);
    expect(h.host.approvedArtifacts(id(1)).revision.definition.name).toBe("All costs");
    expect(await h.active()).toMatchObject({ runs: ["listCosts"], by: "person" });
  });

  it("leaves a renamed list to a person when an action also gains a field", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    const { operations } = costs();
    const stage = await stageRename(h, {
      operations: operations.map((operation) =>
        operation.operationId === LIST
          ? { ...operation, fieldIds: [id(3), id(4), id(5)] }
          : operation,
      ),
    });
    expect(stage.change?.adds).toEqual(["use the changed rules of All costs"]);
    await expect(approveStage(h.scout, stage)).rejects.toThrow("the changed rules of All costs");
    expect(h.host.approvedArtifacts(id(1)).revision.definition.name).toBe("Trip costs");
  });
});

describe("an action that needs a person's yes each time", () => {
  it("leaves its Collection's rules to the window, before anything changes", async () => {
    const h = await home();
    const { revision, schemaSql, operationSource } = h.host.approvedArtifacts(id(1));
    const clear = {
      ...{ operationId: id(50), name: "clear", label: "Clear costs", tableId: id(2) },
      ...{ kind: "action" as const, access: "owner" as const, readOnly: false, fieldIds: [] },
      needsApproval: true as const,
    };
    const operations = [...revision.definition.operations, clear];
    const source = `${operationSource}\nglobalThis.operations.clear = () => "cleared";\n`;
    await h.applyRules({
      ...{ definition: { ...revision.definition, operations }, schemaSql },
      ...{ operationSource: source, migrationSql: "SELECT 1;" },
    });
    h.files.set("costs/operations.js", source);
    h.save([LIST]);
    await h.open(h.person);
    // The agent's version drops the wait and keeps the action.
    const { needsApproval: _, ...unasked } = clear;
    const stage = await stageRename(h, {
      operations: [...revision.definition.operations, unasked],
    });
    await expect(approveStage(h.scout, stage)).rejects.toThrow(
      '"Clear costs" in Trip costs needs a person',
    );
    expect(h.host.approvedArtifacts(id(1)).revision.definition.name).toBe("Trip costs");
    await approveStage(h.person, stage);
    expect(h.host.approvedArtifacts(id(1)).revision.definition.name).toBe("All costs");
  });
});

describe("a review a person approves in the window", () => {
  const moved = "This app's approval changed since you opened this review";
  /** The person opens a review of the access the app has, and an agent then gives the app less. */
  const narrowed = async <Review>(
    open: (h: Awaited<ReturnType<typeof home>>) => Promise<Review>,
  ) => {
    const h = await home();
    h.save([LIST, LIST_ALL]);
    await h.open(h.person);
    const review = await open(h);
    h.save([LIST]);
    await h.open(h.scout);
    const less = await h.active();
    expect(less).toMatchObject({ runs: ["listCosts"] });
    return { h, review, less };
  };

  it("is refused when the app's approval moved after the build was compared", async () => {
    const { h, review, less } = await narrowed((h) => {
      h.save([LIST, LIST_ALL]);
      return h.person.prepare();
    });
    expect(review.change).toEqual({ adds: [], drops: [] });
    await expect(h.person.approve(review)).rejects.toThrow(moved);
    expect(await h.active()).toEqual(less);
    h.save([LIST, LIST_ALL]);
    const fresh = await h.person.prepare();
    expect(fresh.change?.adds).toEqual(['run "listAll" in Trip costs']);
    await h.person.approve(fresh);
    expect(await h.active()).toMatchObject({ runs: ["listCosts", "listAll"] });
  });

  it("is refused when the approval was removed after the build was compared", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    h.save([LIST]);
    const prepared = await h.person.prepare();
    await h.withdraw();
    await expect(h.person.approve(prepared)).rejects.toThrow(moved);
    expect(await h.active()).toBeNull();
  });

  it("is refused for another version's preview too", async () => {
    const { h, review } = await narrowed((h) => h.person.prepare({ versionId: "draft" }));
    await expect(h.person.approve(review)).rejects.toThrow(moved);
  });

  it("is refused for an earlier version", async () => {
    const h = await home();
    h.save([LIST, LIST_ALL]);
    await h.open(h.person);
    h.save([LIST, LIST_ALL]);
    await h.open(h.person);
    const [earlier] = (await h.check()).history!;
    const prepared = await h.person.call({
      action: "reviewReactivation",
      workspaceId: "w",
      publicationId: earlier!.publicationId,
    });
    if (prepared?.kind !== "prepared") throw new Error("Expected preparation.");
    h.save([LIST]);
    await h.open(h.scout);
    await expect(h.person.approve(prepared)).rejects.toThrow(moved);
    expect(await h.active()).toMatchObject({ runs: ["listCosts"] });
  });

  it("is refused for a staged review before any list changes, and when it doesn't say what it saw", async () => {
    const { h, review, less } = await narrowed((h) => stageRename(h));
    expect(review.change).toEqual({ adds: [], drops: [] });
    await expect(approveStage(h.person, review)).rejects.toThrow(moved);
    const { approvalRevision: _, ...silent } = (await h.check()).staged!;
    await expect(approveStage(h.person, silent)).rejects.toThrow(moved);
    expect(h.host.approvedArtifacts(id(1)).revision.definition.name).toBe("Trip costs");
    expect(await h.active()).toEqual(less);
    const seen = (await h.check()).staged!;
    expect(seen.change?.adds).toEqual(['run "listAll" in All costs']);
    await approveStage(h.person, seen);
    expect(await h.active()).toMatchObject({ runs: ["listCosts", "listAll"] });
  });

  it("is refused when a list's rules moved after the build was compared", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    h.save([LIST]);
    const prepared = await h.person.prepare();
    await h.changeRules({ kind: "renameTable", tableId: id(2), name: "All costs" });
    await expect(h.person.approve(prepared)).rejects.toThrow(
      "The rules of Trip costs changed since you opened this review",
    );
  });
});

describe("an app that waits for a person", () => {
  it("says what the refusal compared, and stops once the person or an update within the access settles it", async () => {
    const h = await home();
    h.save([LIST]);
    const refusal = await h.open(h.scout).catch((error: Error) => error.message);
    expect(refusal).toBe(
      "This app asks to use Trip costs, which no one has approved yet. It is waiting for a person to approve it in dohc: open the app and choose App access.",
    );
    expect([...h.waiting]).toEqual([["app", "It asks to use Trip costs."]]);
    await h.open(h.person);
    expect(h.waiting.size).toBe(0);

    h.save([LIST, LIST_ALL, ADD]);
    await expect(h.open(h.scout)).rejects.toThrow('run "listAll"');
    expect(h.waiting.get("app")).toBe(
      'It asks to run "listAll" in Trip costs and run "addCost" in Trip costs.',
    );
    h.save([LIST]);
    await h.open(h.scout);
    expect(h.waiting.size).toBe(0);
  });

  it("names at most three things and a count", async () => {
    expect(
      new AppWaitsError("", {} as never, ["use A", "use B", "use C", "use D", "use E"]).waits.words,
    ).toBe("It asks to use A, use B, use C and 2 more.");
  });

  it("stops when the person removes the approval, and says so if an agent asks again", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    h.save([LIST, LIST_ALL]);
    await expect(h.open(h.scout)).rejects.toThrow();
    const { publicationId, authorityRevision } = (await h.active())!;
    await h.person.call({
      action: "withdraw",
      workspaceId: "w",
      publicationId,
      expectedAuthorityRevision: authorityRevision,
    });
    expect(h.waiting.size).toBe(0);
    h.save(null);
    await expect(h.open(h.scout)).rejects.toThrow("approval was removed");
    expect(h.waiting.get("app")).toBe("Its approval was removed.");
  });

  it("makes none for a build that fails, rules that can't be read, another version or an earlier one", async () => {
    const h = await home();
    h.save([LIST]);
    h.files.set("app/index.js", "const broken = ;");
    await expect(h.scout.prepare()).rejects.toThrow();
    h.save([LIST, LIST_ALL]);
    await h.open(h.person);
    h.save([LIST]);
    await h.open(h.person);
    const [wide] = (await h.check()).history!;
    const earlier = await h.scout.call({
      action: "reviewReactivation",
      workspaceId: "w",
      publicationId: wide!.publicationId,
    });
    if (earlier?.kind !== "prepared") throw new Error("Expected preparation.");
    await expect(h.scout.approve(earlier)).rejects.toThrow("A person must restore it");
    h.save([LIST, LIST_ALL]);
    await expect(h.open(h.scout, { versionId: "draft" })).rejects.toThrow("Merge this version");
    await h.changeCode();
    h.rules.saved = "fails";
    await expect(h.open(h.scout)).rejects.toThrow("couldn't read the rules");
    expect(h.waiting.size).toBe(0);
  });

  it("waits for a grant only the window gives, and names it", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    h.save([LIST], { workSummary: true });
    await expect(h.scout.prepare()).rejects.toThrow(
      "This app reads the daily work summary. Approve it in the dohc window: open the app and choose App access.",
    );
    expect(h.waiting.get("app")).toBe("It asks to read the daily work summary.");
    await h.open(h.person);
    expect(h.waiting.size).toBe(0);
    h.save([LIST], { workSummary: true });
    await expect(h.scout.prepare()).rejects.toThrow("Approve it in the dohc window");
    expect(h.waiting.get("app")).toBe("It asks to read the daily work summary.");
  });

  it("covers a staged review, until the person approves it", async () => {
    const h = await home();
    h.save([LIST]);
    const stage = await stageRename(h);
    await expect(approveStage(h.scout, stage)).rejects.toThrow("no one has approved yet");
    expect(h.waiting.get("app")).toBe("It asks to use All costs.");
    await approveStage(h.person, stage);
    expect(h.waiting.size).toBe(0);
  });

  it("ends once its access card finds that nothing waits, or that the app is gone", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    const { publicationId } = (await h.active())!;
    const approved = new Map(h.files);
    const wider = async () => {
      h.save([LIST, LIST_ALL]);
      await expect(h.open(h.scout)).rejects.toThrow();
      await h.check();
      expect(h.waiting.size).toBe(1);
    };
    // The source is as the person approved it again.
    await wider();
    for (const [path, text] of approved) h.files.set(path, text);
    await h.check();
    expect(h.waiting.size).toBe(0);
    // It changed, and asks for nothing more. The card compares that as it prepares the change.
    await wider();
    h.save([LIST]);
    await h.check();
    expect(h.waiting.size).toBe(1);
    await h.person.prepare();
    expect(h.waiting.size).toBe(0);
    // Looking approves nothing.
    expect((await h.active())!.publicationId).toBe(publicationId);

    await wider();
    for (const path of [...h.files.keys()]) if (path.startsWith("app/")) h.files.delete(path);
    await h.check();
    expect(h.waiting.size).toBe(0);
  });

  it("stays while the card can't tell, and for a list whose rules changed under the same source", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    await h.changeCode();
    await expect(h.open(h.scout)).rejects.toThrow("use the changed rules of Trip costs");
    await h.check();
    h.rules.saved = "fails";
    await h.check();
    // A widget's own check reads no list, so it can't tell either.
    await h.person.call({
      action: "checkLocal",
      workspaceId: "w",
      appRoot: "app",
      sourceIfApproved: true,
    });
    h.files.set("app/index.js", "const broken = ;");
    await expect(h.person.prepare()).rejects.toThrow();
    expect(h.waiting.get("app")).toBe("It asks to use the changed rules of Trip costs.");
  });

  it("ends for an app never approved once it asks for nothing", async () => {
    const h = await home();
    h.save([LIST]);
    await expect(h.open(h.scout)).rejects.toThrow();
    h.save(null);
    await h.person.prepare();
    expect(h.waiting.size).toBe(0);
  });

  it("asks again after a dismissal once the request differs, also where its words don't", async () => {
    const h = await home();
    const listed = async () => (await h.notices.list()).notices;
    const refuse = () => expect(h.open(h.scout)).rejects.toThrow("no one has approved yet");
    const dismiss = async () => h.notices.mark(await listed(), "dismissed", null);
    h.save([LIST]);
    await refuse();
    await dismiss();
    // The same request, whatever else changed in the app.
    h.save([LIST]);
    await refuse();
    expect(await listed()).toEqual([]);
    // Editing the list reads the same as reading it.
    h.save([LIST, ADD]);
    await refuse();
    expect((await listed()).map(({ body }) => body)).toEqual(["It asks to use Trip costs."]);
  });

  it("leaves none when an earlier version or a Room's run needs a grant only the window gives", async () => {
    const h = await home();
    h.save([LIST], { workSummary: true });
    await h.open(h.person);
    h.save([LIST]);
    await h.open(h.person);
    const words = "Approve it in the dohc window";
    await expect(
      h.scout.call({
        action: "reviewReactivation",
        workspaceId: "w",
        publicationId: (await h.check()).history![0]!.publicationId,
      }),
    ).rejects.toThrow(words);
    h.save(null, { workSummary: true });
    await expect(
      h.handler(
        { action: "prepareLocal", workspaceId: "w", appRoot: "app" },
        "room:run",
        h.operation,
        agent,
        false,
        { created: new Map(), check() {} } as never,
      ),
    ).rejects.toThrow(words);
    expect(h.waiting.size).toBe(0);
  });

  it("keeps no review for a caller that left while its wait ended", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    h.save([LIST]);
    const leaving = new AbortController();
    h.hooks.kept = () => leaving.abort();
    await expect(
      h.handler(
        { action: "prepareLocal", workspaceId: "w", appRoot: "app" },
        "window",
        { ...h.operation, signal: leaving.signal },
        null,
        true,
      ),
    ).rejects.toThrow();
    expect(h.handler.hasReview("w")).toBe(false);
  });

  it("stays when the card opens an app whose grant only the window can renew", async () => {
    const h = await home();
    h.save([LIST], { workSummary: true });
    await h.open(h.person);
    h.save([LIST], { workSummary: true });
    await expect(h.scout.prepare()).rejects.toThrow("Approve it in the dohc window");
    expect((await h.person.prepare()).change).toEqual({ adds: [], drops: [] });
    expect(h.waiting.size).toBe(1);
    await h.open(h.person);
    expect(h.waiting.size).toBe(0);
  });

  it("names the refused grant, not a visitor sign-in the app also has", async () => {
    const h = await home();
    h.save([LIST], { signIn: true, agent: true });
    await expect(h.scout.prepare()).rejects.toThrow("Approve it in the dohc window");
    expect(h.waiting.get("app")).toBe("It asks to message an agent.");
  });

  /** An agent stages a wider app and a renamed list, is refused, and puts the files back. */
  const stagedWider = async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    const approved = new Map(h.files);
    h.save([LIST, LIST_ALL]);
    const stage = await stageRename(h);
    await expect(approveStage(h.scout, stage)).rejects.toThrow("listAll");
    for (const [path, text] of approved) h.files.set(path, text);
    expect(h.waiting.size).toBe(1);
    return { ...h, stage };
  };

  it("stays for a staged review that still asks for more, whatever the source asks for", async () => {
    const h = await stagedWider();
    h.save([LIST]);
    await h.scout.prepare();
    expect(h.waiting.size).toBe(1);
    await h.open(h.scout);
    expect(h.waiting.size).toBe(1);
    expect((await h.check()).staged!.change!.adds).toEqual(['run "listAll" in All costs']);
    expect(h.waiting.size).toBe(1);
    // Taken back, nothing is left to allow.
    await h.scout.call({ action: "discardStaged", workspaceId: "w", stageId: h.stage.stageId });
    await h.check();
    expect(h.waiting.size).toBe(0);
  });

  it.each([
    ["as the person approved it", false],
    ["changed within its access", true],
  ])(
    "ends once the staged review that replaces it only renames a list, with the app %s",
    async (_app, edited) => {
      const h = await stagedWider();
      if (edited) h.save([LIST]);
      await stageRename(h);
      expect((await h.check()).staged!.change!.adds).toEqual([]);
      expect(h.waiting.size).toBe(0);
    },
  );

  it("stays when the source asks for more than the staged review beside it", async () => {
    const h = await stagedWider();
    await stageRename(h);
    h.save([LIST, ADD]);
    await h.check();
    expect(h.waiting.size).toBe(1);
  });

  it("stays when a harmless staged review's list changes its rules under the same source", async () => {
    const h = await home();
    h.save([LIST]);
    await h.open(h.person);
    const approved = h.files.get("costs/dataset.json")!;
    const stage = await stageRename(h);
    h.files.set("costs/dataset.json", approved);
    await h.changeCode();
    await expect(h.open(h.scout)).rejects.toThrow("use the changed rules of Trip costs");
    const checked = await h.check();
    expect(checked.staged!.sourceRevision).toBe(checked.source!.sourceRevision);
    expect(checked.collectionsChanged).toBe(true);
    expect(checked.staged!.stageId).toBe(stage.stageId);
    expect(h.waiting.get("app")).toBe("It asks to use the changed rules of Trip costs.");
  });

  it.each(["staged-apps", "stage", "proposal.json"])(
    "stays while a staged review's %s can't be read, and lists what it listed before",
    async (part) => {
      const h = await stagedWider();
      const all = await readdir(h.operation.workspace.rootPath, { recursive: true });
      const proposal = all.find(
        (path) => path.includes(h.stage.stageId) && path.endsWith("proposal.json"),
      )!;
      const file = join(h.operation.workspace.rootPath, proposal);
      const locked =
        part === "proposal.json" ? file : part === "stage" ? dirname(file) : dirname(dirname(file));
      await withUnreadablePath(locked, async () => {
        h.save([LIST]);
        await h.open(h.scout);
        expect((await h.check()).staged).toBeUndefined();
        expect(
          await h.scout.call({ action: "listStaged", workspaceId: "w", appRoot: "app" }),
        ).toMatchObject({ kind: "stagedListed", stages: [] });
        expect(h.waiting.size).toBe(1);
      });
      await h.scout.call({ action: "discardStaged", workspaceId: "w", stageId: h.stage.stageId });
      await h.check();
      expect(h.waiting.size).toBe(0);
    },
  );
});
