import type { DesktopUserSettings } from "../../desktop/src/settings/userSettings";
import { ChatsView, type ChatsNav } from "../../desktop/src/renderer/workbench/ChatsView";
import { ExplorerChatsSection } from "../../desktop/src/renderer/workbench/ExplorerChatsSection";
import { ReactionStoreProvider } from "../../desktop/src/renderer/workbench/reactionStore";

export type DemoChatsViewProps = {
  workspaceId: string;
  navKey: number;
  initialNav: ChatsNav | null;
  onOpenFileChat: (thread: { path: string | null }) => void;
  onOpenPath: (path: string) => void;
  onError: (message: string, cause?: unknown, retry?: (() => void) | null) => void;
  onNotice: (message: string, undo?: () => void) => void;
  userSettings: DesktopUserSettings;
  mentionCandidates: Array<{
    id: string;
    kind: "user" | "agent";
    handle: string;
    label: string;
    description: string;
  }>;
};

export function DemoExplorerChatsSection(props: {
  workspaceId: string;
  chats: Array<{
    channelId: string;
    kind: "agent" | "channel";
    title: string;
    unreadCount: number;
  }>;
  userSettings: DesktopUserSettings;
  onOpenChat: (nav: ChatsNav) => void;
  onOpenAllChats: () => void;
}) {
  return (
    <ExplorerChatsSection
      workspaceId={props.workspaceId}
      chatsEnabled
      chats={props.chats}
      userSettings={props.userSettings}
      agentFilter={{
        hasSettings: true,
        settingsAgents: [],
        personalRosterHolds: () => null,
        inJoinedWorkspace: false,
        joinedEnded: false,
      }}
      onOpenChat={props.onOpenChat}
      onOpenAllChats={props.onOpenAllChats}
    />
  );
}

export default function DemoChatsView(props: DemoChatsViewProps) {
  return (
    <ReactionStoreProvider workspaceId={props.workspaceId}>
      <ChatsView
        key={props.navKey}
        workspaceId={props.workspaceId}
        {...(props.initialNav ? { initialNav: props.initialNav } : {})}
        onOpenFileChat={props.onOpenFileChat}
        onOpenPath={props.onOpenPath}
        onError={props.onError}
        onNotice={props.onNotice}
        userSettings={props.userSettings}
        mentionCandidates={props.mentionCandidates}
      />
    </ReactionStoreProvider>
  );
}
