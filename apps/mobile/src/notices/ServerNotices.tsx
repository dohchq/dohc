import { noticesWords } from "@dohc/interface-words/notices";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import type { LegendListRef, OnViewableItemsChangedInfo } from "@legendapp/list/react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Stack, useIsFocused } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { SettingsButton } from "../account/SettingsButton";
import { HeaderButton } from "../AndroidHeader";
import { useAccount } from "../account/AccountProvider";
import { useTheme } from "../theme";
import { HoldRow, RetryRow } from "../workspace/ListStates";
import { useServerUnreachable } from "../workspace/serverUnreachable";
import { AllClear, emptyStyles } from "./AllClear";
import { NeedsYouRow, useNeedsYou } from "./NeedsYouRow";
import { NoticeRow } from "./NoticeRow";
import { OfflineBand } from "./OfflineBand";
import { useNotices } from "./NoticesState";
import type { NoticeRecord } from "../server/notices";
import { noticePages, type PhoneNotice } from "./phoneNotice";
import { freeAnswer, useAnswerReveal } from "./useAnswerReveal";
import { useEndRoom } from "./useEndRoom";
import { useNoticeRows } from "./useNoticeRows";

// The account's Notices, and failures held on this phone. The header shows at once. An empty list says All clear only
// while the server's latest read caught up, never from the copy saved at the last launch, and no agent's question waits;
// after a failed read it keeps Try again. Questions that wait have one row over the list, which opens them (NeedsYou.tsx). A read that failed is a row here with its cause and Try again. Pulling down reads the list again.
// The rows on screen, only while Notices is, go to `see`, so a mention or an agent's question among them can read its
// message for Reply or Answer. Leaving Notices, or its unmounting, closes a row's answer and stops its reads.
export function ServerNotices() {
  const theme = useTheme();
  const { notices, unread, confirmed, readFailed, dismiss, setRead, markAllRead, refresh, see } =
    useNotices();
  const { top, bottom } = useSafeAreaInsets();
  const list = useRef<LegendListRef>(null);
  const { room, losing } = useEndRoom(
    list,
    Platform.OS === "ios" ? { top: top + BAR_HEIGHT, bottom } : { top: 0, bottom: 0 },
  );
  const { rows, motion, layout } = useNoticeRows(notices, losing);
  const [pulling, setPulling] = useState(false);
  const pull = useCallback(() => {
    setPulling(true);
    void refresh().finally(() => setPulling(false));
  }, [refresh]);
  const focused = useIsFocused();
  // The check lands as the list empties on screen, and is simply there when a visit or a reconnect finds it empty.
  const listed = useRef(false);
  useEffect(() => {
    listed.current = focused && rows.length > 0;
  }, [focused, rows]);
  const unreachable = useServerUnreachable() !== null;
  const onScreen = useRef<readonly string[]>([]);
  const isFocused = useRef(focused);
  isFocused.current = focused;
  // Unmounted, as when it loses focus, the screen wants nothing more, so its reads stop.
  useEffect(() => {
    see(focused ? onScreen.current : null);
    return () => see(null);
  }, [focused, see]);
  const { data, notices: records, workspaces, questions } = useAccount();
  // The open questions are read only while Notices, or Needs you over it, is on screen.
  useEffect(() => (focused ? questions?.want() : undefined), [focused, questions]);
  const needs = useNeedsYou();
  // A server too old to list questions can't say none waits, and neither can an answer still on this phone.
  const asked =
    needs.problem !== null
      ? "failed"
      : needs.unsupported || needs.outstanding || needs.questions.length > 0 || needs.truncated
        ? "some"
        : needs.confirmed
          ? "none"
          : "reading";
  // Keyed on the server's records, not the rows, so a wake, a read or an answer changing a row scans nothing again.
  const relayNotices = useSyncExternalStore(
    records?.subscribe ?? noSubscribe,
    useCallback(() => records?.state().notices ?? NO_RECORDS, [records]),
  );
  useEffect(() => {
    if (focused && data)
      data.prefetchPages(noticePages(relayNotices, workspaces, data.workspaceId), "notices");
  }, [focused, data, relayNotices, workspaces]);
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: OnViewableItemsChangedInfo<PhoneNotice>) => {
      onScreen.current = viewableItems.map(({ item }) => item.id);
      if (isFocused.current) see(onScreen.current);
    },
    [see],
  );
  // The list's keyboard view keeps the keyboard's room under the rows; this brings the open free answer's row above it.
  const answering = freeAnswer(rows);
  const { onItemSizeChanged } = useAnswerReveal({
    list,
    visit: answering?.visit ?? null,
    index: answering ? rows.findIndex((notice) => notice.id === answering.noticeId) : -1,
    focused,
  });
  const hasUnread = unread > 0;
  const options = useMemo(
    () => ({
      title: noticesWords.heading,
      headerRight:
        Platform.OS === "android"
          ? () => (
              <View style={styles.actions}>
                {hasUnread ? (
                  <HeaderButton label={noticesWords.markAllRead} onPress={markAllRead} />
                ) : null}
                <SettingsButton />
              </View>
            )
          : undefined,
    }),
    [hasUnread, markAllRead],
  );
  const renderItem = useCallback(
    ({ item }: { item: PhoneNotice }) => (
      <NoticeRow notice={item} onDismiss={dismiss} onSetRead={setRead} motion={motion} />
    ),
    [dismiss, setRead, motion],
  );
  return (
    <>
      <Stack.Screen options={options} />
      {Platform.OS === "ios" ? (
        <Stack.Toolbar placement="right">
          {hasUnread ? (
            <Stack.Toolbar.Button onPress={markAllRead}>
              {noticesWords.markAllRead}
            </Stack.Toolbar.Button>
          ) : null}
          <Stack.Toolbar.View hidesSharedBackground>
            <SettingsButton />
          </Stack.Toolbar.View>
        </Stack.Toolbar>
      ) : null}
      {/* A tap on Send or a choice reaches a row's answer with the keyboard up. */}
      <KeyboardAwareLegendList
        ref={list}
        data={rows}
        itemLayoutAnimation={layout}
        extraData={renderItem}
        onItemSizeChanged={onItemSizeChanged}
        keyExtractor={noticeKey}
        estimatedItemSize={128}
        style={{ backgroundColor: theme.bg }}
        contentContainerStyle={{
          paddingBottom: 24 + (Platform.OS === "android" ? bottom : 0) + room,
        }}
        contentInsetAdjustmentBehavior="automatic"
        scrollToOverflowEnabled
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        onScrollBeginDrag={dismissKeyboardOnDrag}
        keyboardShouldPersistTaps="handled"
        refreshing={pulling}
        onRefresh={pull}
        onViewableItemsChanged={onViewableItemsChanged}
        ListHeaderComponent={HEADER}
        ListFooterComponent={
          rows.length > 0 ? undefined : unreachable || (confirmed && asked === "some") ? (
            <View style={emptyStyles.empty}>
              <Text style={[emptyStyles.emptyText, { color: theme.ink }]}>
                {noticesWords.noOtherNotices}
              </Text>
            </View>
          ) : confirmed && asked === "none" ? (
            <AllClear lands={listed.current} />
          ) : readFailed || asked === "failed" ? (
            <RetryRow
              label={readFailed ? noticesWords.readFailed : noticesWords.questionsReadFailed}
              onRetry={() => void refresh()}
            />
          ) : (
            <HoldRow />
          )
        }
        renderItem={renderItem}
      />
    </>
  );
}

/** iOS's navigation bar with its large title folded away. */
const BAR_HEIGHT = 54;
const NO_RECORDS: readonly NoticeRecord[] = [];
const noSubscribe = () => () => undefined;
const noticeKey = (notice: PhoneNotice) => notice.id;
const dismissKeyboardOnDrag =
  Platform.OS === "android" ? () => void KeyboardController.dismiss() : undefined;
const HEADER = (
  <>
    <OfflineBand />
    <NeedsYouRow />
  </>
);

const styles = StyleSheet.create({
  actions: { flexDirection: "row", alignItems: "center" },
});
