import { chatWords as chat, relativeTime } from "@dohc/interface-words/notices";
import { sharingWords as words } from "@dohc/interface-words/sharing";
import { canvasWords, workspaceWords } from "@dohc/interface-words/workspace";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import { useLocalSearchParams, useNavigation, usePreventRemove } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppState, Platform, ScrollView, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSignIn } from "../src/account/AccountProvider";
import { confirm } from "../src/confirm";
import { Dock, dockOffset } from "../src/conversation/Composer";
import { useShowing, useVisible } from "../src/conversation/useVisible";
import { ActionPill } from "../src/notices/ActionPill";
import { signedInOnly } from "../src/sampleOnly";
import { requestGenerations, ServerError } from "../src/server/client";
import { newFileRequestId } from "../src/server/fileWrites";
import { postRoom, readRoom, type RoomPage, type RoomPost } from "../src/server/receivedRoom";
import { useTheme } from "../src/theme";
import { TOUCH } from "../src/touch";
import { useLatest } from "../src/useLatest";
import { EmptyLine, HoldScreen, ScreenFailure } from "../src/workspace/ListStates";

function ReceivedRoom() {
  const { shareId } = useLocalSearchParams<{ shareId: string }>();
  const signIn = useSignIn();
  // Even a new sign-in to the same account starts with an empty Room composer.
  const [session, setSession] = useState({ signIn, id: 0 });
  if (session.signIn !== signIn) setSession({ signIn, id: session.id + 1 });
  return <Room key={JSON.stringify([session.id, shareId])} shareId={shareId} />;
}

