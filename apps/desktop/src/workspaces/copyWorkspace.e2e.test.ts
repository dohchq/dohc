import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Layout, newCanvas, print } from "@dohc/workspace-contracts/canvas";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import type { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { afterAll, beforeAll, expect, it } from "vitest";
import { collectionFiles } from "../testing/collectionFiles";
import { unguardedCollections } from "../testing/collectionsHolder";
import { createDatasetFixtureCompiler } from "../testing/datasetFixtureCompiler";
import { requireEngineBinaryOrSkip } from "../testing/engineBinary";
import {
  createRealDaemonLifecycle,
  createRealDaemonWorkspaceSessions,
  REAL_DAEMON_TEST_TIMEOUT_MS,
} from "../testing/realDaemonWorkspaceSessions";
import { copyWorkspace } from "./copyWorkspace";
import { createWorkspaceFolderWithFreshness, joinFolderIdentity } from "./createWorkspaceFolder";
import { createLiveLinkedChatStore } from "./liveLinkedChatStore";
import { createLocalDatasetHost } from "./localDatasetHost";
import { createSuiteTestScratchSync } from "./testTemp";
import { openUnlistedWorkspaceEngine } from "./unlistedWorkspaceEngine";
import { readLocalStateFrom } from "./workspaceLocalState";

const engine = requireEngineBinaryOrSkip();
let lifecycle: ReturnType<typeof createRealDaemonLifecycle>;
let sessions: EngineWorkspaceSessions;

beforeAll(async () => {
  if (engine.missing) return;
  lifecycle = createRealDaemonLifecycle({ command: engine.require() });
  await lifecycle.start();
  sessions = createRealDaemonWorkspaceSessions(lifecycle);
  readLocalStateFrom(sessions);
}, REAL_DAEMON_TEST_TIMEOUT_MS);
afterAll(async () => {
  await sessions?.closeAll();
  await lifecycle?.stop();
});

const openStore = (workspace: { workspaceId: string; rootPath: string; attachmentId: symbol }) =>
  createLocalDatasetHost({
    workspaceId: workspace.workspaceId,
    workspaceRoot: workspace.rootPath,
    attachmentId: workspace.attachmentId,
    localPersonId: () => "person",
    compile: createDatasetFixtureCompiler(),
    holder: unguardedCollections,
  });

it.skipIf(engine.missing)(
  "copies notes, a Collection, a canvas and its Room into a workspace that opens on its own",
  async () => {
    // The engine keeps both workspaces open until afterAll, and Windows deletes no open file.
    const scratch = createSuiteTestScratchSync("dohc-copy-e2e-");
    const folder = (name: string) =>
      createWorkspaceFolderWithFreshness({
        rootPath: join(scratch, name),
        homeDir: join(scratch, "home"),
        stateDir: join(scratch, "state"),
        kind: "personal",
        computer: { installId: "this-computer", label: "This computer" },
        newFolderOnly: true,
      });
    await Promise.all(["home", "state", "old", "new"].map((name) => mkdir(join(scratch, name))));
    const { workspace: old } = await folder("old");
    const put = async (path: string, text: string) => {
      await mkdir(dirname(join(old.rootPath, path)), { recursive: true });
      await writeFile(join(old.rootPath, path), text);
    };
    await put("notes/plan.md", "# Plan\n\nPrint on Friday.\n");
    await put("automations.yaml", "automations: []\n");

    // Rules changed twice before, with one record.
    const orders = collectionFiles("Orders", 1, { revision: 3 });
    for (const [file, text] of Object.entries(orders.files)) await put(file, text);
    const seed = new DatabaseSync(join(scratch, "records.sqlite"));
    seed.exec(`${orders.schemaSql} INSERT INTO items(name) VALUES('Print order');`);
    seed.close();
    const table = {
      datasetId: orders.revision.datasetId,
      tableId: orders.revision.definition.tables[0]!.tableId,
    };

    const source = openUnlistedWorkspaceEngine(sessions, old, openStore);
    await source.index();
    const reference = await source.makeReference({ kind: "file", path: "notes/plan.md" });
    expect(reference).not.toBeNull();
    const ordersReference = await source.makeReference({
      kind: "transactionalCollection",
      ...table,
    });
    expect(ordersReference).not.toBeNull();
    const canvas = newCanvas("Studio");
    const path = `canvas-${canvas.id}/canvas.dohc.json`;
    const roomId = await source.createRoom({ name: canvas.channelName, folderPath: dirname(path) });
    await put(
      path,
      print(
        Layout.parse({
          ...canvas,
          roomId,
          cards: [
            {
              id: "00000000-0000-4000-8000-000000000001",
              reference,
              z: 1,
              bounds: { x: 0, y: 0, width: 300, height: 200 },
            },
            {
              id: "00000000-0000-4000-8000-000000000002",
              reference: ordersReference,
              z: 2,
              bounds: { x: 300, y: 0, width: 300, height: 200 },
            },
          ],
        }),
      ),
    );
    // A canvas whose layout names the first one's Room, and a canvas folder copied by hand.
    const twin = { ...newCanvas("Studio"), channelName: canvas.channelName };
    const twinPath = `canvas-${twin.id}/canvas.dohc.json`;
    await put(twinPath, print(twin));
    const byHand = `canvas-${randomUUID()}/canvas.dohc.json`;
    await put(byHand, await readFile(join(old.rootPath, path), "utf8"));
    await source.index();
    await source.close();

    const listedOld = {
      workspaceId: old.workspaceId,
      rootPath: old.rootPath,
      attachmentId: Symbol("old"),
    };
    const report = await copyWorkspace(
      {
        assertCopyable: async () => undefined,
        holdNotes: async () => () => undefined,
        workspaceRoots: () => [old.rootPath],
        createFolder: () => folder("new"),
        collections: {
          notMoved: async () => new Set(),
          kept: async () => ({
            revision: orders.revision,
            savedAtMs: 1,
            archived: false,
            unsent: 0,
            records: async () => ({
              bytes: await readFile(join(scratch, "records.sqlite")),
              savedAtMs: 2,
            }),
          }),
        },
        folderIdentity: joinFolderIdentity,
        resolveReference: (wanted) =>
          sessions.run(listedOld, (binding) =>
            new VersionedLiveAdapter(binding.client, binding.workspace, {
              workspaceId: old.workspaceId,
            }).resolveWorkReference({ workspaceId: old.workspaceId, reference: wanted }),
          ),
        open: async (created) => openUnlistedWorkspaceEngine(sessions, created, openStore),
        reserve: () => ({ register: () => undefined, release: async () => undefined }),
      },
      { rootPath: old.rootPath, destination: join(scratch, "new") },
    );
    expect(report).toMatchObject({
      canvases: 2,
      widgetsLeft: 0,
      canvasesLeft: [byHand],
      collections: [{ name: "Orders", savedAtMs: 2 }],
      collectionsLeft: [],
    });
    const copy = report.workspace;
    expect(copy.workspaceId).not.toBe(old.workspaceId);
    expect(await readFile(join(copy.rootPath, "notes/plan.md"), "utf8")).toContain("Friday");

    // Listed, it opens with an attachment of its own.
    const layout = Layout.parse(JSON.parse(await readFile(join(copy.rootPath, path), "utf8")));
    const listed = {
      workspaceId: copy.workspaceId,
      rootPath: copy.rootPath,
      attachmentId: Symbol("listed"),
    };
    const chats = createLiveLinkedChatStore(listed, sessions);
    const rooms = await chats.listChannels({ workspaceId: copy.workspaceId });
    const twinLayout = Layout.parse(
      JSON.parse(await readFile(join(copy.rootPath, twinPath), "utf8")),
    );
    expect(rooms).toHaveLength(2);
    expect(rooms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: layout.roomId, folderPath: dirname(path) }),
        expect.objectContaining({ id: twinLayout.roomId, folderPath: dirname(twinPath) }),
      ]),
    );
    expect(twinLayout.channelName).not.toBe(layout.channelName);
    expect(layout.roomId).not.toBe(roomId);
    const [card, ordersCard] = layout.cards;
    if (!card || !ordersCard) throw new Error("The canvas lost a widget.");
    expect(
      await sessions.run(listed, (binding) =>
        new VersionedLiveAdapter(binding.client, binding.workspace, {
          workspaceId: copy.workspaceId,
        }).resolveWorkReference({ workspaceId: copy.workspaceId, reference: card.reference }),
      ),
    ).toMatchObject({ status: "found", state: "live", path: "notes/plan.md" });
    expect(
      await sessions.run(listed, (binding) =>
        new VersionedLiveAdapter(binding.client, binding.workspace, {
          workspaceId: copy.workspaceId,
        }).resolveWorkReference({
          workspaceId: copy.workspaceId,
          reference: ordersCard.reference,
        }),
      ),
    ).toMatchObject({ status: "found", target: table });
    const store = await openStore(listed);
    expect(
      (
        await store.query({
          datasetId: table.datasetId,
          revision: 3,
          revisionSha256: orders.revision.revisionSha256,
          operationId: orders.operations.list,
          input: {},
          idempotencyKey: "read",
        })
      ).result,
    ).toEqual([{ name: "Print order" }]);
    await store.close();
    await chats.close();
  },
  REAL_DAEMON_TEST_TIMEOUT_MS,
);
