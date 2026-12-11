/** Whether the open workspace takes owner writes (chat, files, sketches, live pages): never a joined workspace. */
export const writesIn = (data: { readonly joined: boolean } | null) =>
  data !== null && !data.joined;

export interface GroupChatAccess {
  readonly kind: "group" | "dm" | "agent";
  readonly channelWireId?: string;
  readonly access?: "read-write" | "read-only";
}

export const isWritableJoinedGroup = (group: GroupChatAccess | null | undefined): boolean =>
  group != null &&
  group.kind === "group" &&
  group.channelWireId !== undefined &&
  group.access === "read-write";

/** Per-Group chat write gate: owners use `writesIn`; joined Members need a reachable read-write Group with a wire ID. */
export const canWriteGroupChat = (
  data: { readonly joined: boolean } | null,
  group: GroupChatAccess | null | undefined,
): boolean => data !== null && (!data.joined || isWritableJoinedGroup(group));