function Room({ shareId }: { shareId: string }) {
  const signIn = useSignIn();
  const visible = useVisible();
  const navigation = useNavigation();
  const theme = useTheme();
  const { bottom } = useSafeAreaInsets();
  const [composerHeight, setComposerHeight] = useState(90);
  const [requests] = useState(() => requestGenerations());
  const [page, setPage] = useState<RoomPage | "failed" | "gone" | null>(null);
  const [before, setBefore] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [sent, setSent] = useState(false);
  const [draft, setDraft] = useState<string | RoomPost>("");
  const currentDraft = useLatest(draft);
  const pending = typeof draft !== "string";
  const text = pending ? draft.body : draft;
  const size = new TextEncoder().encode(text).byteLength;
  const tooLong = size > 65536;
  // A message on its way. Hiding the Room ends its reads, never this: the server answers it, or it times out.
  const sending = useRef(false);
  const check = useRef<number | null>(null);
  const [checking, setChecking] = useState(false);
  const stopReading = useCallback(() => {
    requests.abort();
    check.current = null;
    setChecking(false);
  }, [requests]);
  const cancelRetry = useCallback(() => {
    if (check.current !== null) stopReading();
  }, [stopReading]);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const showing = useShowing(visible && !leaving);
  const discarding = useRef<object | null>(null);
  // After confirmation, keep queued presses out until the cleared draft or departure commits.
  useLayoutEffect(() => {
    discarding.current = null;
  }, [draft, visible, leaving]);
  useLayoutEffect(() => {
    if (!visible) return;
    // A blur and return can both arrive before React commits a hidden screen.
    const interrupt = () => {
      discarding.current = null;
      cancelRetry();
    };
    const unlisten = navigation.addListener("blur", interrupt);
    const app = AppState.addEventListener("change", (state) => {
      if (state !== "active") interrupt();
    });
    // An Android dialog can take window focus without hiding the Room.
    const blur = Platform.OS === "android" ? AppState.addEventListener("blur", cancelRetry) : null;
    return () => {
      unlisten();
      app.remove();
      blur?.remove();
    };
  }, [navigation, visible, cancelRetry]);
  function watchDraft() {
    const shown = showing();
    return () =>
      shown() &&
      navigation.isFocused() &&
      AppState.currentState === "active" &&
      signIn.isCurrent() &&
      currentDraft.current === draft;
  }
  async function discard(repeat?: () => void) {
    const current = watchDraft();
    if (discarding.current || !current()) return;
    const question = {};
    discarding.current = question;
    cancelRetry();
    const yes = await confirm({
      title: chat.discardTitle,
      message: sending.current ? chat.mayStillSend : pending ? chat.maySend : undefined,
      confirm: chat.discard,
      destructive: true,
    });
    if (discarding.current !== question) return;
    if (!yes || !current()) {
      discarding.current = null;
      return;
    }
    if (repeat) setLeaving(() => repeat);
    else setDraft("");
  }
  usePreventRemove(!!text && !leaving, ({ repeat }) => void discard(repeat));
  useEffect(() => leaving?.(), [leaving]);
  function refresh(cursor = before) {
    stopReading();
    setPage(null);
    setBefore(cursor);
    setAttempt((n) => n + 1);
  }
  const load = useCallback(
    async (purpose: "refresh" | "retry" = "refresh") => {
      if (sending.current || check.current !== null || !signIn.isCurrent()) return;
      const { id, signal } = requests.nextAbortable();
      if (purpose === "retry") {
        check.current = id;
        setChecking(true);
      }
      try {
        const result = await readRoom(signIn.client, shareId, before, signal);
        if (!requests.isLatest(id) || !signIn.isCurrent()) return;
        setPage(result);
        setSent(false);
        if (purpose === "retry" && result.canPost) return id;
      } catch (error) {
        if (requests.isLatest(id) && signIn.isCurrent())
          setPage(
            error instanceof ServerError && error.problem === "not-found" ? "gone" : "failed",
          );
      } finally {
        if (check.current === id) {
          check.current = null;
          setChecking(false);
        }
      }
    },
    [signIn, shareId, before, requests],
  );
  useLayoutEffect(() => {
    if (!visible) return;
    void load();
    return () => {
      stopReading();
      setPage(null);
    };
  }, [attempt, visible, load, stopReading]);
  useLayoutEffect(() => {
    if (!page || typeof page === "string" || checking) return;
    const timer = setTimeout(() => void load(), 30_000);
    return () => clearTimeout(timer);
  }, [page, checking, load]);

  async function send() {
    const current = watchDraft();
    const allowed = () => !discarding.current && current();
    if (sending.current || check.current !== null || tooLong || !text.trim() || !allowed()) return;
    if (pending) {
      const writable = await load("retry");
      if (writable === undefined || !requests.isLatest(writable) || !allowed()) return;
    }
    const post = pending ? draft : { id: newFileRequestId(), body: text };
    sending.current = true;
    setDraft(post);
    setPage(null);
    requests.abort();
    try {
      await postRoom(signIn.client, shareId, post);
      if (!signIn.isCurrent()) return;
      setSent(true);
      setDraft("");
    } catch {
      // Only an explicit retry may resubmit the same text and receipt ID.
    } finally {
      sending.current = false;
      if (signIn.isCurrent()) refresh(null);
    }
  }
  if (!visible) return null;
  if (page === null) return <HoldScreen />;
  // Access can end while someone types or waits for a receipt. Keep their words selectable.
  const canRetry = pending && (page === "failed" || (typeof page === "object" && page.canPost));
  const held = !!text && (
    <>
      <ScrollView nestedScrollEnabled style={{ maxHeight: 220 }} contentContainerStyle={{ gap: 8 }}>
        <Text style={{ color: theme.muted, fontSize: 17 }}>
          {!pending ? words.unsentPost : canRetry ? words.pendingPost : words.pendingPostNoAccess}
        </Text>
        <Text selectable style={{ color: theme.ink, fontSize: 17 }}>
          {text}
        </Text>
      </ScrollView>
      <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: 16 }}>
        <ActionPill destructive label={chat.discard} onPress={() => void discard()} />
        {canRetry && (
          <ActionPill label={words.retryPost} busy={checking} onPress={() => void send()} />
        )}
      </View>
    </>
  );
  if (typeof page === "string") {
    const problem = page === "gone" ? canvasWords.changedRoom : words.roomReadFailed;
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.bg }}
        contentContainerStyle={{ flexGrow: 1, paddingBottom: bottom + 12 }}
      >
        <ScreenFailure
          status={page}
          text={sent ? `${words.postSent} ${problem}` : problem}
          retryLabel={canvasWords.refresh}
          onRetry={() => refresh()}
        />
        {held && <View style={{ gap: 12, paddingHorizontal: 12 }}>{held}</View>}
      </ScrollView>
    );
  }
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
        {page.canPost && !pending ? (
          <View style={{ gap: 8 }}>
            {tooLong && <Text style={{ color: theme.danger }}>{words.longPost(size)}</Text>}
            <TextInput
              multiline
              value={text}
              onChangeText={(next) => setDraft((old) => (typeof old === "string" ? next : old))}
              placeholder={chat.messageTo(chat.room)}
              placeholderTextColor={theme.muted}
              style={{ minHeight: TOUCH, maxHeight: 120, color: theme.ink, fontSize: 17 }}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 16 }}>
              <ActionPill
                label={chat.send}
                disabled={tooLong || !text.trim()}
                onPress={() => void send()}
              />
            </View>
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            {!page.canPost && <Text style={{ color: theme.muted }}>{words.roomReadOnly}</Text>}
            {held}
          </View>
        )}
      </Dock>
    </View>
  );
}

export default signedInOnly(ReceivedRoom);
