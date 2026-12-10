// Whether a signed-in build may write to chats: the composer, New post, and Send and Discard on messages waiting on this
// phone. Off until a published desktop build includes #3836, which keeps each account's read place in a thread as an
// owner-private record; a desktop without it shouldn't meet the phone's writes. Ice decides when this turns on.
//
// Every write control reads this one value; a chat reads it through the account (`AccountStores.writesOn`). A build
// made with EXPO_PUBLIC_DOHC_PHONE_WRITES=1, as a real-server simulator round is, turns it on; any other signed-in
// build stays read-only. The sample build keeps it off: its account turns its chats' writes on over its own in-memory
// outbox (src/account/SampleAccount.tsx), which never reaches a server.
export const phoneWrites = process.env.EXPO_PUBLIC_DOHC_PHONE_WRITES === "1";

/** Whether the open workspace takes owner writes (chat, files, sketches, live pages): never a joined workspace. */
export const writesIn = (data: { readonly joined: boolean } | null, enabled = phoneWrites) =>
  enabled && data !== null && !data.joined;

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
  enabled = phoneWrites,
): boolean => enabled && data !== null && (!data.joined || isWritableJoinedGroup(group));
