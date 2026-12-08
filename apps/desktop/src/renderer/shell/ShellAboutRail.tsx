import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { PanelsTopLeft, X } from "lucide-react";
import { memo, useEffect, useState, type ComponentProps, type ReactNode } from "react";
import type {
  ChatThreadRecord,
  SyncStatusResult,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { ErrorBoundary } from "../ErrorBoundary";
import { PreloadableFallback } from "../preloadableLazy";
import { AboutRail } from "../workbench/AboutRail";
import { FileCommentsReader } from "../workbench/FileCommentsReader";
import { isHistoryPaused } from "../workbench/EngineHistory";
import { PendingState } from "../ui/PendingState";
import { IconButton } from "../ui/controls";
import { SegmentedControl } from "../ui/SegmentedControl";
import { parseTab, setAboutWidth, type WorkbenchState } from "../workbench/workbenchState";
import { useAboutConversation } from "../workbench/aboutConversation";
import { chatsOffCopy } from "./capabilityOffCopy";
import {
  LazyAboutConversationPanel,
  LazyAboutFileChatsOff,
  LazyLinkedChatsPanel,
} from "./lazyViews";

type LinkedChatsPanelProps = ComponentProps<typeof LazyLinkedChatsPanel>;

// A conversation's Links read as About shows it; Access waits to be opened.
const CONVERSATION_SECTIONS_OPEN = { links: true, access: false };

// A file's chat opened from search, a mention or the graph. The shell mints
// one per hit and names the tab it belongs to, so the hit lives with the
// shell, not with this rail, and survives About being closed.
export type AboutSearchHit = {
  thread: ChatThreadRecord;
  focusMessageId?: string;
  tab: string | null;
  // Read by About's file panel. The shell drops a read hit once that panel
  // stops showing its thread, so it never hides the tab's own About after.
  read: boolean;
};

export type SidePaneChat = {
  path: string;
  title: string;
  openNonce: number;
  onOpenInTab: () => void;
  onClose: () => void;
  renderContent: () => ReactNode;
};

function SidePaneConversation({ renderContent }: Pick<SidePaneChat, "renderContent">) {
  return renderContent();
}

// The right side panel: About the active file or conversation. Every input is
// state or a stable callback, so a shell render that changes none of them
// skips it.
export const ShellAboutRail = memo(function ShellAboutRail(props: {
  wb: WorkbenchState;
  mutateWb: (updater: (state: WorkbenchState) => WorkbenchState) => void;
  captureAvailable: boolean;
  captureDecided: boolean;
  focusedTabPath: string | null;
  syncStatus: SyncStatusResult | null;
  workspaceId: string;
  versionId?: string | null;
  versionPending?: boolean;
  activeDocumentPath: string | null;
  aboutTabOpen: boolean;
  shareView: NonNullable<WorkspaceSummary["shareView"]> | null;
  // Why this person cannot comment on files in a shared view.
  fileCommentsClosed?: string | undefined;
  searchChatTarget: AboutSearchHit | null;
  onSearchHitRead: () => void;
  onSearchHitClosed: () => void;
  openPathWithHeading: NonNullable<LinkedChatsPanelProps["onOpenPath"]>;
  onChatsThreadRead: LinkedChatsPanelProps["onThreadRead"];
  reportFailureMessage: LinkedChatsPanelProps["onError"];
  onAgentWaitsForTrust?: LinkedChatsPanelProps["onAgentWaitsForTrust"];
  historyRevision: number;
  openMoment: NonNullable<LinkedChatsPanelProps["history"]>["onOpenMoment"];
  openHistory: NonNullable<LinkedChatsPanelProps["history"]>["onOpenHistory"];
  // Changes whenever the open file re-reads: history growth, a version
  // switch, or a share mount's pull.
  linksRevision: number;
  openPathAtLine: LinkedChatsPanelProps["links"]["onOpenLink"];
  openChatMention: NonNullable<LinkedChatsPanelProps["links"]["onOpenChat"]>;
  aboutNotices: LinkedChatsPanelProps["notices"];
  accessContext: LinkedChatsPanelProps["accessContext"];
  // A page's strip asks About to open its Access or Comments.
  focusSection?: LinkedChatsPanelProps["focusSection"];
  onFocusSectionHandled?: LinkedChatsPanelProps["onFocusSectionHandled"];
  // Incremented when an inline Markdown comment action asks About to open.
  fileCommentRequestNonce?: number;
  onFileCommentRequestHandled?: () => void;
  sidePaneChat?: SidePaneChat | null;
}) {
  const {
    wb,
    mutateWb,
    captureAvailable,
    captureDecided,
    focusedTabPath,
    syncStatus,
    workspaceId,
    versionId,
    versionPending,
    activeDocumentPath,
    aboutTabOpen,
    shareView,
    fileCommentsClosed,
    searchChatTarget,
    onSearchHitRead,
    onSearchHitClosed,
    openPathWithHeading,
    onChatsThreadRead,
    reportFailureMessage,
    onAgentWaitsForTrust,
    historyRevision,
    openMoment,
    openHistory,
    linksRevision,
    openPathAtLine,
    openChatMention,
    aboutNotices,
    accessContext,
    focusSection,
    onFocusSectionHandled,
    fileCommentRequestNonce = 0,
    onFileCommentRequestHandled,
    sidePaneChat,
  } = props;
  // A conversation tab's page says what About shows for it. A shared view
  // has no conversations, so its About stays on files. A chat search hit
  // opens its file's chat here, on the tab it belongs to, which the shell
  // names and drops once focus leaves it. Only that tab's About shows the hit,
  // and the file panel reads it once.
  const showsSearchHit = searchChatTarget !== null && searchChatTarget.tab === focusedTabPath;
  const pendingHit = showsSearchHit && !searchChatTarget.read ? searchChatTarget : null;
  const sectionRequest =
    focusSection?.workspaceId === workspaceId && focusSection.path === activeDocumentPath
      ? `${focusSection.path}:${focusSection.id}:${focusSection.nonce}`
      : null;
  const openRequest = sidePaneChat
    ? `${workspaceId}:${sidePaneChat.path}:${sidePaneChat.openNonce}`
    : null;
  const [rail, setRail] = useState<{
    mode: "conversation" | "about";
    openRequest: string | null;
    sectionRequest: string | null;
    pendingHit: AboutSearchHit | null;
    commentRequest: number;
  }>({
    mode: "about",
    openRequest: null,
    sectionRequest: null,
    pendingHit: null,
    commentRequest: 0,
  });
  if (
    rail.openRequest !== openRequest ||
    rail.sectionRequest !== sectionRequest ||
    rail.pendingHit !== pendingHit ||
    rail.commentRequest !== fileCommentRequestNonce
  ) {
    const aboutRequested =
      (sectionRequest !== null && rail.sectionRequest !== sectionRequest) ||
      (pendingHit !== null && rail.pendingHit !== pendingHit) ||
      (fileCommentRequestNonce > 0 && rail.commentRequest !== fileCommentRequestNonce);
    const mode =
      openRequest === null || aboutRequested
        ? "about"
        : openRequest !== rail.openRequest
          ? "conversation"
          : rail.mode;
    setRail({
      mode,
      openRequest,
      sectionRequest,
      pendingHit,
      commentRequest: fileCommentRequestNonce,
    });
  }
  useEffect(() => {
    if (fileCommentRequestNonce > 0 && rail.commentRequest === fileCommentRequestNonce) {
      onFileCommentRequestHandled?.();
    }
  }, [fileCommentRequestNonce, onFileCommentRequestHandled, rail.commentRequest]);
  const showingConversation = sidePaneChat != null && rail.mode === "conversation";
  const tab = parseTab(focusedTabPath);
  const conversationTab =
    !shareView &&
    !showsSearchHit &&
    tab?.kind === "chat" &&
    (tab.target.kind === "channel" || tab.target.kind === "dm");
  const published = useAboutConversation(
    workspaceId,
    conversationTab && !showingConversation ? focusedTabPath : null,
  );
  const conversation = conversationTab ? published : null;
  const [conversationSections, setConversationSections] = useState(CONVERSATION_SECTIONS_OPEN);
  const loading = <PendingState layout="panel" label="Loading About…" />;
  return (
    <AboutRail
      width={wb.aboutWidth}
      onWidthChange={(width) => mutateWb((state) => setAboutWidth(state, width))}
      {...(sidePaneChat ? { label: "Side pane" } : {})}
    >
      {sidePaneChat ? (
        <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5">
          <SegmentedControl
            label="Side pane"
            value={rail.mode}
            options={[
              { value: "conversation", label: "Conversation" },
              { value: "about", label: "About" },
            ]}
            onChange={(mode) => setRail((current) => ({ ...current, mode }))}
          />
          <div className="ml-auto flex items-center gap-1">
            <IconButton
              aria-label="Open in tab"
              title="Open in tab"
              onClick={sidePaneChat.onOpenInTab}
            >
              <PanelsTopLeft size={14} aria-hidden />
            </IconButton>
            <IconButton
              aria-label="Close conversation"
              title={`Close ${sidePaneChat.title}`}
              onClick={sidePaneChat.onClose}
            >
              <X size={14} aria-hidden />
            </IconButton>
          </div>
        </div>
      ) : null}
      <ErrorBoundary
        key={rail.mode}
        scope="rail"
        resetKeys={[focusedTabPath, sidePaneChat?.path ?? null]}
      >
        {showingConversation ? (
          <>
            <SidePaneConversation
              key={`${workspaceId}:${sidePaneChat.path}`}
              renderContent={sidePaneChat.renderContent}
            />
            {activeDocumentPath &&
            fileKindForPath(activeDocumentPath).displayKind === "markdown" ? (
              <FileCommentsReader
                workspaceId={workspaceId}
                path={activeDocumentPath}
                closed={fileCommentsClosed !== undefined}
                notices={aboutNotices}
              />
            ) : null}
          </>
        ) : !captureAvailable && !shareView ? (
          !captureDecided ? (
            loading
          ) : activeDocumentPath ? (
            <PreloadableFallback fallback={loading}>
              <LazyAboutFileChatsOff
                workspaceId={workspaceId}
                path={activeDocumentPath}
                revision={linksRevision}
                onOpenLink={openPathAtLine}
                notices={aboutNotices}
                words={chatsOffCopy(syncStatus)}
              />
            </PreloadableFallback>
          ) : (
            <div
              data-testid="about-rail-off"
              className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-sm text-muted"
            >
              {chatsOffCopy(syncStatus)}
            </div>
          )
        ) : conversation === undefined ? (
          loading
        ) : conversation !== null && conversation !== "none" ? (
          <PreloadableFallback fallback={loading}>
            <LazyAboutConversationPanel
              workspaceId={workspaceId}
              conversation={conversation}
              sectionsOpen={conversationSections}
              onToggleSection={(id) =>
                setConversationSections((open) => ({ ...open, [id]: !open[id] }))
              }
              onOpenFile={openPathWithHeading}
              notices={aboutNotices}
              accessContext={accessContext}
            />
          </PreloadableFallback>
        ) : (
          <PreloadableFallback fallback={loading}>
            <LazyLinkedChatsPanel
              workspaceId={workspaceId}
              filePath={activeDocumentPath}
              versionId={versionId}
              versionPending={versionPending}
              tabPath={focusedTabPath}
              aboutTabOpen={aboutTabOpen}
              {...(shareView
                ? {
                    shared: true,
                    ...(fileCommentsClosed !== undefined ? { readOnly: fileCommentsClosed } : {}),
                  }
                : {
                    history: {
                      revision: historyRevision,
                      paused: isHistoryPaused(syncStatus),
                      onOpenMoment: openMoment,
                      onOpenHistory: openHistory,
                    },
                  })}
              // Chats that link here are a Chats call, refused without capture.
              links={{
                revision: linksRevision,
                onOpenLink: openPathAtLine,
                ...(captureAvailable ? { onOpenChat: openChatMention } : {}),
              }}
              initialThread={pendingHit?.thread ?? null}
              initialFocusMessageId={pendingHit?.focusMessageId}
              onInitialThreadConsumed={onSearchHitRead}
              onInitialThreadClosed={onSearchHitClosed}
              onOpenPath={openPathWithHeading}
              onThreadRead={onChatsThreadRead}
              onError={reportFailureMessage}
              onAgentWaitsForTrust={onAgentWaitsForTrust}
              notices={aboutNotices}
              accessContext={accessContext}
              focusSection={focusSection ?? null}
              onFocusSectionHandled={onFocusSectionHandled}
            />
          </PreloadableFallback>
        )}
      </ErrorBoundary>
    </AboutRail>
  );
});
