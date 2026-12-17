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
