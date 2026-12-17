import { useMemo } from "react";
import { View } from "react-native";
import { useAccountStores } from "../../account/AccountProvider";
import { OwnerWritableStream, RoomStatus } from "../../conversation/ServerConversation";
import { canWriteGroupChat } from "../../server/phoneWrites";
import { views } from "../../server/workspaceData";
import { useView } from "../../workspace/useView";
import { currentHome, roomGroup, roomName, type RoomBinding } from "./room";

/** The shell resolves the marker on every render. Recheck its Group in this activation before opening chat. */
export function RoomConversation(room: RoomBinding & { readonly revalidating?: boolean }) {
  const { data, signIn } = useAccountStores();
  const current = currentHome(room, signIn, data);
  const chats = useView(current ? views.chats : null);
  const group = roomGroup(room, chats.state.value);
  const groupId = group?.id;
  const view = useMemo(() => (groupId ? views.stream(groupId) : null), [groupId]);
  const stream = useView(view);
  if (!current) return <RoomStatus />;
  if (!group || !stream.state.value) {
    const { state, retry } = group ? stream : chats;
    return (
      <RoomStatus
        loading={state.loading || state.fromCache || !state.value}
        retry={state.problem ? retry : undefined}
      />
    );
  }
  const value = stream.state.value;
  if (
    value.kind !== "stream" ||
    value.groupId !== group.id ||
    value.groupKind !== "group" ||
    !canWriteGroupChat(data, group)
  )
    return <RoomStatus />;
  return (
    <View
      style={{ flex: 1 }}
      pointerEvents={room.revalidating ? "none" : "auto"}
      aria-hidden={room.revalidating}
    >
      <OwnerWritableStream
        key={JSON.stringify([room.instance, room.canvasId, room.roomId, group.id])}
        groupId={group.id}
        name={roomName(room, group.name)}
        room={room.revalidating ? "revalidating" : "ready"}
      />
    </View>
  );
}
