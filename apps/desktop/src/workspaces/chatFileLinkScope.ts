import {
  ownedChatFileLinkScope,
  type ChatFileLinkScope,
} from "@dohc/automation-executor/chat-file-link-scope";
import type { ChatChannel } from "@dohc/workspace-contracts/engine";
import type { RegistryEntry } from "./registryStore";
import { joinedSharedChannelForWireId } from "./sharedChannels";

export {
  hasChatFileLink,
  refuseChatFileLinks,
} from "@dohc/automation-executor/chat-file-link-scope";

export type RoomWorkspace = Pick<
  RegistryEntry,
  "remote" | "pausedRemote" | "shareView" | "sharedChannels" | "shareRoster"
>;

export function isLocalRoomHome(workspace: RoomWorkspace | null) {
  return !!workspace && !workspace.remote && !workspace.pausedRemote && !workspace.shareView;
}

// A local agent can work across the home. A room with other readers cannot grant that access.
export function assertPrivateRoom(workspace: RoomWorkspace | null, wireId: string): void {
  const roster = workspace?.shareRoster;
  if (
    !workspace ||
    workspace.shareView !== undefined ||
    ((workspace.remote || workspace.pausedRemote) && !roster?.grants) ||
    roster?.grants === null ||
    roster?.grants.some((g) => g.status === "active" && g.selector.kind === "workspace") ||
    roster?.links.some((link) => !link.ended && link.grant.selector.kind === "workspace") ||
    chatFileLinkScope(workspace, { kind: "channel" }, wireId).kind !== "any"
  )
    throw new Error("You can only ask a local agent in a private room.");
}

export function chatFileLinkScope(
  workspace: Pick<RegistryEntry, "sharedChannels" | "shareRoster">,
  channel: Pick<ChatChannel, "kind" | "folderPath"> | null,
  channelWireId: string | null,
): ChatFileLinkScope {
  const joined =
    channel === null || channel.kind !== "channel" || channelWireId === null
      ? null
      : joinedSharedChannelForWireId(workspace.sharedChannels, channelWireId);
  if (joined) return { kind: "shared", shares: [channel?.folderPath ? [channel.folderPath] : []] };
  return ownedChatFileLinkScope(workspace.shareRoster, channel, channelWireId);
}
