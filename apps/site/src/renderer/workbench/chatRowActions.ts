import { bridge } from "../../../../desktop/src/renderer/bridge";
import { ipcErrorMessage } from "../../../../desktop/src/renderer/ipcError";
import { chatReadHolds } from "./chatReadHolds";

// What a chat row's Mark as read and Archive do, from the Chats tab or the sidebar.
type Report = {
  onError: (message: string, cause?: unknown, retry?: () => void) => void;
  onNotice?: ((message: string, undo?: () => void) => void) | undefined;
};

export async function setChatArchived(
  input: { workspaceId: string; channelId: string; label: string; archived: boolean } & Report,
): Promise<void> {
  const { workspaceId, channelId, label, archived } = input;
  try {
    await bridge().setChatArchived({
      workspaceId,
      channelId,
      state: archived ? "archived" : "active",
    });
    if (archived) {
      input.onNotice?.(
        `Archived ${label}`,
        () => void setChatArchived({ ...input, archived: false }),
      );
    }
  } catch (error) {
    input.onError(
      ipcErrorMessage(
        error,
        archived ? `dohc could not archive ${label}.` : `dohc could not unarchive ${label}.`,
      ),
      error,
      () => void setChatArchived(input),
    );
  }
}

// Marks every thread in a chat read, as opening each one would. `current` is false once the
// workspace that asked is no longer shown, so its failure files nothing.
export async function markChatRead(
  input: { workspaceId: string; channelId: string; label: string; current: () => boolean } & Report,
): Promise<void> {
  const { workspaceId, channelId, label } = input;
  const read = chatReadHolds().hold(workspaceId, channelId);
  try {
    const lanes = await Promise.all(
      (["posts", "chat"] as const).map((lane) =>
        bridge().listChannelThreads({ workspaceId, channelId, lane }),
      ),
    );
    const marks = await Promise.allSettled(
      lanes
        .flatMap(({ threads }) => threads)
        .filter((thread) => thread.unreadCount > 0)
        .map((thread) =>
          bridge().markChatThreadRead({
            workspaceId,
            threadId: thread.id,
            upToSequence: thread.messageCount,
          }),
        ),
    );
    for (const mark of marks) if (mark.status === "rejected") throw mark.reason;
    read.landed();
  } catch (error) {
    read.failed();
    if (!input.current()) return;
    input.onError(
      ipcErrorMessage(error, `dohc could not mark ${label} as read.`),
      error,
      () => void markChatRead(input),
    );
  }
}
