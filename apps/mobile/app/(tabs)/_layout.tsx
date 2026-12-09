import { NativeTabs } from "expo-router/native-tabs";
import { File, Paths } from "expo-file-system";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { Platform, View } from "react-native";
import { useAccountStores } from "../../src/account/AccountProvider";
import { useWorkspaces, WorkspacesProvider } from "../../src/chats/Workspaces";
import { demoMode } from "../../src/demo";
import { useNoticesUnread } from "../../src/notices/NoticesState";
import { sampleBuild } from "../../src/sampleBuild";
import { views } from "../../src/server/workspaceData";
import { FeedNotice } from "../../src/workspace/FeedNotice";
import { useTheme } from "../../src/theme";

// The platform's own tab bar: Liquid Glass on iOS 26, Material on Android.
export default function TabsLayout() {
  return (
    <WorkspacesProvider>
      <Tabs />
    </WorkspacesProvider>
  );
}

const noUnsubscribe = () => undefined;
// The badge's number alone: a change to the chats or direct messages that keeps it renders nothing here.
const useServerChatsUnread = () => {
  const { data, direct } = useAccountStores();
  const subscribe = useCallback(
    (listener: () => void) => {
      const chats = data ? data.subscribe(views.chats, listener) : noUnsubscribe;
      const directs = direct ? direct.subscribe(listener) : noUnsubscribe;
      return () => {
        chats();
        directs();
      };
    },
    [data, direct],
  );
  const count = useCallback(() => {
    const workspaceUnread = (data?.state(views.chats).value ?? []).reduce(
      (sum, group) => sum + group.unreadCount,
      0,
    );
    const directState = direct?.state();
    const directUnread = directState?.live
      ? directState.conversations.reduce((sum, c) => (c.person.blocked ? sum : sum + c.unread), 0)
      : 0;
    return workspaceUnread + directUnread;
  }, [data, direct]);
  return useSyncExternalStore(subscribe, count);
};
const useChatsUnread = sampleBuild ? () => 0 : useServerChatsUnread;

function Tabs() {
  // Design review only: the time the first usable screen is drawn, for launch timings.
  useEffect(() => {
    if (demoMode !== "launch-plain" && demoMode !== "launch-plain-cold") return;
    requestAnimationFrame(
      () => void new File(Paths.document, "launch.json").write(JSON.stringify({ at: Date.now() })),
    );
  }, []);
  const theme = useTheme();
  const unread = useNoticesUnread();
  const { current } = useWorkspaces();
  const unreadCount =
    (current?.sections ?? [])
      .flatMap((section) => section.rows)
      .reduce((sum, row) => sum + (row.count ?? 0), 0) + useChatsUnread();
  // The bar renders again only for a new theme or badge number. Android's Material bar takes dohc's paper and ink, not
  // the system's own palette; iOS draws Liquid Glass.
  const tabs = useMemo(
    () => (
      <NativeTabs
        tintColor={theme.accent}
        backgroundColor={Platform.OS === "android" ? theme.panel : undefined}
        indicatorColor={theme.panel2}
        iconColor={Platform.OS === "android" ? theme.muted : undefined}
        labelStyle={Platform.OS === "android" ? { color: theme.muted } : undefined}
        rippleColor={`${theme.ink}1f`}
        badgeBackgroundColor={Platform.OS === "android" ? theme.danger : undefined}
        badgeTextColor={theme.bg}
      >
        <NativeTabs.Trigger name="(chats)">
          <NativeTabs.Trigger.Icon
            sf={{
              default: "bubble.left.and.bubble.right",
              selected: "bubble.left.and.bubble.right.fill",
            }}
            md="forum"
          />
          <NativeTabs.Trigger.Label>Chats</NativeTabs.Trigger.Label>
          {unreadCount > 0 ? (
            <NativeTabs.Trigger.Badge>{String(unreadCount)}</NativeTabs.Trigger.Badge>
          ) : null}
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="home">
          <NativeTabs.Trigger.Icon sf={{ default: "house", selected: "house.fill" }} md="home" />
          <NativeTabs.Trigger.Label>Home</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
        <NativeTabs.Trigger name="notices">
          <NativeTabs.Trigger.Icon
            sf={{ default: "bell", selected: "bell.fill" }}
            md="notifications"
          />
          <NativeTabs.Trigger.Label>Notices</NativeTabs.Trigger.Label>
          {unread > 0 ? (
            <NativeTabs.Trigger.Badge>{String(unread)}</NativeTabs.Trigger.Badge>
          ) : null}
        </NativeTabs.Trigger>
      </NativeTabs>
    ),
    [theme, unreadCount, unread],
  );
  return (
    <View style={{ flex: 1 }}>
      {tabs}
      {sampleBuild ? null : <FeedNotice />}
    </View>
  );
}
