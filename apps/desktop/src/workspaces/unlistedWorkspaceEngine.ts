import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import type { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import type { UnlistedWorkspaceEngine } from "./copyWorkspace";
import type { CreatedWorkspace } from "./createWorkspaceFolder";
import type { LocalDatasetHost } from "./localDatasetHost";
import { missingAsNull } from "./folderReference";
import { createLiveLinkedChatStore } from "./liveLinkedChatStore";

/** Opens a workspace dohc doesn't list yet. Close it before listing it, so the
 * listed workspace opens with its own attachment. */
export function openUnlistedWorkspaceEngine(
  sessions: EngineWorkspaceSessions,
  created: CreatedWorkspace,
  openStore: (workspace: {
    workspaceId: string;
    rootPath: string;
    attachmentId: symbol;
  }) => Promise<Pick<LocalDatasetHost, "startWithRecords" | "close">>,
): UnlistedWorkspaceEngine {
  const { workspaceId, rootPath } = created;
  const workspace = { workspaceId, rootPath, attachmentId: Symbol(workspaceId) };
  const chats = createLiveLinkedChatStore(workspace, sessions);
  let store: ReturnType<typeof openStore> | null = null;
  const run = <T>(work: (adapter: VersionedLiveAdapter) => Promise<T>) =>
    sessions.run(workspace, (binding) =>
      work(new VersionedLiveAdapter(binding.client, binding.workspace, { workspaceId })),
    );
  return {
    index: () =>
      run(async (adapter) => {
        await adapter.reconcileCapture();
        await adapter.flushCapture();
      }),
    createRoom: async ({ name, folderPath }) => {
      const channel = await chats.createChannel({
        workspaceId,
        name,
        kind: "channel",
        type: "chat",
        folderPath,
      });
      // A Room made here has the same id on every computer.
      return channel.id;
    },
    makeReference: (target) =>
      missingAsNull(() =>
        run(
          async (adapter) => (await adapter.makeWorkReference({ workspaceId, target })).reference,
        ),
      ),
    startCollection: async (input) => {
      // The engine's open makes the folder the store goes in.
      store ??= run(async () => undefined).then(() => openStore(workspace));
      await (await store).startWithRecords(input);
    },
    close: async () => {
      try {
        await (await store?.catch(() => null))?.close();
      } finally {
        await sessions.closeWorkspace(workspace);
      }
    },
  };
}
