import type { LinkedChatStore } from "@dohc/workspace-contracts/engine";

export async function readOwnerGroupNames(
  workspaceId: string,
  store: Pick<LinkedChatStore, "listChannels" | "getChannelWireId">,
) {
  const names = new Map<string, string>();
  for (const channel of await store.listChannels({ workspaceId })) {
    if (channel.kind !== "channel") continue;
    // Older stores omit the canonical wire ID. An explicit null means no mapping.
    const wireId =
      channel.wireId === undefined
        ? await store.getChannelWireId({ workspaceId, channelId: channel.id })
        : channel.wireId;
    if (wireId) names.set(wireId, channel.name);
  }
  return names;
}
