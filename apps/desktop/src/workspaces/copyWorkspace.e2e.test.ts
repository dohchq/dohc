import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Layout, newCanvas, print } from "@dohc/workspace-contracts/canvas";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import type { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import { afterAll, beforeAll, expect, it } from "vitest";
import { requireEngineBinaryOrSkip } from "../testing/engineBinary";
import {
  createRealDaemonLifecycle,
  createRealDaemonWorkspaceSessions,
  REAL_DAEMON_TEST_TIMEOUT_MS,
} from "../testing/realDaemonWorkspaceSessions";
import { copyWorkspace } from "./copyWorkspace";
import { createWorkspaceFolderWithFreshness } from "./createWorkspaceFolder";
import { createLiveLinkedChatStore } from "./liveLinkedChatStore";
import { createTestScratch } from "./testTemp";
import { openUnlistedWorkspaceEngine } from "./unlistedWorkspaceEngine";

const engine = requireEngineBinaryOrSkip();
let lifecycle: ReturnType<typeof createRealDaemonLifecycle>;
let sessions: EngineWorkspaceSessions;

beforeAll(async () => {
  if (engine.missing) return;
  lifecycle = createRealDaemonLifecycle({ command: engine.require() });
  await lifecycle.start();
  sessions = createRealDaemonWorkspaceSessions(lifecycle);
}, REAL_DAEMON_TEST_TIMEOUT_MS);
afterAll(async () => {
  await sessions?.closeAll();
  await lifecycle?.stop();
});

it.skipIf(engine.missing)(
  "copies notes, a canvas and its Room into a workspace that opens on its own",
  async () => {
    const scratch = await createTestScratch("dohc-copy-e2e-");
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

    const source = openUnlistedWorkspaceEngine(sessions, old);
    await source.index();
    const reference = await source.makeReference({ kind: "file", path: "notes/plan.md" });
    expect(reference).not.toBeNull();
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
          ],
        }),
      ),
    );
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
        resolveReference: (wanted) =>
          sessions.run(listedOld, (binding) =>
            new VersionedLiveAdapter(binding.client, binding.workspace, {
              workspaceId: old.workspaceId,
            }).resolveWorkReference({ workspaceId: old.workspaceId, reference: wanted }),
          ),
        open: async (created) => openUnlistedWorkspaceEngine(sessions, created),
        register: () => undefined,
      },
      { rootPath: old.rootPath, destination: join(scratch, "new") },
    );
    expect(report).toMatchObject({ canvases: 1, widgetsLeft: 0, canvasesLeft: [] });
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
    expect(rooms).toEqual([
      expect.objectContaining({ id: layout.roomId, folderPath: dirname(path) }),
    ]);
    expect(layout.roomId).not.toBe(roomId);
    const [card] = layout.cards;
    if (!card) throw new Error("The canvas lost its widget.");
    expect(
      await sessions.run(listed, (binding) =>
        new VersionedLiveAdapter(binding.client, binding.workspace, {
          workspaceId: copy.workspaceId,
        }).resolveWorkReference({ workspaceId: copy.workspaceId, reference: card.reference }),
      ),
    ).toMatchObject({ status: "found", state: "live", path: "notes/plan.md" });
    await chats.close();
  },
  REAL_DAEMON_TEST_TIMEOUT_MS,
);
