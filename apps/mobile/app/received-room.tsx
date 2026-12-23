import { chatWords as chat, relativeTime } from "@dohc/interface-words/notices";
import { sharingWords as words } from "@dohc/interface-words/sharing";
import { canvasWords, workspaceWords } from "@dohc/interface-words/workspace";
import { LegendList } from "@legendapp/list/react-native";
import { useLocalSearchParams } from "expo-router";
import { useLayoutEffect, useState } from "react";
import { Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSignIn } from "../src/account/AccountProvider";
import { useVisible } from "../src/conversation/useVisible";
import { ActionPill } from "../src/notices/ActionPill";
import { signedInOnly } from "../src/sampleOnly";
import { requestGenerations, ServerError } from "../src/server/client";
import { readRoom, type RoomPage } from "../src/server/receivedRoom";
import { useTheme } from "../src/theme";
import { EmptyLine, HoldScreen, ScreenFailure } from "../src/workspace/ListStates";

function ReceivedRoom() {
  const { shareId } = useLocalSearchParams<{ shareId: string }>();
  const { origin, userId } = useSignIn();
  return <Room key={JSON.stringify([origin, userId, shareId])} shareId={shareId} />;
}

function Room({ shareId }: { shareId: string }) {
  const signIn = useSignIn();
  const visible = useVisible();
  const theme = useTheme();
  const { bottom } = useSafeAreaInsets();
  const [requests] = useState(() => requestGenerations());
  const [page, setPage] = useState<RoomPage | string | null>(null);
  const [before, setBefore] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  function refresh(cursor = before) {
    setPage(null);
    setBefore(cursor);
    setAttempt((n) => n + 1);
  }
  useLayoutEffect(() => {
    if (!visible) return;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      const { id, signal } = requests.nextAbortable();
      try {
        const result = await readRoom(signIn.client, shareId, before, signal);
        if (!requests.isLatest(id) || !signIn.isCurrent()) return;
        setPage(result);
        timer = setTimeout(load, 30_000);
      } catch (error) {
        if (requests.isLatest(id) && signIn.isCurrent())
          setPage(
            error instanceof ServerError && error.problem === "not-found"
              ? canvasWords.changedRoom
              : words.checkAccess,
          );
      }
    }
    void load();
    return () => {
      requests.abort();
      clearTimeout(timer);
      setPage(null);
    };
  }, [signIn, shareId, before, attempt, visible, requests]);

  if (!visible) return null;
  if (page === null) return <HoldScreen />;
  if (typeof page === "string") return <ScreenFailure text={page} onRetry={() => refresh()} />;
  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", padding: 12 }}>
        <ActionPill
          label={words.olderMessages}
          disabled={page.olderCursor === null}
          onPress={() => refresh(page.olderCursor)}
        />
        <ActionPill
          label={before === null ? canvasWords.refresh : chat.latest}
          onPress={() => refresh(null)}
        />
      </View>
      <LegendList
        key={before ?? "latest"}
        data={[...page.messages].reverse()}
        estimatedItemSize={72}
        alignItemsAtEnd
        initialScrollAtEnd
        maintainScrollAtEnd
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom: 12 }}
        keyExtractor={(item) => String(item.relaySeq)}
        ListEmptyComponent={<EmptyLine text={workspaceWords.noMessages} />}
        renderItem={({ item }) => (
          <View style={{ padding: 12, gap: 4 }}>
            <Text style={{ color: theme.muted }}>
              {words.roomAuthor(
                item.authorDisplayName,
                item.authorKind,
                item.authorOwnerDisplayName,
                item.linkAgent,
              )}{" "}
              · {relativeTime(item.createdAtMs)}
            </Text>
            <Text style={{ color: theme.ink, fontSize: 17 }}>
              {item.deletedAtMs !== undefined
                ? chat.messageDeleted
                : (item.body ?? words.omittedMessage)}
            </Text>
          </View>
        )}
      />
      <Text style={{ color: theme.muted, padding: 12, paddingBottom: bottom + 12 }}>
        {words.roomReadOnly}
      </Text>
    </View>
  );
}

export default signedInOnly(ReceivedRoom);
