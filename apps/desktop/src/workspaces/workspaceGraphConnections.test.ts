import { createHash } from "node:crypto";
import { LinksConnectionsResult, SHARE_OMITTED_CONNECTIONS } from "@dohc/workspace-contracts/links";
import { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { expect, it, vi } from "vitest";
import { standaloneShareCollectionSource } from "./receivedShareCollections";
import { createReceivedShareEngineAccess } from "./receivedShareEngineAccess";
import type { RegistryEntry } from "./registryStore";
import {
  createWorkspaceGraphConnections,
  fitConnections,
  type GraphApproval,
} from "./workspaceGraphConnections";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const dataset = (n: number, folder: string, name: string) =>
  JSON.stringify({
    formatVersion: 1,
    datasetId: uuid(n),
    name,
    schemaPath: `${folder}/schema.sql`,
    operationsPath: `${folder}/operations.js`,
    tables: [
      {
        tableId: uuid(n + 1),
        name: "Rows",
        sqlName: "rows",
        primaryKey: "id",
        fields: [
          {
            fieldId: uuid(n + 2),
            name: "Record ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: uuid(n + 3),
        name: "list",
        label: "List",
        tableId: uuid(n + 1),
        kind: "read",
        access: "helper",
        readOnly: true,
        fieldIds: [uuid(n + 2)],
      },
    ],
  });
const AUTOMATIONS = `version: 1
automations:
  - id: from-chat
    name: Tasks from chat
    when:
      group-message: Trip
    do:
      - add-record:
          Name: '=message.text'
        collection: Ledger
      - post: Added
        group: Trip
      - run-file: scripts/sum.js
  - id: copy
    name: Copy task
    when: record-added
    do:
      - add-record:
          Name: '=record.Name'
`;

const shareEngine = createReceivedShareEngineAccess({
  sessions: () =>
    new EngineWorkspaceSessions({
      currentClient: () => {
        throw Error("unused client");
      },
    }),
  relayClient: () => {
    throw Error("unused relay");
  },
  createStores: () => {
    throw Error("unused store");
  },
});
type Entry = RegistryEntry & { attachmentId: symbol };

function workspace(files: Record<string, string>, overrides: Partial<RegistryEntry> = {}) {
  const listing = () =>
    Object.entries(files).map(([path, text]) => ({
      path,
      sha256: createHash("sha256").update(text).digest("hex"),
    }));
  const adapter = {
    getActiveVersion: vi.fn(async () => ({ id: "main" })),
    listTextFileMetadata: vi.fn(async () => listing()),
    readTextFile: vi.fn(async ({ path }: { path: string }) =>
      files[path] === undefined ? null : { text: files[path] },
    ),
    listCollections: vi.fn(async () => ({
      collections: [
        { path: "Tasks", objectId: "tasks-yaml", status: "valid", reasons: [] },
        { path: "People", objectId: "people-yaml", status: "valid", reasons: [] },
      ],
    })),
    getCollection: vi.fn(async ({ collectionPath }: { collectionPath: string }) => ({
      path: collectionPath,
      schema: {
        name: collectionPath === "Tasks" ? "Task list" : null,
        fields:
          collectionPath === "Tasks"
            ? [{ name: "Owner", type: "relation", collection: "People", many: false }]
            : [],
      },
      recordCount: collectionPath === "Tasks" ? 1 : 0,
    })),
    queryCollectionRecords: vi.fn(async ({ collectionPath }: { collectionPath: string }) => ({
      records: collectionPath === "Tasks" ? [{ path: "Tasks/one.md" }] : [],
      nextCursor: null,
    })),
  };
  const engines: unknown[] = [];
  const approvals: GraphApproval[] = [
    { appRoot: "apps/board", targets: ["collection:Tasks"], manifestSha256: null },
  ];
  const deps = {
    withAdapter: async <T>(engine: unknown, run: (value: never) => Promise<T>) => {
      engines.push(engine);
      return run(adapter as never);
    },
    receivedCollections: (entry: Entry) => standaloneShareCollectionSource(entry, shareEngine),
    apps: vi.fn(async () => [
      {
        root: "apps/board",
        title: "Board",
        entryPath: "apps/board/index.html",
        sourceFiles: ["apps/board/index.html"],
      },
    ]),
    approvals: vi.fn(async () => approvals),
    groups: vi.fn(async () => [{ id: "ch-1", kind: "channel", name: "Trip", slug: "trip" }]),
  };
  const entry = {
    workspaceId: "ws",
    rootPath: "root",
    attachmentId: Symbol("ws"),
    ...overrides,
  } as Entry;
  return {
    adapter,
    deps,
    approvals,
    entry,
    engines,
    reader: createWorkspaceGraphConnections(deps),
  };
}

const FILES = {
  "Tasks/collection.yaml": "name: Task list",
  "Tasks/one.md": "# One",
  "Tasks/README.md": "# Not a record",
  "Tasks/automations.yaml": AUTOMATIONS,
  "Tasks/scripts/sum.js": "return 1",
  "People/collection.yaml": "",
  "Ledger/dataset.json": dataset(10, "Ledger", "Ledger"),
  "apps/board/index.html": "<p></p>",
  "apps/board/app.publish.json": JSON.stringify({
    version: 1,
    entryPath: "index.html",
    dataset: { kind: "dataset", datasetPath: "Ledger/dataset.json", operations: ["list"] },
  }),
};

it("connects Collections, Datasets, apps, automations, and Groups from workspace files", async () => {
  const { reader, entry } = workspace(FILES);
  const result = LinksConnectionsResult.parse(await reader.connections(entry));
  expect(result.scope).toBe("workspace");
  expect(result.complete).toBe(true);
  expect(result.nodes.map((node) => node.id)).toEqual([
    "app:apps/board",
    "automation:collection:tasks-yaml#copy",
    "automation:collection:tasks-yaml#from-chat",
    "collection:People",
    "collection:Tasks",
    "dataset:Ledger/dataset.json",
    "group:ch-1",
  ]);
  expect(result.nodes.find((node) => node.id === "dataset:Ledger/dataset.json")).toMatchObject({
    datasetId: uuid(10),
    firstTableId: uuid(11),
    title: "Ledger",
  });
  expect(result.edges).toEqual([
    {
      source: "app:apps/board",
      target: "collection:Tasks",
      kind: "app-uses-data",
      approval: "approved",
    },
    {
      source: "app:apps/board",
      target: "dataset:Ledger/dataset.json",
      kind: "app-uses-data",
      approval: "requested",
    },
    {
      source: "automation:collection:tasks-yaml#copy",
      target: "collection:Tasks",
      kind: "automation-action",
    },
    {
      source: "automation:collection:tasks-yaml#from-chat",
      target: "Tasks/scripts/sum.js",
      kind: "automation-runs-file",
    },
    {
      source: "automation:collection:tasks-yaml#from-chat",
      target: "dataset:Ledger/dataset.json",
      kind: "automation-action",
    },
    {
      source: "automation:collection:tasks-yaml#from-chat",
      target: "group:ch-1",
      kind: "automation-action",
    },
    {
      source: "collection:Tasks",
      target: "automation:collection:tasks-yaml#copy",
      kind: "automation-trigger",
    },
    { source: "collection:Tasks", target: "collection:People", kind: "relation" },
    {
      source: "group:ch-1",
      target: "automation:collection:tasks-yaml#from-chat",
      kind: "automation-trigger",
    },
  ]);
  expect(result.records).toEqual([{ collection: "collection:Tasks", paths: ["Tasks/one.md"] }]);
});

it("marks access the manifest requests but this computer has not approved", async () => {
  const { reader, entry, approvals } = workspace(FILES);
  approvals.splice(0);
  const result = await reader.connections(entry);
  expect(result.edges.filter((edge) => edge.kind === "app-uses-data")).toEqual([
    {
      source: "app:apps/board",
      target: "dataset:Ledger/dataset.json",
      kind: "app-uses-data",
      approval: "requested",
    },
  ]);
});

const grant = (paths: string[]) => ({ paths, versionId: null, access: "view" as const });
const received = (grantedSelector: unknown, extra: object = {}) => ({
  shareView: {
    shareId: "s",
    granterEmail: null,
    genericChatWritable: false,
    grantedSelector,
    ...extra,
  } as RegistryEntry["shareView"],
});

it("shows a received share's Collections, records, and Relations from its own store", async () => {
  const { reader, entry, adapter, deps, engines } = workspace(
    FILES,
    received(grant(["Tasks", "People"])),
  );
  const result = LinksConnectionsResult.parse(await reader.connections(entry));
  expect(result).toEqual({
    scope: "workspace",
    nodes: [
      {
        id: "collection:People",
        kind: "document-collection",
        path: "People",
        title: "People",
        recordCount: 0,
      },
      {
        id: "collection:Tasks",
        kind: "document-collection",
        path: "Tasks",
        title: "Task list",
        recordCount: 1,
      },
    ],
    edges: [{ source: "collection:Tasks", target: "collection:People", kind: "relation" }],
    records: [{ collection: "collection:Tasks", paths: ["Tasks/one.md"] }],
    complete: true,
    mountsCovered: true,
  });
  expect(engines).toEqual([
    { workspaceId: "ws", rootPath: "root", shareMount: true, attachmentId: entry.attachmentId },
  ]);
  expect(adapter.listTextFileMetadata).not.toHaveBeenCalled();
  expect(adapter.readTextFile).not.toHaveBeenCalled();
  expect(deps.apps).not.toHaveBeenCalled();
  expect(deps.approvals).not.toHaveBeenCalled();
  expect(deps.groups).not.toHaveBeenCalled();
});

it("leaves out a Relation to a Collection outside the grant, with nothing of it", async () => {
  const { reader, entry } = workspace(FILES, received(grant(["Tasks"])));
  const result = await reader.connections(entry);
  expect(result.nodes.map((node) => node.id)).toEqual(["collection:Tasks"]);
  expect(result.edges).toEqual([]);
  expect(JSON.stringify(result)).not.toMatch(/people/i);
});

it("drops what a narrowed, ended, or unreadable grant no longer covers on the next read", async () => {
  const { reader, entry } = workspace(FILES, received(grant(["Tasks", "People"])));
  expect((await reader.connections(entry)).nodes).toHaveLength(2);
  const narrowed = { ...entry, ...received(grant(["People"])) };
  const after = await reader.connections(narrowed);
  expect(after.nodes.map((node) => node.id)).toEqual(["collection:People"]);
  expect(after.edges).toEqual([]);
  expect(after.records).toEqual([]);
  const ended = { ...entry, ...received(grant(["Tasks", "People"]), { ended: true }) };
  expect(await reader.connections(ended)).toEqual(SHARE_OMITTED_CONNECTIONS);
  const removal = (shareId: string) => ({
    ...entry,
    ...received(grant(["Tasks", "People"])),
    confirmedRemovedShares: [{ shareId, removedAtMs: 1 }],
  });
  expect(await reader.connections(removal("s"))).toEqual(SHARE_OMITTED_CONNECTIONS);
  expect((await reader.connections(removal("other"))).nodes).toHaveLength(2);
  const malformed = { ...removal("other"), confirmedRemovedShares: "s" } as unknown as typeof entry;
  expect(await reader.connections(malformed)).toEqual(SHARE_OMITTED_CONNECTIONS);
  expect(await reader.connections({ ...entry, ...received(grant([])) })).toEqual(
    SHARE_OMITTED_CONNECTIONS,
  );
});

it("lists nothing for a joined workspace and never reads its engine", async () => {
  const { reader, entry, engines } = workspace(
    FILES,
    received({ paths: [], versionId: null, access: "edit", wholeWorkspace: true }),
  );
  expect(await reader.connections(entry)).toEqual(SHARE_OMITTED_CONNECTIONS);
  expect(engines).toEqual([]);
});

it("reuses the answer until a structural file, a record, or an approval changes", async () => {
  const files: Record<string, string> = { ...FILES };
  const { reader, entry, adapter, approvals } = workspace(files);
  await reader.connections(entry);
  files["apps/board/index.html"] = "<p>Edited</p>";
  await reader.connections(entry);
  expect(adapter.listCollections).toHaveBeenCalledTimes(1);
  files["Tasks/automations.yaml"] = AUTOMATIONS.replace("Tasks from chat", "Chat tasks");
  const renamed = await reader.connections(entry);
  expect(adapter.listCollections).toHaveBeenCalledTimes(2);
  expect(renamed.nodes.find((node) => node.id.endsWith("#from-chat"))?.title).toBe("Chat tasks");
  files["Tasks/one.md"] = "---\nName: Fixed\n---\n";
  await reader.connections(entry);
  expect(adapter.listCollections).toHaveBeenCalledTimes(3);
  approvals.splice(0);
  await reader.connections(entry);
  expect(adapter.listCollections).toHaveBeenCalledTimes(4);
});

it("cuts an answer over 64 KiB to whole nodes and reports it incomplete", () => {
  const nodes = Array.from({ length: 2000 }, (_, index) => ({
    id: `app:apps/${String(index).padStart(4, "0")}`,
    kind: "app" as const,
    path: `apps/${index}`,
    title: "x".repeat(40),
    entryPath: null,
  }));
  const fitted = fitConnections({ ...SHARE_OMITTED_CONNECTIONS, scope: "workspace", nodes });
  expect(fitted.complete).toBe(false);
  expect(fitted.nodes.length).toBeGreaterThan(0);
  expect(fitted.nodes).toEqual(nodes.slice(0, fitted.nodes.length));
  expect(() => LinksConnectionsResult.parse(fitted)).not.toThrow();
});
