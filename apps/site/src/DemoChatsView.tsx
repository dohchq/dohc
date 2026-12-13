import type { DesktopUserSettings } from "../../desktop/src/settings/userSettings";
import { chatEditorPath } from "../../desktop/src/renderer/shell/chatsNav";
import { CHATS_TAB_PATH } from "../../desktop/src/renderer/workbench/workbenchState";
import { ChatsView, type ChatsNav } from "../../desktop/src/renderer/workbench/ChatsView";
import { ExplorerChatsSection } from "../../desktop/src/renderer/workbench/ExplorerChatsSection";
import { ReactionStoreProvider } from "../../desktop/src/renderer/workbench/reactionStore";

export type DemoChatsViewProps = {
  workspaceId: string;
  navKey: number;
  onOpenInTab: ((nav: ChatsNav | null) => void) | undefined;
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

export default function DemoChatsView({
  navKey,
  initialNav,
  onOpenInTab,
  ...props
}: DemoChatsViewProps) {
  const path = initialNav && chatEditorPath(initialNav);
  const conversation = (
    <ChatsView
      {...props}
      key={navKey}
      {...(initialNav ? { initialNav } : {})}
      {...(onOpenInTab && path ? { variant: "page", editorTabPath: path, onOpenInTab } : {})}
    />
  );
  const selected = path !== null && path !== CHATS_TAB_PATH;
  return (
    <ReactionStoreProvider workspaceId={props.workspaceId}>
      {onOpenInTab ? (
        <ChatsView
          {...props}
          variant="page"
          editorTabPath={CHATS_TAB_PATH}
          onOpenInTab={onOpenInTab}
          onShowPosts={() => onOpenInTab(null)}
          selectedNav={initialNav ?? undefined}
          conversation={selected ? conversation : null}
          suspendPolling={selected}
        />
      ) : (
        conversation
      )}
    </ReactionStoreProvider>
  );
}
