import { chatWords as chat, noticesWords, relativeTime } from "@dohc/interface-words/notices";
import { sharingWords as words } from "@dohc/interface-words/sharing";
import { canvasWords, workspaceWords } from "@dohc/interface-words/workspace";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import { useLocalSearchParams, usePreventRemove } from "expo-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Platform, ScrollView, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSignIn } from "../src/account/AccountProvider";
import { confirm } from "../src/confirm";
import { Dock, dockOffset } from "../src/conversation/Composer";
import { useVisible } from "../src/conversation/useVisible";
import { ActionPill } from "../src/notices/ActionPill";
import { signedInOnly } from "../src/sampleOnly";
import { requestGenerations, ServerError } from "../src/server/client";
import { newFileRequestId } from "../src/server/fileWrites";
import { postRoom, readRoom, type RoomPage, type RoomPost } from "../src/server/receivedRoom";
import { useTheme } from "../src/theme";
import { TOUCH } from "../src/touch";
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
  const [composerHeight, setComposerHeight] = useState(90);
  const [requests] = useState(() => requestGenerations());
  const [page, setPage] = useState<RoomPage | string | null>(null);
  const [before, setBefore] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [text, setText] = useState("");
  const [pending, setPending] = useState<RoomPost | null>(null);
  const size = new TextEncoder().encode(text).byteLength;
  const tooLong = size > 65536;
  const sending = useRef(false);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const discard = () =>
    confirm({
      title: chat.discardTitle,
      message: pending ? chat.maySend : undefined,
      confirm: chat.discard,
      destructive: true,
    });
  usePreventRemove(!!text && !leaving, ({ repeat }) => {
    void discard().then((yes) => {
      if (yes) setLeaving(() => repeat);
    });
  });
  useEffect(() => leaving?.(), [leaving]);
  function refresh(cursor = before) {
    setPage(null);
    setBefore(cursor);
    setAttempt((n) => n + 1);
  }
  useLayoutEffect(() => {
    if (!visible) return;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      if (sending.current) return;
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
      sending.current = false;
      setPage(null);
    };
  }, [signIn, shareId, before, attempt, visible, requests]);

  async function send() {
    if (sending.current || tooLong || !text.trim() || !signIn.isCurrent()) return;
    const draft = pending ?? { id: newFileRequestId(), body: text };
    sending.current = true;
    setPending(draft);
    setPage(null);
    const { id, signal } = requests.nextAbortable();
    try {
      await postRoom(signIn.client, shareId, draft, signal);
      if (!requests.isLatest(id) || !signIn.isCurrent()) return;
      setPending(null);
      setText("");
    } catch {
      // Only an explicit retry may resubmit the same text and receipt ID.
    } finally {
      if (requests.isLatest(id) && signIn.isCurrent()) {
        sending.current = false;
        refresh(null);
      }
    }
  }
  if (!visible) return null;
  if (page === null) return <HoldScreen />;
  const discardButton = (
    <ActionPill
      destructive
      label={chat.discard}
      onPress={() =>
        void discard().then((yes) => {
          if (!yes) return;
          setText("");
          setPending(null);
        })
      }
    />
  );
  // Access can end while someone types. Keep their words on screen to copy.
  const unsent = !!text && (
    <>
      <ScrollView style={{ maxHeight: 120 }}>
        <Text selectable style={{ color: theme.ink, fontSize: 17 }}>
          {text}
        </Text>
      </ScrollView>
      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>{discardButton}</View>
    </>
  );
  if (typeof page === "string")
    return (
      <View style={{ flex: 1, backgroundColor: theme.bg }}>
        <ScreenFailure text={page} onRetry={() => refresh()} />
        {unsent && (
          <View style={{ gap: 8, padding: 12, paddingBottom: bottom + 12 }}>{unsent}</View>
        )}
      </View>
    );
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
      <KeyboardAwareLegendList
        key={before ?? "latest"}
        data={[...page.messages].reverse()}
        estimatedItemSize={72}
        alignItemsAtEnd
        initialScrollAtEnd
        maintainScrollAtEnd
        keyboardOffset={Math.max(0, dockOffset(bottom).opened)}
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: composerHeight + 12 }}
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
      <Dock onLayoutHeight={setComposerHeight}>
        {page.canPost ? (
          <View style={{ gap: 8 }}>
            {pending && <Text style={{ color: theme.muted }}>{words.pendingPost}</Text>}
            {tooLong && <Text style={{ color: theme.danger }}>{words.longPost(size)}</Text>}
            <TextInput
              multiline
              editable={!pending}
              value={pending?.body ?? text}
              onChangeText={setText}
              placeholder={chat.messageTo(chat.room)}
              placeholderTextColor={theme.muted}
              style={{ minHeight: TOUCH, maxHeight: 120, color: theme.ink, fontSize: 17 }}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 16 }}>
              {pending && discardButton}
              <ActionPill
                label={pending ? noticesWords.tryAgain : chat.send}
                disabled={tooLong || !text.trim()}
                onPress={() => void send()}
              />
            </View>
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.muted }}>{words.roomReadOnly}</Text>
            {unsent}
          </View>
        )}
      </Dock>
    </View>
  );
}

export default signedInOnly(ReceivedRoom);
