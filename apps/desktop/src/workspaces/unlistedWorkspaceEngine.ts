import { setTimeout as delay } from "node:timers/promises";
import { isWorkspaceUpdatingRefusal, VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import type { EngineWorkspaceSessions } from "@dohc/workspace-engine-client/daemon";
import type { UnlistedWorkspaceEngine } from "./copyWorkspace";
import type { CreatedWorkspace } from "./createWorkspaceFolder";
import type { LocalDatasetHost } from "./localDatasetHost";
import { missingAsNull } from "./folderReference";
import { createLiveLinkedChatStore } from "./liveLinkedChatStore";

const INDEX_LIMIT_MS = 15 * 60_000;
const DEGRADED_LIMIT_MS = 60_000;

/** Waits until the engine has recorded every file in the folder. A large one takes minutes. */
export async function indexFolder(
  adapter: Pick<VersionedLiveAdapter, "reconcileCapture" | "flushCapture">,
  signal?: AbortSignal,
  folder = "the new folder",
): Promise<void> {
  const deadline = performance.now() + INDEX_LIMIT_MS;
  let degradedSince: number | null = null;
  let scanned = false;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const pass = await (scanned ? adapter.flushCapture() : adapter.reconcileCapture());
      scanned = true;
      if (pass.settled) return;
      if (!pass.degraded) degradedSince = null;
      else degradedSince ??= performance.now();
    } catch (error) {
      if (!isWorkspaceUpdatingRefusal(error)) throw error;
    }
    const now = performance.now();
    if (now > deadline || (degradedSince !== null && now - degradedSince > DEGRADED_LIMIT_MS))
      throw new Error(
        `dohc could not finish reading ${folder}. Check it for a folder that is now a link, or files dohc can't open, then try again.`,
      );
    await delay(250, undefined, signal ? { signal } : {});
  }
}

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
    index: (signal) => run((adapter) => indexFolder(adapter, signal)),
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
