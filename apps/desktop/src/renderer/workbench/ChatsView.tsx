import { chatWords } from "@dohc/interface-words/notices";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { shareSenderLabel, shareAccessLabel } from "@dohc/security-contract/share-labels";
import { GENERAL_CHANNEL_WIRE_ID, isWorkspaceGroup } from "@dohc/security-contract/chat-wire-ids";
import { ShareSender } from "../ShareSender";
import { DeletedMessageLine, MessageGoneLine, MessageReactions } from "./chatMessages";
import { WorkLinkText } from "./workReferences";
import {
  canonicalChatsNav,
  chatEditorPath,
  chatEditorTitle,
  threadHeading,
} from "../shell/chatsNav";
import { CHATS_TAB_PATH, parseTab } from "./workbenchState";
import { PostFeedList } from "./PostFeedList";
import { BookmarkAction, PollOptions, ThreadMessages } from "./ChatPosts";
import { useMessageDelete } from "./messageDelete";
import {
  ActionButton,
  FEED_META,
  FEED_ROW,
  FeedReactionPill,
  HOME_TOOLBAR,
  PostCard,
  SaveAsFileActions,
  stripPostMarkdown,
  type PostData,
} from "./PostCard";
import { AgentName, ChatAvatar, LinkHolderMark } from "./ChatAvatar";
import { neutralPresentation } from "./actorPresentation";
import { showChat } from "./chatsOnScreen";
import { NewGroupDialog, type GroupType, type NewGroupAccess } from "./NewGroupDialog";
import { ChatMembersDialog } from "./ChatMembersDialog";
import {
  GroupSettingsDialog,
  groupAccessFrom,
  othersInWorkspace,
  type GroupAccess,
} from "./GroupSettingsDialog";
import type { GroupRuleLevel } from "@dohc/security-contract/workspace-members";
import { emailKey, isEmail } from "./memberPicker";
import { agentChatIdentity, isAgentRemoved, listedChannel, orderAgentChats } from "./agentChat";
import { WorkingLine, type ChatWorking } from "./ChatThreadPanel";
import { AgentThreadLines } from "./AgentThreadLines";
import { EndScroller } from "./JumpToLatest";
import { ChatLane } from "./ChatLane";
import { focusMessage, TARGET_FLASH_MS } from "./landOnMessage";
import { usePersonalChatFeed } from "./usePersonalChatFeed";
import { useReactions, type ReactionView } from "./reactionStore";
import { groupRows, PendingSendRows, usePendingSaved, usePendingSends } from "./pendingSends";
import {
  AgentPresenceHint,
  UnreadPill,
  ShareReadFailureNotice,
  ChatHeader,
  joinedChannelLabel,
  ComposerModeBar,
  ComposerNotice,
  GroupAccessMark,
  AgentProblemLine,
  ArchivedLine,
  DispatchAnnouncement,
  PausedDispatchLine,
  dispatchAnnouncement,
  type ShareReadFailure,
} from "./ChatsControls";
import { DirectConversationView, DirectPeopleSection, NewDirectMessage } from "./DirectMessages";
import {
  answerCreatedChannel,
  answerLocally,
  emptyJoinedLaneOrder,
  mergeShareLanes,
  planJoinedCommit,
  shownChannelWireIds,
  type JoinedCommit,
  type JoinedLaneOrder,
  type ShareListing,
} from "./chatShareLanes";
import { EmptyState, GhostButton, RetryRow, SecondaryButton, SectionLabel } from "../ui/controls";
import { useDirectConversations } from "./directConversations";
import { PendingState } from "../ui/PendingState";
import { chatViews, keepChatView, type ChatViewCache, type GroupLane } from "./chatViewCache";
import { JoinedWorkspaceMark, workspaceName } from "../Titlebar";
import type { NoticeTarget } from "../../notices/noticeTarget";
import {
  clearWorkspaceChatsCache,
  getWorkspaceChats,
  isWorkspaceChatsEligible,
  pruneWorkspaceChatsCache,
  recordWorkspaceChats,
  workspaceAccessFingerprint,
} from "./workspaceChatsCache";
import { AgentGlyph } from "../ui/KindGlyph";
import { middleClick } from "../ui/middleClick";
import { EMPTY_ART } from "./EmptyArt";
import { formatChatTime, formatShortTime } from "../time";
import { basenameOf } from "../path";
import { ipcErrorMessage } from "../ipcError";
import { nameSlug } from "@dohc/workspace-contracts/names";
import { isGroupNameTaken, refusalCode, WORKSPACE_NOT_SYNCED } from "../../ipc/errorWords";
import type { ShellError } from "../shell/useShellError";
import type { ShareRemovalNotices } from "../shell/useShareRemovalNotices";
import { inputCount, onNextInput } from "../ui/inputCount";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Hash,
  MessageSquare,
  Newspaper,
  Plus,
  Settings,
  TriangleAlert,
  UserPlus,
  Users,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ChannelThreadRecord,
  ChatAttachmentRecord,
  ChatChannelRecord,
  ChatChannelShareGrantRow,
  ChatDecisionRecord,
  ChatDispatchStateForThreadResult,
  ChatFeedItemRecord,
  ChatMessageRecord,
  ChatBookmarkRecord,
  ChatReactionRecord,
  ChatRunRecord,
  FileChatThreadRecord,
  JoinedChannelAnswer,
  JoinedSharedChannelRow,
  ListChatChannelSharesResult,
  SendChatMessageResult,
  WorkspaceFileEntry,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import {
  type ChatMessageListHandle,
  MentionText,
  hasChatLinks,
  AgentPerson,
  chatAuthorLabel,
  useLandedReaction,
  usePersonalAgentNames,
  type ChatReactionControls,
} from "./chatMessages";
import { personalRosterHolds } from "./chosenColors";
import {
  CurrentTabReferenceContext,
  MentionComposer,
  type AddMessageFiles,
  type CurrentTabReference,
  type MentionComposerHandle,
} from "./MentionComposer";
import { createTextDraft, TextDraftValue, useTextDraft, type TextDraft } from "./textDraft";
import { channelFileCandidates, channelFileFolder } from "./chatFileMentionScope";
import { addChatFiles } from "./chatAttachments";
import { openPollChoices, pollChoicesToSend, type ComposerPollDraft } from "./chatPoll";
import { NEW_CONVERSATION, useAgentOffer } from "./AgentOffer";
import {
  agentMentionId,
  listAgents,
  runnableAgents,
  withAgent,
  type DesktopUserSettings,
  type DesktopUserSettingsResult,
} from "../../settings/userSettings";
import { archivedChatsFor, hiddenChatsFor } from "../../settings/archivedChats";
import { Menu } from "../ui/Menu";
import { NavRow, SectionActionButton } from "./ChatNavRow";
import { chatRowMenuItems, type ChatRowMenuTarget } from "./chatRowMenu";
import { chatReadHeld, chatReadHolds, nextChatRead, useChatReadHolds } from "./chatReadHolds";
import { removeAgentWithUndo } from "../settings/agentRemoval";
import { HideAgentChatDialog, RemoveAgentDialog } from "../settings/agentDialogs";
import { hideAgentChat } from "../settings/ArchivedAgents";
import { launchCommand } from "../../agents/agentToolCatalog";
import {
  chatMentions,
  extractChatFileReferences,
  scanChatLinks,
  type MentionCandidate,
} from "@dohc/workspace-contracts/chat-mentions";
import { stripMarkdown } from "../markdown/stripMarkdown";
import { PresenceFaces, TypingIndicator } from "../collab/PresenceIndicators";
import { usePresence } from "../collab/usePresence";
import { useChatDispatchPaused } from "../useChatDispatchPaused";
import { isLivePageOwnedRefusal, withErrorWords } from "../../ipc/errorWords";
import { publishAboutConversation, type AboutConversationEntry } from "./aboutConversation";
import { ShareRowMark } from "./shareRowMark";
import { nextInvitationList, type InvitationLists } from "./invitationOutcome";
import type { PresenceTransport } from "../collab/presenceChannel";
import {
  CHAT_FILE_REFERENCES_MAX,
  type ActorPresentation,
  type PresenceScopeInput,
} from "../../ipc/bridgeContract";
import {
  CHAT_AGENT_PRESENCE_TOPIC,
  resolveAgentPresenceActivity,
} from "../../collab/agentPresence";

// Multi-user chat presence is opt-in: only under collaboration
// (signedIn && relayConnected) is a transport supplied, so a solo/offline user
// constructs no presence at all. Absent => today's exact single-user Chats.
//
// The collaboration hands back a transport PER SCOPE rather than a single baked
// one: a participant viewing a channel shared TO them must publish into a SHARE
// scope (which the relay maps to the granter's workspace) so they land in the
// same relay presence scope as the owner (who publishes into their WORKSPACE
// scope). See the scope/topic derivation in ChatsView below. Still null when
// solo/offline — the transport factory is simply never called.
export interface ChatPresenceCollaboration {
  transportForScope: (scope: PresenceScopeInput) => PresenceTransport;
  clientId: string;
  displayName: string;
}

export interface AgentSetupSummary {
  workspaceId: string;
  agentName?: string;
  preferredName?: string;
  runnerConfigured: boolean;
  runnerEnabled: boolean;
  agentRunActive: boolean;
  // The agents dohc can start, in the order the settings file lists them.
  agents: Array<{ id: string; name: string; enabled: boolean }>;
}

type OverviewState =
  | { status: "loading" }
  | { status: "unavailable"; message: string }
  | {
      status: "ready";
      channels: ChatChannelRecord[];
      fileThreads: FileChatThreadRecord[];
      readAt: number;
      scopeKey?: string | null;
    };

// The independently committed parts of the Chats overview surfaces. Several
// readers write them, each authoritative for a different subset, so each part
// carries its own commit watermark (see commitTicket).
type CommitLane = "overview" | "joinedShares" | "relayShares" | "relayReach";

// An invitation a notice's Open asks Chats to show, with the input count from
// when the person pressed Open.
export type ChatsInvitation = { shareId: string; inputs: number };

/** A joined workspace's Group levels: each listed Group's, by wire id, else `groupDefault`. */
export interface JoinedGroupLevels {
  groupDefault: "view" | "comment" | "edit";
  groups: ReadonlyMap<string, "view" | "comment" | "edit">;
}

// Exported for the shell's expand-to-tab seam: the panel reports where it is
// (onNavChange) and a freshly expanded tab starts there (initialNav).
export type ChatsNav =
  | { level: "channels" }
  | { level: "feed" }
  // A channel, or with `lane` its chat lane, at a message when one is named.
  // An agent DM is always its chat lane.
  | {
      level: "channel";
      channel: ChatChannelRecord;
      lane?: "chat";
      focusMessageId?: string;
      focusThreadId?: string;
    }
  // With `answer`, the post opens with that choice of its poll ready to send.
  | {
      level: "thread";
      channel: ChatChannelRecord;
      thread: ChannelThreadRecord;
      focusMessageId?: string;
      answer?: string;
    }
  // A direct conversation on the account's server. `title` is its people's
  // names once known, for the tab.
  | { level: "direct"; conversationId: string; title?: string }
  // New message, with the members it starts with.
  | { level: "direct-new"; memberId?: string };

// Unsent input, one field per composer surface, plus the composer's MODE
// (replying to a message / resolving a decision) — without the mode a reply
// drafted in the panel would post as a top-level comment after expanding.
// Part of the expand-to-tab handoff: the shell mirrors the live instance's
// drafts (onDraftsChange) and seeds the next mount with them, so expanding
// or collapsing chats never discards something the user typed.
export interface ChatsDrafts {
  composer: string;
  newThreadBody: string;
  replyTarget: ChatsComposerReplyTarget | null;
  resolveTargetMessageId: string | null;
  // The polls drafted in the comment and new-post composers, each with the
  // conversation it belongs to.
  poll: ThreadPollDraft | null;
  newThreadPoll: PostPollDraft | null;
  groupLane?: { channelId: string; composer: string; poll: ComposerPollDraft | null };
  pollOptionsSelected?: ReadonlyArray<readonly [string, string]>;
  pollOtherDrafts?: ReadonlyArray<readonly [string, string]>;
}

// A drafted poll, open or removed, with the conversation it was drafted in:
// the thread for a comment's poll and the group for a new post's. Opening
// another drops it, and sending the message drops it.
export interface ThreadPollDraft extends ComposerPollDraft {
  threadId: string;
}
export interface PostPollDraft extends ComposerPollDraft {
  channelId: string;
}

export interface ThreadView {
  messages: ChatMessageRecord[];
  decisions: ChatDecisionRecord[];
  attachments: ChatAttachmentRecord[];
  runRecords: Record<string, ChatRunRecord>;
}

interface ThreadSnapshot extends ThreadView {
  dispatchState: ChatDispatchStateForThreadResult;
}

const NO_POST: PostData = { openingMessage: null, reactions: [], viewerAuthorId: "" };
const NO_REACTIONS: ReactionView = { reactions: [], viewerAuthorId: "" };

export function reconcileResolvedChatDecision(
  current: ChatDecisionRecord[],
  resolved: ChatDecisionRecord,
): { decisions: ChatDecisionRecord[]; wasOpen: boolean } {
  const existing = current.find((decision) => decision.messageId === resolved.messageId);
  const wasOpen = current.some(
    (decision) => decision.messageId === resolved.messageId && decision.state === "open",
  );
  return {
    decisions: existing
      ? current.map((decision) => (decision.messageId === resolved.messageId ? resolved : decision))
      : [...current, resolved],
    wasOpen,
  };
}

export interface ChannelSnapshot {
  threads: ChannelThreadRecord[];
  feedPosts: Record<string, PostData>;
}

const EMPTY_MENTION_CANDIDATES: readonly MentionCandidate[] = [];
const EMPTY_SHARE_MOUNTS: readonly { shareId: string; label: string }[] = [];

interface ChatsComposerReplyTarget {
  messageId: string;
  authorLabel: string;
}

type ComposerReplyTarget = ChatsComposerReplyTarget;

// The answering bar names whose question it is. Main marks this computer's
// person with presentation.self, so a display name never makes it "your".
// Before the question loads, the bar says "the question".
function answeringWords(question: ChatMessageRecord | undefined): string {
  const whose =
    question === undefined
      ? "the"
      : question.authorKind === "human" && question.presentation.self
        ? "your"
        : `${chatAuthorLabel(question)}'s`;
  return `Answering ${whose} question`;
}

// Whether a new outgoing grant would deepen the over-limit state. Only the
// granted lane can: an outgoing share adds a row there and nowhere else. A
// full received lane is an inbound backlog the user did not create and cannot
// clear from here, and rejecting their outgoing work over it turns one
// account-wide problem into a second one.
function grantedLaneIsOverLimit(failure: ShareReadFailure | null): boolean {
  return failure?.kind === "over-limit" && failure.lanes.some((entry) => entry.lane === "granted");
}

function AgentMark(props: { presentation: ActorPresentation; name: string }) {
  return (
    <span data-testid="chats-channel-agent-mark" className="inline-flex shrink-0">
      <ChatAvatar presentation={props.presentation} name={props.name} kind="agent" size="strip" />
    </span>
  );
}

function stripFeedMarkdown(body: string, candidates: readonly MentionCandidate[]): string {
  if (!body) return "";
  const { files, works } = scanChatLinks(body);
  const mentions = chatMentions(body, candidates, files);
  const atoms = [
    ...files.map((token) => ({ start: token.start, end: token.end })),
    ...works.map((token) => ({ start: token.start, end: token.end })),
    ...mentions.map((token) => ({ start: token.start, end: token.end })),
  ].sort((a, b) => a.start - b.start);
  return stripMarkdown(body, atoms).text;
}

// The strip names the program a runner command starts, not its whole
// command line: a quoted path to a script is a path, and the strip is a
// sentence. The full command sits in the title.
// An agent seen in a joined group's chat lane: who, under whom, and the
// group to open.
type LaneAgent = {
  key: string;
  label: string;
  owner: string;
  channel: ChatChannelRecord;
  atMs: number;
};

export function runnerProgram(command: string): string {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/gu;
  for (const match of command.trim().matchAll(pattern)) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
    if (tokens.length === 2) break;
  }
  const basename = (token: string): string => token.split(/[\\/]/u).pop() ?? token;
  const program = tokens[0] ? basename(tokens[0]).replace(/\.exe$/iu, "") : "";
  const script = tokens[1] ? basename(tokens[1]) : "";
  return script && /\.(m?js|cjs|ts|py|sh|ps1)$/u.test(script) ? `${program} ${script}` : program;
}

export type ChatErrorNotice = Pick<ShellError, "action" | "title" | "identity" | "onDismiss">;

function OtherWorkspaceChats(props: {
  workspaces: readonly WorkspaceSummary[];
  accountKey: string | null | undefined;
  agents: readonly Pick<import("../../settings/userSettings").Agent, "id" | "name" | "hue">[];
  onSwitchWorkspace?: (workspace: WorkspaceSummary, open?: NoticeTarget) => void;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (id: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return (
    <section data-testid="chats-other-workspaces" aria-label={workspaceWords.otherWorkspaces}>
      <SectionLabel as="p" className="mt-4 flex h-6 items-center px-3">
        {workspaceWords.otherWorkspaces}
      </SectionLabel>
      {props.workspaces.map((other) => {
        const expanded = open.has(other.workspaceId);
        const chats = getWorkspaceChats(other, props.accountKey);
        const Chevron = expanded ? ChevronDown : ChevronRight;
        return (
          <div key={other.workspaceId}>
            <button
              type="button"
              data-testid="chats-other-workspace-toggle"
              data-workspace-id={other.workspaceId}
              aria-expanded={expanded}
              onClick={() => toggle(other.workspaceId)}
              className="dohc-focus-row mx-1 flex h-8 w-[calc(100%-0.5rem)] cursor-pointer items-center gap-2 rounded-md px-2 text-left transition-colors hover:bg-hover"
            >
              <Chevron size={13} aria-hidden className="shrink-0 text-subtle" />
              <span className="min-w-0 flex-1 truncate text-[13px] text-muted">
                {workspaceName(other)}
              </span>
              {other.shareView?.membership ? <JoinedWorkspaceMark /> : null}
            </button>
            {!expanded ? null : chats === null ? (
              <button
                type="button"
                data-testid="chats-other-workspace-open"
                data-workspace-id={other.workspaceId}
                onClick={() => props.onSwitchWorkspace?.(other)}
                className="dohc-focus-row mx-1 flex h-8 w-[calc(100%-0.5rem)] cursor-pointer items-center gap-2 rounded-md pl-7 pr-2 text-left text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                {workspaceWords.openToLoadChats}
              </button>
            ) : chats.length === 0 ? (
              <p
                data-testid="chats-other-workspace-empty"
                className="m-0 py-1.5 pl-8 pr-3 text-[12px] leading-4 text-muted"
              >
                {workspaceWords.noChats}
              </p>
            ) : (
              <ul data-testid="chats-other-workspace-list" className="m-0 list-none p-0 pl-3">
                {chats.map((chat) => {
                  const agent =
                    chat.kind === "agent" ? agentChatIdentity(chat, props.agents) : null;
                  return (
                    <li key={`${other.workspaceId}:${chat.id}`}>
                      <NavRow
                        testId="chats-other-workspace-row"
                        data={{
                          "data-workspace-id": other.workspaceId,
                          "data-channel-id": chat.id,
                        }}
                        muted
                        onClick={() =>
                          props.onSwitchWorkspace?.(other, { to: "chat-channel", channel: chat.id })
                        }
                        icon={
                          agent ? (
                            <ChatAvatar
                              presentation={agent.presentation}
                              name={agent.label}
                              kind="agent"
                              size="strip"
                            />
                          ) : (
                            <Hash
                              size={15}
                              strokeWidth={1.9}
                              aria-hidden
                              className="shrink-0 text-muted"
                            />
                          )
                        }
                        label={agent ? agent.label : chat.name}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </section>
  );
}

export interface ChatsSidebarSnapshot {
  workspaceId: string;
  channels: ChatChannelRecord[];
  fileThreads: FileChatThreadRecord[];
  readAt: number;
  shares: ShareListing | null;
  shareReadFailure: ShareReadFailure | null;
}

export function ChatsView(props: {
  workspaceId: string;
  // Jump a file-linked Chat to where it lives: the file's side rail.
  onOpenFileChat: (thread: FileChatThreadRecord, focusMessageId?: string) => void;
  // The shell's normal file navigation path. Attachment chips use it when
  // present; tests/embedded surfaces may omit it and receive a titled chip.
  onOpenPath?: (path: string, headingAnchor?: string) => void;
  // Shows a folder in Explorer, opened: Group settings links to the Group's folder.
  onShowFolder?: (path: string) => void;
  // A retry, when given, is the failure's Try again. An archive refused for
  // live editing also names the bookmark's page. A notice can give the
  // failure a title, an identity and an action in place of Try again.
  onError: (
    message: string,
    cause?: unknown,
    retry?: () => void,
    refusedPage?: string,
    notice?: ChatErrorNotice,
  ) => void;
  // What a change card's Apply or Undo did, when it finishes after the chat closed.
  onNotice?: (message: string, undo?: () => void) => void;
  onClearError?: (identity: string) => void;
  // The title bar names the server as the problem. Direct messages need the
  // server, so their list then files no notice of its own.
  serverNamed?: boolean;
  // A bookmark's page was archived, so an earlier refusal to archive it is over.
  onBookmarkArchived?: (path: string) => void;
  // Removing a member is undoable for a while. The shell shows that notice
  // and holds the Undo, so it outlives this panel; a refused removal goes to
  // the same shell with Try again.
  shareRemovals?: ShareRemovalNotices;
  // @-mention roster for this workspace (the user + available agents). When
  // provided, the composer offers autocomplete and messages render chips.
  mentionCandidates?: readonly MentionCandidate[];
  workspaceFiles?: readonly WorkspaceFileEntry[];
  // The received shares mounted in this workspace. A joined Group's files are
  // its share's mount.
  shareMounts?: readonly { shareId: string; label: string }[];
  // Main-derived settings/status summary. The Agents section reads it to
  // say whether the configured agent is set up.
  agentSetup?: AgentSetupSummary | null;
  onSetupAgent?: (agentId?: string) => void;
  // Opens Settings › Agents with its Add agent sheet.
  onAddAgent?: () => void;
  // A sent message asks an agent that Restricted Mode holds. The shell opens
  // main's trust dialog for the workspace named.
  onAgentWaitsForTrust?: (workspaceId: string) => void;
  // The user settings the add-agent form writes, and the save that persists
  // them. Absent in embedded surfaces, which then offer no add-agent form.
  userSettings?: DesktopUserSettings | null;
  onSaveUserSettings?: (settings: DesktopUserSettings, base: DesktopUserSettings) => Promise<void>;
  // What the agent reaches: the workspace folder its runner is started in.
  workspacePath?: string;
  // Set in a joined workspace. Members post in its Groups, never in General
  // or an agent's chat. postingClosed, at View or once the membership ended,
  // shows in place of every composer. createsGroups shows New group, for an
  // admin; the relay decides either way.
  // ended: the membership ended, so its Groups count no unread messages.
  // groupLevels: each Group's level, by wire id, else the default. A Group at
  // View takes no post.
  joinedWorkspace?: {
    postingClosed?: string;
    groupLevels?: JoinedGroupLevels;
    createsGroups: boolean;
    ended?: boolean;
  };
  // Ephemeral presence/typing transport, present only under collaboration.
  collaboration?: ChatPresenceCollaboration | null;
  // Where this view lives: the side panel (default) or a full editor tab.
  // The page variant centers the narrow surfaces in a reading column — the
  // thread/channel views already read as pages.
  variant?: "panel" | "page";
  sidePane?: boolean;
  currentTabReference?: CurrentTabReference | null;
  // Expand-to-tab: the conversation to open once the overview is ready —
  // the shell hands the live surface's position to whichever instance mounts
  // next, so panel and tab feel like one chats surface. Applied once per
  // mount; workspace switches and later navigation behave exactly as before.
  initialNav?: ChatsNav;
  editorTabPath?: string;
  // Unsent drafts to restore alongside initialNav (same handoff, same
  // apply-once timing).
  initialDrafts?: ChatsDrafts;
  // Reports every navigation so the shell can seed the next mount (panel or
  // expanded tab) with this instance's current conversation.
  onNavChange?: (nav: ChatsNav) => void;
  // The page variant's counterpart of the panel's onOpenInTab: an explicit
  // conversation click, reported before the view navigates in place. It is a
  // user command, so the shell cancels a pending cross-surface navigation
  // (the DM lookup) unconditionally — even when the click repeats the current
  // destination, which still re-loads and re-scrolls. The passive onNavChange
  // report only records where the view already is.
  onNavCommand?: (nav: ChatsNav) => void;
  // The compact panel is a navigator: selecting a conversation can hand its
  // destination to the shell so it opens in the editor instead of replacing
  // the panel's list. Pages hand other conversations to their own tabs.
  onOpenInTab?: (nav: ChatsNav) => void;
  // Closes this page's own tab, such as New message once its conversation opens in a tab of its own.
  onCloseTab?: () => void;
  // The name saved with a direct conversation's tab, for its header until the list reads.
  savedDirectName?: (conversationId: string) => string | undefined;
  // Opens a Settings section, for a state whose next step lives there.
  onOpenSettings?: (section: "cloud" | "members") => void;
  // Active editor destination, used by a persistent panel navigator to mark
  // the selected channel or DM without navigating the panel itself.
  selectedNav?: ChatsNav;
  // Reveals the sidebar list without replacing the editor destination.
  onOpenNavigator?: () => void;
  // Reports every draft edit (ref-cheap in the shell) so unsent input
  // survives the panel/tab handoff.
  onDraftsChange?: (drafts: ChatsDrafts) => void;
  // Unread badges are the one state the two instances disagree about: the
  // page performs every read, the panel navigator only projects counts it
  // fetched at mount. Keep local thread badges and relay-backed DM badges on
  // separate revisions so a channel refresh cannot wake suspended DM sync.
  onThreadRead?: () => void;
  readRevision?: number;
  // Starting a thread changes the durable channel count. The page reports
  // that write to the shell, which tells the persistent navigator to refetch.
  onThreadStarted?: () => void;
  threadRevision?: number;
  // A Group's access rule changed here. The shell counts each change in
  // groupAccessRevision, so every Chats reads the rules again for its marks.
  onGroupAccessChanged?: () => void;
  groupAccessRevision?: number;
  // The persistent panel navigator sets this while a Chats editor tab is
  // live: the page instance runs the same polls against the same store, so a
  // second poller doubles every chat read for nothing. Suspends the DM list
  // poll, the open-DM poll, and the activity subscription; mount loads and
  // the read-revision badge catch-ups stay on. On unsuspend, one catch-up
  // pass refreshes what the missed activity events would have.
  suspendPolling?: boolean;
  // An invitation to show: once its row is listed, the row scrolls into view
  // and is marked, and its first action, Join or Accept, takes focus. If the
  // person did something since Open, nothing moves. Either way
  // onInvitationRevealed then reports it handled.
  revealInvitation?: ChatsInvitation;
  onInvitationRevealed?: () => void;
  // What each list's reads since the newest reveal said, sent again whenever
  // that changes. Withdrawn (null) once this Chats stops keeping it current:
  // before each change, and when Chats unmounts.
  onInvitationProgress?: (shareId: string, lists: InvitationLists | null) => void;
  // While a reveal is owed, each row that stands for a share reports its share
  // id when it mounts, and again for each newer reveal.
  onShareRowMounted?: (shareId: string) => void;
  cachedOverview?: ChatsSidebarSnapshot | null;
  onOverviewSnapshot?: (snapshot: ChatsSidebarSnapshot) => void;
  // What each conversation last showed, for a page that opens one.
  viewCache?: ChatViewCache;
  // Active workspace summary and other registered workspaces for cross-workspace sidebar sections.
  workspace?: WorkspaceSummary;
  workspaces?: readonly WorkspaceSummary[];
  // Active cloud account session key (null when signed out, undefined while loading).
  accountKey?: string | null;
  // Switches to another workspace, optionally landing on a chat channel.
  onSwitchWorkspace?: (workspace: WorkspaceSummary, open?: NoticeTarget) => void;
}) {
  const { workspaceId, onNavChange, onDraftsChange, onThreadRead } = props;
  const inJoinedWorkspace = props.joinedWorkspace !== undefined;
  const postingClosed = props.joinedWorkspace?.postingClosed;
  const createsGroups = !inJoinedWorkspace || props.joinedWorkspace?.createsGroups === true;
  const groupLevels = props.joinedWorkspace?.groupLevels;
  const lockedLine =
    postingClosed ??
    (inJoinedWorkspace ? "Members post in Groups only." : "This Group is read-only for you.");
  // A Group at View, by its own rule or the member level, says who posts.
  const lockedLineFor = (channel: ChatChannelRecord) => {
    if (
      postingClosed !== undefined ||
      !channel.wireId ||
      channel.wireId === GENERAL_CHANNEL_WIRE_ID ||
      !groupLevels
    )
      return lockedLine;
    return (groupLevels.groups.get(channel.wireId) ?? groupLevels.groupDefault) === "view"
      ? `Only admins and the owner post in ${channel.name}.`
      : lockedLine;
  };
  const collaboration = props.collaboration ?? null;
  // A stable fallback: a fresh [] per render would defeat the message-list
  // memo boundaries below for every roster-less host.
  const mentionCandidates = props.mentionCandidates ?? EMPTY_MENTION_CANDIDATES;
  const fileMentionCandidates = useMemo(
    () =>
      (props.workspaceFiles ?? [])
        .filter((file) => file.kind === "file" && /\.md$/i.test(file.path))
        .map((file) => ({
          path: file.path,
          label: basenameOf(file.path).replace(/\.md$/i, ""),
        })),
    [props.workspaceFiles],
  );
  const loadFileHeadings = useCallback(
    async (path: string) => (await bridge().listWorkspaceHeadings({ workspaceId, path })).headings,
    [workspaceId],
  );
  const variant = props.variant ?? "panel";
  const conversationSurface = variant === "page" || Boolean(props.sidePane);
  const sidebarNavigator =
    variant === "panel" && !props.sidePane && props.onOpenInTab !== undefined;
  const hasOverviewSnapshot = props.onOverviewSnapshot !== undefined;
  const cachedOverviewRef = useRef(props.cachedOverview ?? null);
  cachedOverviewRef.current = props.cachedOverview ?? null;
  const onOverviewSnapshotRef = useRef(props.onOverviewSnapshot);
  onOverviewSnapshotRef.current = props.onOverviewSnapshot;
  const initialCachedOverview =
    props.cachedOverview?.workspaceId === workspaceId ? props.cachedOverview : null;
  // A page that opens from the cached list reads the list again once it has opened.
  const cachedChannelsAtMount = useRef(initialCachedOverview?.channels ?? null);
  const viewCache = chatViews(props.viewCache, workspaceId);
  // A direct conversation's page, or New message's. Direct messages live on
  // the account's server, so this page neither reads nor waits for the
  // workspace's own chats, which main refuses where nothing records.
  const pageTarget = parseTab(props.editorTabPath ?? null);
  const directPage =
    conversationSurface &&
    (props.initialNav?.level === "direct" ||
      props.initialNav?.level === "direct-new" ||
      (pageTarget?.kind === "chat" &&
        (pageTarget.target.kind === "dm" || pageTarget.target.kind === "new")));
  // Page variant: cap the list-like surfaces at the thread column's width.
  const pageColumn = variant === "page" ? "mx-auto w-full max-w-[640px]" : "";
  // Full Chats (tab://chats) mounts the directory rail beside Posts so Groups,
  // invitations, direct messages, Agents, and Archived stay reachable without a
  // separate left-rail Chats panel.
  const showDirectory = variant === "page" && props.editorTabPath === CHATS_TAB_PATH;
  const initialNavRef = useRef(props.initialNav);
  const seededRef = useRef(false);
  const cachedListReread = useRef(false);
  const localOnlyHydrated = useRef(false);
  const completePageSeed =
    conversationSurface && !initialCachedOverview
      ? props.initialNav?.level === "thread"
        ? props.initialNav.channel
        : props.initialNav?.level === "channel" &&
            (props.initialNav.channel.kind !== "channel" ||
              props.initialNav.channel.type !== undefined)
          ? props.initialNav.channel
          : null
      : null;
  // Feed posts by personal agents name them from the roster.
  const personalNames = usePersonalAgentNames();
  const [overview, setOverview] = useState<OverviewState>(() =>
    initialCachedOverview
      ? {
          status: "ready",
          channels: initialCachedOverview.channels,
          fileThreads: initialCachedOverview.fileThreads,
          readAt: initialCachedOverview.readAt,
        }
      : completePageSeed
        ? {
            status: "ready",
            channels: [completePageSeed],
            fileThreads: [],
            readAt: 0,
          }
        : { status: "loading" },
  );
  const activeWorkspace =
    props.workspace ?? props.workspaces?.find((ws) => ws.workspaceId === workspaceId) ?? null;
  const cacheScopeKey =
    variant !== "page" && activeWorkspace && props.accountKey !== undefined
      ? `${props.accountKey ?? ""}\0${workspaceAccessFingerprint(activeWorkspace)}`
      : null;
  const cacheScopeRef = useRef({ scopeKey: cacheScopeKey, accountKey: props.accountKey });
  cacheScopeRef.current = { scopeKey: cacheScopeKey, accountKey: props.accountKey };
  const hasReadyOverviewRef = useRef(overview.status === "ready");
  hasReadyOverviewRef.current = overview.status === "ready";
  const readHolds = useChatReadHolds();
  const { value: newest, retry: readNewest } = useWorkspaceQuery(useWorkspaceSession(), {
    key: `chats-newest-unread:${workspaceId}`,
    manual: conversationSurface && !showDirectory,
    load: async () => {
      const at = nextChatRead();
      const { chats } = await bridge().listChatUnread({ workspaceId });
      return { at, unread: new Map(chats.map((chat) => [chat.channelId, chat.unreadCount])) };
    },
  });
  const settled =
    overview.status === "ready" && newest && newest.at > overview.readAt ? newest : null;
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;
  const [nav, setNav] = useState<ChatsNav>({ level: "channels" });
  const [groupLanes, setGroupLanes] = useState<{
    workspaceId: string;
    lanes: Record<string, GroupLane>;
  }>(() => ({ workspaceId, lanes: {} }));
  const chooseGroupLane = useCallback(
    (channelId: string, next: GroupLane) => {
      if (viewCache) keepChatView(viewCache.groupLanes, channelId, next, 100);
      setGroupLanes((current) => {
        const lanes = current.workspaceId === workspaceId ? current.lanes : {};
        if (lanes[channelId] === next) {
          return current.workspaceId === workspaceId ? current : { workspaceId, lanes };
        }
        return { workspaceId, lanes: { ...lanes, [channelId]: next } };
      });
    },
    [viewCache, workspaceId],
  );
  const selectGroupLane = useCallback(
    (channelId: string, next: GroupLane) => {
      chooseGroupLane(channelId, next);
      setNav((current) => {
        if (current.level !== "channel" || current.channel.id !== channelId) return current;
        if (!current.lane && !current.focusMessageId && !current.focusThreadId) return current;
        return { level: "channel", channel: current.channel };
      });
    },
    [chooseGroupLane],
  );
  // A message link lands once. The tab keeps no jump, so coming back to it
  // opens at the newest message.
  const forgetFocusMessage = useCallback((messageId: string) => {
    setNav((current) => {
      if (current.level !== "channel" && current.level !== "thread") return current;
      if (current.focusMessageId !== messageId) return current;
      const { focusMessageId: _landed, ...rest } = current;
      return rest;
    });
  }, []);
  // For openChannel and openThread: a partial channel record takes the listed
  // channel (listedChannel).
  const latestChannels = useRef<readonly ChatChannelRecord[]>([]);
  latestChannels.current = overview.status === "ready" ? overview.channels : [];
  const [channelThreads, setChannelThreads] = useState<ChannelThreadRecord[]>([]);
  const [feedPosts, setFeedPosts] = useState<Record<string, PostData>>({});
  const [bookmarks, setBookmarks] = useState<ChatBookmarkRecord[]>([]);
  const [bookmarkBusy, setBookmarkBusy] = useState<Set<string>>(() => new Set());
  // Bookmark list reads and mutations are independent request streams. A
  // mutation invalidates any older list read, while per-key mutation
  // generations let unrelated bookmark writes finish concurrently.
  const bookmarkWorkspaceGeneration = useRef(0);
  const bookmarkListGeneration = useRef(0);
  const bookmarkMutationGeneration = useRef(0);
  const bookmarkMutationByKey = useRef(new Map<string, number>());
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [messages, setMessages] = useState<ChatMessageRecord[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [decisions, setDecisions] = useState<ChatDecisionRecord[]>([]);
  const [attachments, setAttachments] = useState<ChatAttachmentRecord[]>([]);
  const [runRecords, setRunRecords] = useState<Record<string, ChatRunRecord>>({});
  const [dispatchState, setDispatchState] = useState<ChatDispatchStateForThreadResult | null>(null);
  const computerDispatchPaused = useChatDispatchPaused((error) =>
    props.onError(
      withErrorWords("dohc could not read whether agent replies are paused.", error),
      error,
    ),
  );
  const [dispatchActionBusy, setDispatchActionBusy] = useState(false);
  // The thread composer's text. A keystroke renders only the composer.
  const composerDraft = useTextDraft();
  const setComposer = composerDraft.set;
  const [poll, setPoll] = useState<ThreadPollDraft | null>(null);
  const [replyTarget, setReplyTarget] = useState<ComposerReplyTarget | null>(null);
  const [resolveTargetMessageId, setResolveTargetMessageId] = useState<string | null>(null);
  const [pollOptionsSelected, setPollOptionsSelected] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [pollOtherDrafts, setPollOtherDrafts] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [flashMessageId, setFlashMessageId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // A new post's text, and an agent DM's message. A keystroke renders only the composer.
  const newThreadDraft = useTextDraft();
  const setNewThreadBody = newThreadDraft.set;
  // The conversation surface keeps one Group's unsent message and poll: the
  // Group last typed in. Each Group's text is a store, so a keystroke renders
  // only the composer. Typing in another Group moves the kept draft there.
  const [groupLaneSlot, setGroupLaneSlot] = useState<{
    channelId: string;
    poll: ComposerPollDraft | null;
  }>();
  const groupLaneSlotRef = useRef(groupLaneSlot);
  groupLaneSlotRef.current = groupLaneSlot;
  const groupLaneTexts = useRef(new Map<string, TextDraft>());
  const claimGroupLane = useCallback((channelId: string, poll: ComposerPollDraft | null) => {
    const slot = { channelId, poll };
    groupLaneSlotRef.current = slot;
    setGroupLaneSlot(slot);
    for (const [other, text] of groupLaneTexts.current) if (other !== channelId) text.set("");
  }, []);
  const groupLaneText = useCallback(
    (channelId: string) => {
      const known = groupLaneTexts.current.get(channelId);
      if (known) return known;
      const text = createTextDraft();
      text.subscribe(() => {
        if (text.get() !== "" && groupLaneSlotRef.current?.channelId !== channelId)
          claimGroupLane(channelId, null);
        reportDrafts.current();
      });
      groupLaneTexts.current.set(channelId, text);
      return text;
    },
    [claimGroupLane],
  );
  const groupLaneChannelId = nav.level === "channel" ? nav.channel.id : null;
  const setGroupLanePoll = useCallback(
    (poll: ComposerPollDraft | null) => {
      if (groupLaneChannelId === null) return;
      if (groupLaneSlotRef.current?.channelId === groupLaneChannelId) {
        const slot = { channelId: groupLaneChannelId, poll };
        groupLaneSlotRef.current = slot;
        setGroupLaneSlot(slot);
      } else claimGroupLane(groupLaneChannelId, poll);
    },
    [claimGroupLane, groupLaneChannelId],
  );
  const [newThreadPoll, setNewThreadPoll] = useState<PostPollDraft | null>(null);
  // Opening another thread or group drops a poll drafted in a different one,
  // before the next paint.
  useLayoutEffect(() => {
    if (nav.level === "thread" && poll && poll.threadId !== nav.thread.id) setPoll(null);
    if (nav.level === "channel" && newThreadPoll && newThreadPoll.channelId !== nav.channel.id)
      setNewThreadPoll(null);
  }, [nav, poll, newThreadPoll]);
  const [creatingGroup, setCreatingGroup] = useState(false);
  // A failed create the dialog showed and no retry fixed.
  const unreportedCreateFailure = useRef<{
    message: string;
    error: unknown;
    input: { name: string; type: GroupType; purpose: string };
    notice?: ChatErrorNotice;
  } | null>(null);
  const resetGroupForm = useCallback(() => {
    unreportedCreateFailure.current = null;
    setCreatingGroup(false);
  }, []);
  // Shared channels. null means the sharing surface is unavailable (signed
  // out or listing failed) and every sharing affordance stays hidden, so the
  // solo view is unchanged.
  const [channelShares, setChannelShares] = useState<ShareListing | null>(
    () => initialCachedOverview?.shares ?? null,
  );
  // Why the last committed share read did not produce rows, or null when it
  // did. The rows above are what dohc knows; this is what stopped it knowing.
  // Separate facts: a relay that did not answer commits no rows and keeps the
  // cached ones, so without this the surface renders an empty list that reads
  // as "no shares". Its own commit lane, because it answers its own
  // question and an older response must not overwrite a newer one.
  //
  // The two reasons owe the user different things. An outage owes a retry.
  // A listing over dohc's own cap owes the count, the limit, and no retry at
  // all — the same request will answer the same way forever.
  const [shareReadFailure, setShareReadFailure] = useState<ShareReadFailure | null>(
    () => initialCachedOverview?.shareReadFailure ?? null,
  );
  // The workspace `channelShares` was last DEFINITIVELY resolved for (even when
  // that resolution is `null` — signed out / listing failed). Presence stays
  // dormant until this equals the current workspaceId, so a conversation's
  // SCOPE (which for a joined channel is derived from channelShares) is never
  // computed from not-yet-loaded share state, and a workspace switch can never
  // publish under the previous workspace's scope. Reset on every switch.
  const [sharesWorkspaceId, setSharesWorkspaceId] = useState<string | null>(() =>
    initialCachedOverview?.shares ? workspaceId : null,
  );
  const [sharePanelOpen, setSharePanelOpen] = useState(false);
  const [groupSettingsFor, setGroupSettingsFor] = useState<ChatChannelRecord | null>(null);
  // The session the members dialog opened in. Its adds stop once the account
  // changes, even an add that was already part of a running batch.
  const [sharePanelSession, setSharePanelSession] = useState(0);
  const [joiningShareId, setJoiningShareId] = useState<string | null>(null);
  // SYNCHRONOUS in-flight guards. `sending` / `startingThread` are React state
  // and stay false until the next render, so a double-send (two Enters in one
  // tick) can fire TWO IPC sends — and two agent invocations — before the state
  // flips. These refs flip synchronously before the first await, so the second
  // call is ignored immediately.
  const sendingRef = useRef(false);
  // Sends are owned per workspace conversation. This lets another conversation
  // send independently while preserving the lock if the user returns to a
  // conversation whose original promise is still in flight.
  const sendRequestGeneration = useRef(0);
  const inFlightSendByContext = useRef(new Map<string, number>());
  const liveToken = useRef(0);
  // Every reaction surface in this view (thread, DM, chat lane, post
  // previews, Home) writes and paints through the workspace's one store.
  const reactions = useReactions();
  const {
    personalFeed,
    personalFeedLoading,
    personalFeedNextCursor,
    personalFeedOlderLoading,
    personalFeedFailed,
    refreshPersonalFeed,
    loadOlderPersonalFeed,
    resetForWorkspace,
    prepareOpen,
    holdForSession,
  } = usePersonalChatFeed({
    workspaceId,
    liveToken,
    reactions,
    viewCache,
    onError: props.onError,
  });
  // Direct messages moved to the account's server. A workspace's older
  // person-to-person chats have no place to open any more, so Home leaves them out.
  const homeFeed = useMemo(
    () => personalFeed.filter((item) => item.channel?.kind !== "dm"),
    [personalFeed],
  );
  // A live thread can refresh repeatedly without changing navigation. Keep a
  // request sequence separate from the workspace/navigation liveness token so
  // an older activity response can never overwrite a newer one.
  const threadRefreshSeq = useRef(0);
  const markedRead = useRef(new Map<string, number>());
  const channelRefreshSeq = useRef(0);
  // Each Home item's Add reaction trigger, by message id: where focus goes
  // when the activated pill was the viewer's only row and unmounts.
  const homeLikeTriggers = useRef(new Map<string, HTMLButtonElement>());
  const threadComposerRef = useRef<HTMLDivElement | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  // A failed run's ask-again readies the comment box; it never sends.
  const commentComposer = useRef<MentionComposerHandle>(null);
  const askAgainInComment = useCallback((agentId: string, mention: boolean) => {
    if (mention) commentComposer.current?.mention(agentMentionId(agentId));
    else commentComposer.current?.focus();
  }, []);
  const flatChatListRef = useRef<ChatMessageListHandle | null>(null);
  const messageNodes = useRef(new Map<string, HTMLElement>());
  // Stable so the ChatMessageList and ThreadMessages memo boundaries hold
  // across draft keystrokes.
  const setMessageNode = useCallback((messageId: string, element: HTMLElement | null) => {
    if (element) messageNodes.current.set(messageId, element);
    else messageNodes.current.delete(messageId);
  }, []);
  const focusedMessageJump = useRef<string | null>(null);

  // One composer shows at a time. A new post or message starts a new
  // conversation; this view reads dispatch only for an open thread.
  const agentOffer = useAgentOffer({
    workspaceId,
    scope: `${workspaceId}:${
      nav.level === "thread"
        ? `thread:${nav.thread.id}`
        : nav.level === "channel"
          ? `channel:${nav.channel.id}`
          : nav.level === "direct"
            ? `direct:${nav.conversationId}`
            : nav.level
    }`,
    setup: props.agentSetup,
    dispatch: nav.level === "thread" ? dispatchState : NEW_CONVERSATION,
    reach: props.workspacePath,
  });

  const sendContextKey =
    nav.level === "thread"
      ? `${workspaceId}:thread:${nav.thread.id}`
      : nav.level === "channel"
        ? `${workspaceId}:channel:${nav.channel.id}`
        : `${workspaceId}:${nav.level}`;
  const activeSendContext = useRef(sendContextKey);
  activeSendContext.current = sendContextKey;
  const latestComposerState = useRef({
    poll,
    replyMessageId: replyTarget?.messageId,
    resolveTargetMessageId,
  });
  latestComposerState.current = {
    poll,
    replyMessageId: replyTarget?.messageId,
    resolveTargetMessageId,
  };
  const latestDecisions = useRef(decisions);
  latestDecisions.current = decisions;
  useEffect(() => {
    const contextIsSending = inFlightSendByContext.current.has(sendContextKey);
    sendingRef.current = contextIsSending;
    setSending(contextIsSending);
  }, [sendContextKey]);

  // `background` marks a refresh the user did not ask for (the navigator's
  // badge catch-up). It must not disturb what the user is doing:
  //  - It must not touch liveToken. That token means "everything in flight is
  //    now stale", and createChannel, joinShared and shareChannel capture it
  //    to decide whether their own completion still counts. A bump here would
  //    make a badge refresh landing mid-mutation discard the mutation's
  //    successful result and leave the create form or the old invite on
  //    screen. Latest-wins among overview refreshes uses its own sequence
  //    instead; the captured token is still checked, so a workspace switch or
  //    a user navigation still discards this response.
  //  - A transient failure must not replace a working navigator with an error
  //    card. The user asked for nothing, so there is nothing to report.
  //
  // One issue order over every commit into these surfaces, with a watermark
  // per lane. A reader takes a ticket when it issues its request and commits a
  // lane only if no newer ticket landed there first, the same commit-time
  // watermark as the workspace file listing. Lanes exist because these
  // readers answer different questions. refreshOverview answers all three.
  // refreshShares answers both share lanes. refreshChannelBadges answers the
  // channel listing and the joined grants its listing just synced, and
  // nothing about the relay-backed rows. One sequence over all of them would
  // let a joined-only correction discard a full share read still in flight.
  // One sequence per reader would let two readers undo each other: the person
  // you just invited vanishes, or a cleared badge comes back.
  const commitTicket = useRef(0);
  const committedLane = useRef<Record<CommitLane, number>>({
    overview: 0,
    joinedShares: 0,
    relayShares: 0,
    relayReach: 0,
  });
  const takeCommitTicket = useCallback(() => (commitTicket.current = nextChatRead()), []);
  // The newest reveal (a notice's Open), and what Chats has seen of its
  // invitation since. Every share listing that started after the reveal
  // records whether it answered; nothing waits on a particular read.
  // `owedFrom` holds the share ticket the reveal began at, so a read already
  // running before it counts for nothing.
  const [owed, setOwed] = useState<({ reveal: ChatsInvitation } & InvitationLists) | null>(null);
  const owedFrom = useRef<{ shareTicket: number } | null>(null);
  const noteListing = useCallback((list: "shares", startedAt: number, listed: boolean) => {
    const from = owedFrom.current;
    if (from === null || startedAt <= from.shareTicket) return;
    setOwed((current) => {
      if (current === null) return current;
      const next = nextInvitationList(current[list], listed);
      return next === current[list] ? current : { ...current, [list]: next };
    });
  }, []);
  // Claim every lane in `lanes`, or none of them. A response writes exactly
  // what it claims, so a reader that can only speak for part of what it is
  // about to write must not claim the rest and then write it anyway.
  const claimLanes = useCallback((lanes: readonly CommitLane[], ticket: number): boolean => {
    if (lanes.some((lane) => ticket <= committedLane.current[lane])) return false;
    for (const lane of lanes) committedLane.current[lane] = ticket;
    return true;
  }, []);
  const joinedOrder = useRef<JoinedLaneOrder>(emptyJoinedLaneOrder());
  // The cloud-session era share reads are issued under. A session change
  // bumps it, and the commit point refuses any response from an older era —
  // the same liveToken discipline the DM path uses. Defense in depth with
  // the listing's sessionKey: the generation kills stale IN-FLIGHT responses
  // (an old account's read landing after the switch), the key kills stale
  // CACHE (preservation can only keep the same session's rows).
  const sessionGeneration = useRef(0);
  // The one place a full share listing lands, whichever reader produced it.
  // Success commits per lane: each takes the newest answer it has.
  //
  // A failed lookup says nothing about either lane, and "unknown" is a state
  // of the whole listing — there is no way to store it for one lane alone. So
  // it may commit only when it owns both lanes. Otherwise a response that
  // learned nothing would discard a newer joined-grant answer and lock every
  // channel through channelIsLocked until some later refresh succeeded.
  // Read the committed listing from an async callback (see latestComposerState).
  const latestChannelShares = useRef(channelShares);
  latestChannelShares.current = channelShares;
  // The declaration a reader that has no fresher channel list sends. Readers
  // that just read one (refreshOverview, refreshChannelBadges) declare from
  // that instead — it is newer, and a channel this surface is about to show
  // must be in the scope or channelIsLocked locks it.
  // NULL while the overview is unresolved, and that is not the same as "shows
  // nothing". A read that named nothing answers the lane for nothing, and an
  // unanswered channel locks — so a reader that cannot say what it shows must
  // not ask at all.
  const latestShownWireIds = useRef<string[] | null>(null);
  latestShownWireIds.current =
    overview.status === "ready"
      ? shownChannelWireIds(overview.channels, channelShares?.received ?? [])
      : null;
  // The one path that writes joined answers: the lane claim decides who may
  // evict, the declaration above decides what survives, and planJoinedCommit
  // decides everything else.
  const planJoinedWrite = useCallback(
    (ticket: number, answers: readonly JoinedChannelAnswer[]): JoinedCommit | null =>
      planJoinedCommit(joinedOrder.current, {
        workspaceId,
        ticket,
        answers,
        newestForLane: claimLanes(["joinedShares"], ticket),
        shown: latestShownWireIds.current,
      }),
    [claimLanes, workspaceId],
  );
  const commitShareListing = useCallback(
    (
      ticket: number,
      session: number,
      value: ListChatChannelSharesResult | null,
      options?: { background?: boolean },
    ) => {
      // A response issued under an older cloud session commits nothing: its
      // rows belong to an account the user has left.
      if (session !== sessionGeneration.current) return;
      noteListing("shares", ticket, value?.relay.state === "answered");
      // A failed lookup for a refresh nobody asked for is not an answer. It
      // fills in only where nothing has answered yet — so the surface resolves
      // instead of waiting on a request that may never return — and it takes
      // no lane, so a real answer still in flight replaces it even though it
      // was issued earlier. Where something has answered, it says nothing at
      // all and the cached rows stand.
      if (value === null && options?.background) {
        const answered =
          committedLane.current.joinedShares > 0 || committedLane.current.relayShares > 0;
        if (answered) return;
        setChannelShares(null);
        // Claims NO lane, reachability included. This refresh learned nothing
        // and only fills in where nothing has answered yet — so a real answer
        // still in flight, issued earlier and therefore holding an older
        // ticket, must still be able to correct it. Taking the lane here left
        // "dohc could not read your shares" standing over a listing that then
        // arrived and worked.
        setShareReadFailure({ kind: "unreachable" });
        setSharesWorkspaceId(workspaceId);
        return;
      }
      // A failure the user asked for answers "unknown", which is the whole
      // listing. It commits only while it owns both lanes — claiming one and
      // leaving it unwritten would starve the reader that can answer it.
      if (value === null) {
        if (!claimLanes(["joinedShares", "relayShares"], ticket)) return;
        setChannelShares(null);
        // The listing did not answer at all, so the surface says so. Without
        // this the user sees an empty sharing surface and every channel
        // read-only, with nothing naming either.
        if (claimLanes(["relayReach"], ticket)) {
          setShareReadFailure({ kind: "unreachable" });
        }
        setSharesWorkspaceId(workspaceId);
        return;
      }
      // Whether dohc could read the relay is its own answer, and every
      // resolved listing carries it — including the unreachable one, which
      // claims no row lane at all.
      const nextFailure: ShareReadFailure | null =
        value.relay.state === "unreachable"
          ? { kind: "unreachable" }
          : value.relay.state === "over-limit"
            ? {
                kind: "over-limit",
                lanes: value.relay.lanes,
                limit: value.relay.limit,
              }
            : null;
      // A refresh nobody asked for may take the reachability lane only when it
      // established an account-scoped answer. The test is what the read
      // learned, not which sentinel it returned: a background read that
      // resolved "unreachable" or "over-limit" established no listing, exactly
      // like one that rejected, and taking the lane over either would let it
      // outrank an authoritative answer still in flight — leaving the notice
      // standing over a listing that then arrived and worked. Keying this on
      // `value === null` covered one of the three shapes.
      //
      // It may still say so where nothing has answered yet, so the surface
      // resolves instead of waiting on a request that may never return.
      const establishedRelayFact =
        value.relay.state === "answered" || value.relay.state === "signed-out";
      if (!options?.background || establishedRelayFact) {
        if (claimLanes(["relayReach"], ticket)) setShareReadFailure(nextFailure);
      } else if (ticket > committedLane.current.relayReach) {
        // It may still say so — an outage the user should see is a real fact,
        // and refusing to show it would trade one silence for another. It
        // reads the watermark without taking it: newer than what is displayed,
        // so a late-arriving older outage cannot repaint over a fresher
        // answer; unclaimed, so an authoritative answer still in flight on an
        // older ticket can still land and clear it.
        setShareReadFailure(nextFailure);
      }
      // The relay lanes are only this answer's to write when it learned an
      // account-scoped fact: the relay's rows, or that no session exists
      // (signed out — cached rows must clear; another account's invitations
      // and recipient emails must not survive a logout). "Unreachable" is not
      // an empty listing: the cached rows stand, and the unclaimed lane lets
      // a real relay answer land its rows.
      // Over-limit is non-authoritative for the same reason unreachable is:
      // dohc has no listing it can stand behind, so the cached rows are still
      // the best thing it knows, and the unclaimed lane lets a listing that
      // later fits land its rows.
      const relayAuthoritative =
        value.relay.state !== "unreachable" && value.relay.state !== "over-limit";
      const listing: ShareListing =
        value.relay.state === "answered"
          ? {
              joined: value.joined,
              granted: value.relay.granted,
              received: value.relay.received,
              removed: value.relay.removed,
              sessionKey: value.sessionKey,
            }
          : {
              joined: value.joined,
              granted: [],
              received: [],
              removed: [],
              sessionKey: value.sessionKey,
            };
      // Claim each lane independently, even when nothing has resolved yet:
      // two lookups settling in one React batch both read a null ref, and an
      // all-or-nothing claim would let an unreachable answer's joined claim
      // discard an older reached answer's authoritative relay rows. The
      // functional update sees a batch-mate's queued listing, so every
      // claimed lane is written.
      const joined = planJoinedWrite(ticket, value.joined);
      const relay = relayAuthoritative && claimLanes(["relayShares"], ticket);
      if (joined === null && !relay) return;
      setChannelShares((current) => {
        if (current === null) {
          // Nothing to merge into. Only an answer that vouches for the joined
          // rows may seed the listing — they decide channelIsLocked, and a
          // relay-only claim seeding stale joined rows would unlock what
          // nothing has vouched for. It must own the whole lane, not a few
          // wires of it: a newer read that could not answer sets this null on
          // purpose, and re-seeding would put these relay rows back over it.
          return joined?.ownsLane ? { ...listing, joined: joined.write([]) } : current;
        }
        // The cached relay rows are account-scoped: they are preservable
        // only for the same session. Under any other session — a login, a
        // switch — they are never candidates, whatever the relay lane
        // claims, so an unreachable relay on the new account cannot show
        // the previous account's invitations and emails.
        const base =
          current.sessionKey === value.sessionKey
            ? current
            : {
                ...current,
                granted: [],
                received: [],
                sessionKey: value.sessionKey,
              };
        return mergeShareLanes(base, listing, { joined, relay });
      });
      setSharesWorkspaceId(workspaceId);
    },
    [claimLanes, noteListing, planJoinedWrite, workspaceId],
  );
  const refreshOverview = useCallback(
    async (options?: { background?: boolean; localOnly?: boolean }): Promise<void> => {
      const token = options?.background ? liveToken.current : ++liveToken.current;
      const localFirst =
        sidebarNavigator &&
        hasOverviewSnapshot &&
        !options?.background &&
        !options?.localOnly &&
        !hasReadyOverviewRef.current;
      const localTicket = localFirst ? takeCommitTicket() : 0;
      const ticket = takeCommitTicket();
      const session = sessionGeneration.current;
      const scopeKey = cacheScopeRef.current.scopeKey;
      const readChannels = (localOnly?: boolean) =>
        bridge().listChatChannels(localOnly ? { workspaceId, localOnly: true } : { workspaceId });
      // A refresh nobody asked for never changes what the surface says until
      // it has an answer — and this runs before it knows anything. Taking an
      // error card down here left no Try again to press, and by the rule in
      // the catch below there was nothing to put back: a permanent spinner.
      if (!options?.background) {
        setOverview((current) => (current.status === "ready" ? current : { status: "loading" }));
      }
      try {
        if (options?.localOnly) {
          const local = await readChannels(true);
          if (token !== liveToken.current) return;
          if (claimLanes(["overview"], ticket)) {
            hasReadyOverviewRef.current = true;
            setOverview({
              status: "ready",
              channels: local.channels,
              fileThreads: local.fileThreads,
              readAt: ticket,
            });
          }
          return;
        }
        if (localFirst) {
          const local = await readChannels(true);
          if (token !== liveToken.current) return;
          if (claimLanes(["overview"], localTicket)) {
            hasReadyOverviewRef.current = true;
            setOverview({
              status: "ready",
              channels: local.channels,
              fileThreads: local.fileThreads,
              readAt: localTicket,
              scopeKey,
            });
          }
        }
        // The channel listing first, and not beside the share read: the share
        // read now has to be told which channels this surface is showing, and
        // that is what the listing answers. The listing also syncs joined
        // shared channels before it reads, so a channel a sync just pulled is
        // in the declaration rather than missing from it for a whole cycle.
        const result = await readChannels(false);
        if (token !== liveToken.current) return;
        if (sidebarNavigator && claimLanes(["overview"], ticket)) {
          hasReadyOverviewRef.current = true;
          setOverview({
            status: "ready",
            channels: result.channels,
            fileThreads: result.fileThreads,
            readAt: ticket,
            scopeKey,
          });
        }
        // Sharing is OPTIONAL: solo / signed-out workspaces simply render
        // without the sharing affordances. Whether the lookup failed is kept
        // separate from what it returned — null is not an answer, it is the
        // absence of one, and it fails closed in channelIsLocked.
        const shares = await bridge()
          .listChatChannelShares({
            workspaceId,
            channelWireIds: shownChannelWireIds(
              result.channels,
              latestChannelShares.current?.received ?? [],
            ),
          })
          .then((value) => ({ answered: true, value }) as const)
          .catch(() => ({ answered: false, value: null }) as const);
        if (token !== liveToken.current) return;
        // commitShareListing decides what a failure is worth: for a refresh
        // nobody asked for, only a placeholder where nothing has answered yet.
        commitShareListing(ticket, session, shares.value, {
          background: options?.background === true,
        });
        // The channel list settles with its share answer, not before it: a
        // list rendered while the joined lane is still unknown is a list of
        // locked channels, and the flash back to writable is worse than
        // holding the load a moment longer.
        if (!sidebarNavigator && claimLanes(["overview"], ticket)) {
          setOverview({
            status: "ready",
            channels: result.channels,
            fileThreads: result.fileThreads,
            readAt: ticket,
            scopeKey,
          });
        }
      } catch (error) {
        if (token !== liveToken.current) return;
        // The channel list did not answer, so neither did its share listing.
        if (session === sessionGeneration.current) noteListing("shares", ticket, false);
        // A refresh nobody asked for never reports a failure. There is nothing
        // to tell a user who asked for nothing, and a failure holds no answer
        // for the lane — so claiming it would only discard the answer of
        // whoever IS still in flight: a working list on screen, or the load
        // the surface is waiting on. Someone always owns settling it, because
        // every foreground refresh commits its own failure.
        if (options?.background) return;
        if (!claimLanes(["overview"], ticket)) return;
        setOverview({
          status: "unavailable",
          message: ipcErrorMessage(error, "dohc could not load Chats."),
        });
      }
    },
    [
      claimLanes,
      commitShareListing,
      hasOverviewSnapshot,
      noteListing,
      sidebarNavigator,
      takeCommitTicket,
      workspaceId,
    ],
  );

  // The sidebar shows each agent's chat, which dohc makes for each agent it can start.
  const settingsAgents = useMemo(
    () => (props.userSettings ? listAgents(props.userSettings) : []),
    [props.userSettings],
  );
  const awaitingAgentChannel = Boolean(
    props.userSettings &&
    overview.status === "ready" &&
    runnableAgents(props.userSettings).some(
      (agent) =>
        !overview.channels.some(
          (channel) => channel.kind === "agent" && channel.agentId === agent.id,
        ),
    ),
  );
  useEffect(() => {
    if (!awaitingAgentChannel) return;
    const unsubscribe = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId === workspaceId) void refreshOverview({ background: true });
    });
    void refreshOverview({ background: true });
    return unsubscribe;
  }, [awaitingAgentChannel, refreshOverview, workspaceId]);

  // Badge-only refresh for activity nobody asked for. It reads only the
  // channel listing and the joined grants (local questions), takes commit
  // tickets like every other reader so it cannot discard a refresh the user
  // asked for, and keeps one listing in flight: activity arriving mid-read
  // runs exactly one more pass when the read settles. liveToken decides what
  // a drain may do; the record only says who holds the slot.
  const badgeRead = useRef<{ token: number; pending: boolean } | null>(null);
  const refreshChannelBadges = useCallback(async (): Promise<void> => {
    const active = badgeRead.current;
    // Queue onto a read only while it can still deliver. Its listing syncs
    // shared channels over the relay, which can stall for as long as the
    // network wants to; once a navigation or a mutation has moved liveToken
    // past it, that read can commit nothing, and waiting on it would strand
    // every later badge behind a request that is never coming back.
    if (active !== null && active.token === liveToken.current) {
      active.pending = true;
      return;
    }
    // Any other leftover drain has nothing left to say: whatever moved
    // liveToken past it — a switch, a navigation, a mutation — already took
    // away its right to commit. Take the slot.
    const mine = { token: liveToken.current, pending: false };
    badgeRead.current = mine;
    try {
      do {
        mine.pending = false;
        mine.token = liveToken.current;
        const token = mine.token;
        const ticket = takeCommitTicket();
        const session = sessionGeneration.current;
        const scopeKey = cacheScopeRef.current.scopeKey;
        const isCurrent = () => token === liveToken.current;
        try {
          const result = await bridge().listChatChannels({ workspaceId });
          if (!isCurrent()) return;
          if (claimLanes(["overview"], ticket)) {
            // Settle the surface even while the initial load is still waiting
            // on its share lookup. This answer is newer than the one that load
            // will bring, and the reader that owns the share lanes is still
            // free to fill them in.
            setOverview({
              status: "ready",
              channels: result.channels,
              fileThreads: result.fileThreads,
              readAt: ticket,
              scopeKey,
            });
          }
          // The listing above syncs joined shared channels before it reads, and
          // the registry it syncs into decides what this workspace joined,
          // whether a grant was revoked, and whether one was downgraded. Every
          // one of those reaches the list as a channel this view would
          // otherwise read as its own: sharing offered on someone else's
          // channel, a composer on a read-only grant.
          //
          // So ask every pass. The rows are local — no relay, no engine — and
          // asking only when this view already knew of a joined channel missed
          // the first one, which is exactly when the surface is most wrong.
          const cachedShares = latestChannelShares.current;
          if (cachedShares === null) {
            // Nothing has answered the share lanes yet, and this pass has just
            // put a newer channel list on screen than the lookup that will
            // seed them was scoped to. A channel this pass added would get no
            // answer from that lookup at all, and unanswered locks it — so the
            // pass that shows the list asks about the list, relay rows and
            // all. They are exactly its business while the surface has none.
            //
            // A failure is not: the lookup that owns the lanes is still in
            // flight, and committing an unknown here would only bar it.
            const seedTicket = takeCommitTicket();
            const seed = await bridge()
              .listChatChannelShares({
                workspaceId,
                channelWireIds: shownChannelWireIds(result.channels, []),
              })
              .catch(() => null);
            if (seed !== null && isCurrent()) {
              commitShareListing(seedTicket, session, seed, { background: true });
            } else if (isCurrent() && session === sessionGeneration.current) {
              // Not committed, but a reveal still learns the read failed.
              noteListing("shares", seedTicket, false);
            }
          } else {
            const sharesTicket = takeCommitTicket();
            const refreshed = await bridge().listJoinedSharedChannels({
              workspaceId,
              // The channels this pass just listed, plus the invitations
              // already on the sharing surface. This read speaks for no relay
              // lane, so the cached invitations are the ones it must cover:
              // a narrower scope would drop their answers and offer Join for
              // a channel this workspace is already in.
              channelWireIds: shownChannelWireIds(result.channels, cachedShares.received),
            });
            // Only the joined lane, which is all this read answers. Leaving the
            // relay-backed lane alone also lets a full share read still in
            // flight land its own rows.
            // Planning advances the lane's ordering, so it must not run for a
            // write that cannot land. This read can only correct a listing,
            // and a failure the user asked for may have nulled it while the
            // read was in flight.
            const joined =
              isCurrent() && latestChannelShares.current !== null
                ? planJoinedWrite(sharesTicket, refreshed.joined)
                : null;
            if (joined !== null) {
              setChannelShares((current) =>
                // This read speaks for no relay lane, so it can correct a
                // listing but never establish one.
                current === null
                  ? current
                  : mergeShareLanes(
                      current,
                      // The unclaimed relay lane keeps the current rows and
                      // their session key; this local read speaks for neither.
                      {
                        granted: [],
                        received: [],
                        removed: [],
                        joined: refreshed.joined,
                        sessionKey: null,
                      },
                      { joined, relay: false },
                    ),
              );
            }
          }
        } catch {
          // Nobody asked for this refresh: a stale badge beats an error card.
        }
        // A queued pass belongs to the token era it was queued in, and it may
        // only run while this drain still holds the slot.
      } while (mine.pending && mine.token === liveToken.current && badgeRead.current === mine);
    } finally {
      if (badgeRead.current === mine) badgeRead.current = null;
    }
  }, [commitShareListing, planJoinedWrite, takeCommitTicket, workspaceId]);

  const refreshBookmarks = useCallback(async () => {
    const workspaceGeneration = bookmarkWorkspaceGeneration.current;
    const listGeneration = ++bookmarkListGeneration.current;
    const mutationGeneration = bookmarkMutationGeneration.current;
    const desktopBridge = bridge();
    // Older preload fixtures deliberately omit newly added additive surfaces.
    // A joined workspace keeps no saved messages yet.
    if (inJoinedWorkspace || typeof desktopBridge.listChatBookmarks !== "function") return;
    try {
      const result = await desktopBridge.listChatBookmarks({ workspaceId });
      if (
        workspaceGeneration !== bookmarkWorkspaceGeneration.current ||
        listGeneration !== bookmarkListGeneration.current ||
        mutationGeneration !== bookmarkMutationGeneration.current
      ) {
        return;
      }
      // An archive whose page did not move stays saved, so archiving it again can move the page.
      setBookmarks(
        result.bookmarks.filter(
          (bookmark) =>
            bookmark.state === "active" ||
            (bookmark.state === "archived" && bookmark.projectionState === "failed"),
        ),
      );
    } catch {
      // A projection problem must not make the core chat surface unavailable.
    }
  }, [inJoinedWorkspace, workspaceId]);

  // Workspace switch: drop everything stale and reload from the top.
  useEffect(() => {
    liveToken.current += 1;
    resetForWorkspace();
    bookmarkWorkspaceGeneration.current += 1;
    bookmarkListGeneration.current += 1;
    bookmarkMutationGeneration.current += 1;
    bookmarkMutationByKey.current.clear();
    setNav({ level: "channels" });
    setGroupLanes({ workspaceId, lanes: {} });
    setChannelThreads([]);
    setFeedPosts({});
    setMessages([]);
    setDecisions([]);
    setAttachments([]);
    setRunRecords({});
    setDispatchState(null);
    setDispatchActionBusy(false);
    setComposer("");
    setPoll(null);
    setReplyTarget(null);
    setResolveTargetMessageId(null);
    setPollOptionsSelected(new Map());
    setPollOtherDrafts(new Map());
    setFlashMessageId(null);
    messageNodes.current.clear();
    setNewThreadBody("");
    groupLaneSlotRef.current = undefined;
    setGroupLaneSlot(undefined);
    for (const text of groupLaneTexts.current.values()) text.set("");
    setNewThreadPoll(null);
    resetGroupForm();
    const cached =
      cachedOverviewRef.current?.workspaceId === workspaceId ? cachedOverviewRef.current : null;
    setChannelShares(cached?.shares ?? null);
    setShareReadFailure(cached?.shareReadFailure ?? null);
    setSharesWorkspaceId(cached?.shares ? workspaceId : null);
    // Nothing is committed for the new workspace yet. Tickets stay monotonic:
    // an in-flight response from the old workspace holds an older ticket and
    // fails the token check. The session generation moves too, because
    // refreshShares commits under IT rather than the nav token — an old
    // workspace's share listing must be refused at the commit point.
    sessionGeneration.current += 1;
    committedLane.current = {
      overview: 0,
      joinedShares: 0,
      relayShares: 0,
      relayReach: 0,
    };
    setSharePanelOpen(false);
    setGroupSettingsFor(null);
    setJoiningShareId(null);
    setBookmarks([]);
    setBookmarkBusy(new Set());
    const unseededInitial = seededRef.current ? undefined : initialNavRef.current;
    const uncachedPartialGroup =
      conversationSurface &&
      !cached &&
      unseededInitial?.level === "channel" &&
      unseededInitial.channel.kind === "channel" &&
      unseededInitial.channel.type === undefined;
    const uncachedCompleteChannel =
      conversationSurface && !cached
        ? unseededInitial?.level === "thread"
          ? unseededInitial.channel
          : unseededInitial?.level === "channel" && !uncachedPartialGroup
            ? unseededInitial.channel
            : null
        : null;
    hasReadyOverviewRef.current = cached !== null || uncachedCompleteChannel !== null;
    setOverview(
      cached
        ? {
            status: "ready",
            channels: cached.channels,
            fileThreads: cached.fileThreads,
            readAt: cached.readAt,
          }
        : uncachedCompleteChannel
          ? {
              status: "ready",
              channels: [uncachedCompleteChannel],
              fileThreads: [],
              readAt: 0,
            }
          : { status: "loading" },
    );
    if (!directPage) {
      // A page with a cached list or complete seed opens its conversation first, then
      // refreshes in the background; an uncached partial Group stub hydrates locally first.
      if (uncachedCompleteChannel) {
        localOnlyHydrated.current = true;
      } else if (uncachedPartialGroup) {
        localOnlyHydrated.current = true;
        void refreshOverview({ localOnly: true });
      } else if (!(conversationSurface && cached)) {
        void refreshOverview();
      }
      void refreshBookmarks();
    }
    return () => {
      liveToken.current += 1;
      resetForWorkspace();
      bookmarkWorkspaceGeneration.current += 1;
      bookmarkListGeneration.current += 1;
      bookmarkMutationGeneration.current += 1;
      bookmarkMutationByKey.current.clear();
    };
  }, [
    conversationSurface,
    directPage,
    refreshBookmarks,
    refreshOverview,
    resetForWorkspace,
    resetGroupForm,
    workspaceId,
  ]);

  useEffect(() => {
    if (overview.status !== "ready" || overview.readAt === 0) return;
    onOverviewSnapshotRef.current?.({
      workspaceId,
      channels: overview.channels.map((channel) => ({
        ...channel,
        unreadCount: settled?.unread.get(channel.id) ?? channel.unreadCount,
      })),
      fileThreads: overview.fileThreads,
      readAt: settled?.at ?? overview.readAt,
      shares: sharesWorkspaceId === workspaceId ? channelShares : null,
      shareReadFailure: sharesWorkspaceId === workspaceId ? shareReadFailure : null,
    });
  }, [channelShares, overview, settled, shareReadFailure, sharesWorkspaceId, workspaceId]);

  const bookmarkFor = useCallback(
    (targetKind: "message" | "thread", targetId: string) =>
      bookmarks.find(
        (bookmark) => bookmark.targetKind === targetKind && bookmark.targetId === targetId,
      ),
    [bookmarks],
  );

  const toggleBookmark = useCallback(
    async (input: {
      target:
        | { kind: "thread"; threadId: string }
        | { kind: "message"; threadId: string; messageId: string };
      mode: "live" | "snapshot";
    }) => {
      const targetId =
        input.target.kind === "thread" ? input.target.threadId : input.target.messageId;
      const key = `${input.target.kind}:${targetId}`;
      if (bookmarkBusy.has(key) || bookmarkMutationByKey.current.has(key)) return;
      const existing = bookmarkFor(input.target.kind, targetId);
      const workspaceGeneration = bookmarkWorkspaceGeneration.current;
      const mutationGeneration = ++bookmarkMutationGeneration.current;
      // A list response that began before this write reflects older storage
      // and must never erase the mutation result when it eventually resolves.
      bookmarkListGeneration.current += 1;
      bookmarkMutationByKey.current.set(key, mutationGeneration);
      const mutationIsCurrent = () =>
        workspaceGeneration === bookmarkWorkspaceGeneration.current &&
        bookmarkMutationByKey.current.get(key) === mutationGeneration;
      if (!mutationIsCurrent()) return;
      setBookmarkBusy((current) => new Set(current).add(key));
      try {
        if (existing) {
          await bridge().archiveChatBookmark({
            workspaceId,
            bookmarkId: existing.bookmarkId,
          });
          if (!mutationIsCurrent()) return;
          setBookmarks((current) =>
            current.filter((bookmark) => bookmark.bookmarkId !== existing.bookmarkId),
          );
          props.onBookmarkArchived?.(existing.destinationPath);
        } else {
          const result = await bridge().saveChatBookmark({
            workspaceId,
            target: input.target,
            mode: input.mode,
          });
          if (!mutationIsCurrent()) return;
          setBookmarks((current) => [
            ...current.filter((bookmark) => bookmark.bookmarkId !== result.bookmark.bookmarkId),
            result.bookmark,
          ]);
        }
      } catch (error) {
        if (mutationIsCurrent()) {
          // An archive refused for live editing can run again after Stop.
          const refusedPage =
            existing && isLivePageOwnedRefusal(error) ? existing.destinationPath : undefined;
          props.onError(
            ipcErrorMessage(error, "dohc could not update this bookmark."),
            error,
            refusedPage !== undefined ? () => void toggleBookmark(input) : undefined,
            refusedPage,
          );
        }
      } finally {
        if (mutationIsCurrent()) {
          setBookmarkBusy((current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          });
          bookmarkMutationByKey.current.delete(key);
        }
      }
    },
    [bookmarkBusy, bookmarkFor, props.onBookmarkArchived, props.onError, workspaceId],
  );

  // The panel navigator hands every conversation to the page instance, so it
  // never reaches the mark-read above and its channel, file-thread, and DM
  // badges would keep the counts fetched at mount until it remounted. The
  // shell bumps readRevision after each landed local-thread read; the mount
  // value belongs to the load effect above, so only later ones refetch.
  const seenOverviewRevisions = useRef({
    read: props.readRevision,
    thread: props.threadRevision,
  });
  useEffect(() => {
    const revisions = {
      read: props.readRevision,
      thread: props.threadRevision,
    };
    if (
      revisions.read === seenOverviewRevisions.current.read &&
      revisions.thread === seenOverviewRevisions.current.thread
    ) {
      return;
    }
    seenOverviewRevisions.current = revisions;
    void refreshOverview({ background: true });
  }, [props.readRevision, props.threadRevision, refreshOverview]);

  useEffect(() => {
    if (conversationSurface && !showDirectory) return;
    return chatReadHolds().onSettled(workspaceId, () => void readNewest());
  }, [conversationSurface, readNewest, showDirectory, workspaceId]);

  useEffect(() => {
    if (settled) void readNewest();
  }, [overview.status === "ready" ? overview.readAt : null, readNewest]);

  const loadChannelSnapshot = useCallback(
    async (channelId: string): Promise<ChannelSnapshot> => {
      const ticket = reactions.ticket();
      const result = await bridge().listChannelThreads({ workspaceId, channelId });
      // Each preview answers for its opening message only.
      reactions.ingest(
        result.threads.flatMap((thread) =>
          thread.openingMessage
            ? [
                {
                  threadId: thread.id,
                  messageIds: [thread.openingMessage.id],
                  reactions: thread.openingMessage.reactions ?? [],
                  ...(result.viewerAuthorId ? { viewerAuthorId: result.viewerAuthorId } : {}),
                  ticket,
                },
              ]
            : [],
        ),
      );
      return {
        threads: result.threads,
        feedPosts: Object.fromEntries(
          result.threads.map((thread) => {
            const preview = thread.openingMessage;
            return [
              thread.id,
              {
                openingMessage: preview
                  ? {
                      presentation: preview.presentation,
                      id: preview.id,
                      authorKind: preview.authorKind,
                      authorDisplayName: preview.authorDisplayName,
                      authorOwnerDisplayName: preview.authorOwnerDisplayName,
                      authorUserId: preview.authorUserId,
                      createdAtMs: preview.createdAtMs,
                      bodySnippet: preview.bodySnippet,
                      ...(preview.automation ? { automation: preview.automation } : {}),
                      ...(preview.authorReported ? { authorReported: preview.authorReported } : {}),
                      ...(preview.deletedAtMs === undefined
                        ? {}
                        : { deletedAtMs: preview.deletedAtMs }),
                    }
                  : null,
                reactions: preview?.reactions ?? [],
                viewerAuthorId: result.viewerAuthorId ?? "",
              },
            ] as const;
          }),
        ),
      };
    },
    [reactions, workspaceId],
  );

  const applyChannelSnapshot = useCallback((snapshot: ChannelSnapshot) => {
    setChannelThreads(snapshot.threads);
    setFeedPosts(snapshot.feedPosts);
  }, []);

  const [lastRead, setLastRead] = useState<{
    id: string;
    ok: boolean;
    report?: () => void;
  } | null>(null);
  const [goneIn, setGoneIn] = useState<string | null>(null);
  const retryRead = useRef<() => void | false>(() => {});
  const readFailed = useCallback(
    (id: string, words: string, error: unknown, token: number) => {
      let sent = false;
      const report = () => {
        if (sent) return;
        sent = true;
        props.onError(ipcErrorMessage(error, words), error, () =>
          token === liveToken.current ? retryRead.current() : undefined,
        );
      };
      setLastRead((was) => (was?.id === id && !was.ok ? was : { id, ok: false, report }));
    },
    [props.onError],
  );
  const readWorked = useCallback((id: string) => setLastRead({ id, ok: true }), []);
  const openChannel = useCallback(
    async (
      channel: ChatChannelRecord,
      lane?: GroupLane,
      focusMessageId?: string,
      focusThreadId?: string,
    ) => {
      const token = ++liveToken.current;
      const refreshSeq = ++channelRefreshSeq.current;
      const listed = listedChannel(channel, latestChannels.current);
      setLastRead(null);
      setNav({
        level: "channel",
        channel: listed,
        ...(lane === "chat" ? { lane } : {}),
        ...(focusMessageId ? { focusMessageId } : {}),
        ...(focusThreadId ? { focusThreadId } : {}),
      });
      if (lane && listed.kind !== "agent" && listed.type === "both") {
        chooseGroupLane(listed.id, lane);
      }
      setSharePanelOpen(false);
      setGroupSettingsFor(null);
      // The posts it last showed, until they read again.
      const shown = viewCache?.posts.get(channel.id);
      applyChannelSnapshot(shown ?? { threads: [], feedPosts: {} });
      setDispatchState(null);
      setThreadsLoading(!shown);
      try {
        const snapshot = await loadChannelSnapshot(channel.id);
        if (token !== liveToken.current || refreshSeq !== channelRefreshSeq.current) {
          return;
        }
        applyChannelSnapshot(snapshot);
        readWorked(channel.id);
      } catch (error) {
        if (token !== liveToken.current || refreshSeq !== channelRefreshSeq.current) return;
        readFailed(channel.id, "dohc could not load this Group.", error, token);
      } finally {
        if (token === liveToken.current && refreshSeq === channelRefreshSeq.current) {
          setThreadsLoading(false);
        }
      }
    },
    [applyChannelSnapshot, chooseGroupLane, loadChannelSnapshot, readFailed, readWorked, viewCache],
  );

  const loadThreadSnapshot = useCallback(
    async (threadId: string): Promise<ThreadSnapshot> => {
      const ticket = reactions.ticket();
      const [
        result,
        reactionResult,
        decisionResult,
        attachmentResult,
        runResult,
        nextDispatchState,
      ] = await Promise.all([
        bridge().listChatMessages({ workspaceId, threadId }),
        bridge().listChatReactions({ workspaceId, threadId }),
        bridge().listChatThreadDecisions({ workspaceId, threadId }),
        bridge().listChatThreadAttachments({ workspaceId, threadId }),
        bridge()
          .chatRunRecordsForThread({ workspaceId, threadId })
          .catch(() => ({ runs: {} })),
        bridge().chatDispatchStateForThread({ workspaceId, threadId }),
      ]);
      reactions.ingest([{ threadId, ...reactionResult, ticket }]);
      return {
        messages: result.messages,
        decisions: decisionResult.decisions,
        attachments: attachmentResult.attachments,
        runRecords: runResult.runs,
        dispatchState: nextDispatchState,
      };
    },
    [reactions, workspaceId],
  );

  // A Group's access, from the Members list the relay answers this account.
  // Until someone else is in the workspace or can join it, a Group with no rule hides nothing.
  const loadGroupAccess = useCallback(
    async (wireId: string): Promise<GroupAccess> => {
      try {
        const result = await bridge().workspaceMembers({
          workspaceId,
          request: { action: "list" },
        });
        return result.status === "ready" ? groupAccessFrom(result.view, wireId) : "no-rules";
      } catch (cause) {
        if (refusalCode(cause) === WORKSPACE_NOT_SYNCED) return "no-rules";
        throw cause;
      }
    },
    [workspaceId],
  );
  // New group offers the Members picker once anyone else is in the workspace or the invite link is on.
  // A workspace that never synced has no one else; any other failure is no
  // connection, and the Group is made here as before.
  const loadNewGroupAccess = useCallback(async (): Promise<NewGroupAccess> => {
    try {
      const result = await bridge().workspaceMembers({ workspaceId, request: { action: "list" } });
      if (result.status !== "ready" || result.view.groupRules === null) return null;
      return othersInWorkspace(result.view) ? { memberLevel: result.view.memberLevel } : null;
    } catch (cause) {
      return refusalCode(cause) === WORKSPACE_NOT_SYNCED ? null : "offline";
    }
  }, [workspaceId]);
  // The owner and admins see which Groups a rule limits, from the same
  // Members list Group settings reads. Until it answers, no Group has a mark.
  const groupRules = useWorkspaceQuery(useWorkspaceSession(), {
    key: `chats-group-rules:${workspaceId}:${createsGroups}`,
    manual: !createsGroups,
    load: async () => {
      const result = await bridge().workspaceMembers({ workspaceId, request: { action: "list" } });
      return result.status === "ready" ? result.view : null;
    },
  });
  const retryGroupRules = groupRules.retry;
  const { onGroupAccessChanged } = props;
  const groupAccessChanged = useCallback(() => {
    if (onGroupAccessChanged) onGroupAccessChanged();
    else void retryGroupRules();
  }, [onGroupAccessChanged, retryGroupRules]);
  const seenGroupAccessRevision = useRef(props.groupAccessRevision);
  useEffect(() => {
    if (seenGroupAccessRevision.current === props.groupAccessRevision) return;
    seenGroupAccessRevision.current = props.groupAccessRevision;
    if (createsGroups) void retryGroupRules();
  }, [props.groupAccessRevision, retryGroupRules, createsGroups]);
  // The owner or another admin can change a rule on another computer, and
  // nothing tells this one, so coming back to the window reads the rules again.
  useEffect(() => {
    if (!createsGroups) return;
    const reread = () => void retryGroupRules();
    window.addEventListener("focus", reread);
    return () => window.removeEventListener("focus", reread);
  }, [retryGroupRules, createsGroups]);
  const groupAccessMark = (channel: ChatChannelRecord, size?: number) => {
    const view = groupRules.error ? null : groupRules.value;
    if (!view || channel.kind !== "channel" || !channel.wireId) return null;
    if (channel.wireId === GENERAL_CHANNEL_WIRE_ID) return null;
    const access = groupAccessFrom(view, channel.wireId);
    if (access === "no-rules" || (access.level !== "view" && access.level !== "none")) return null;
    return <GroupAccessMark level={access.level} {...(size ? { size } : {})} />;
  };
  const saveGroupAccess = useCallback(
    async (wireId: string, level: GroupRuleLevel | null): Promise<string | null> => {
      try {
        await bridge().workspaceMembers({
          workspaceId,
          request: { action: "group", group: wireId, level },
        });
        groupAccessChanged();
        return null;
      } catch (error) {
        return ipcErrorMessage(error, "dohc could not change this Group's access.");
      }
    },
    [workspaceId, groupAccessChanged],
  );

  // Derived lookups: a channel matches a grant by its wire id. A key
  // that is present with a null value means "asked, and this workspace holds
  // no grant" — an absent key means nobody asked, which is unknown.
  const joinedByWire = useMemo(() => {
    const map = new Map<string, JoinedSharedChannelRow | null>();
    for (const answer of channelShares?.joined ?? []) {
      map.set(answer.channelWireId, answer.joined);
    }
    return map;
  }, [channelShares]);

  // "read" asks whether opening a thread moves this reader's read mark. Read
  // state is the reader's own, so a Group at View takes no post but its posts
  // still count as read once shown.
  const channelIsLocked = useCallback(
    (channel: ChatChannelRecord, use: "post" | "read" = "post") => {
      // Share metadata is the authority for whether this local row is owned
      // or joined. If that authority is unavailable, fail closed: treating an
      // unknown joined channel as local would re-enable writes and read-cursor
      // mutations across a permission boundary.
      if (inJoinedWorkspace) {
        return (
          postingClosed !== undefined ||
          channel.kind !== "channel" ||
          !channel.wireId ||
          channel.wireId === GENERAL_CHANNEL_WIRE_ID ||
          (use === "post" &&
            groupLevels !== undefined &&
            (groupLevels.groups.get(channel.wireId) ?? groupLevels.groupDefault) === "view")
        );
      }
      if (channelShares === null) return true;
      // A channel with no wire identity cannot carry a grant at all.
      if (!channel.wireId) return false;
      const answer = joinedByWire.get(channel.wireId);
      // Not declared, so not answered — a channel the list gained since the
      // last read. Unanswered fails closed exactly like an unresolved
      // listing; the next refresh declares it and unlocks it.
      if (answer === undefined) return true;
      // Answered, and this workspace holds no grant: a plain local channel.
      if (answer === null) return false;
      return answer.access === "read-only" || answer.ended;
    },
    [channelShares, joinedByWire, inJoinedWorkspace, postingClosed, groupLevels],
  );

  const applyThreadSnapshot = useCallback(
    (threadId: string, snapshot: ThreadSnapshot, markRead: boolean) => {
      setMessages(snapshot.messages);
      setDecisions(snapshot.decisions);
      setAttachments(snapshot.attachments);
      setRunRecords(snapshot.runRecords);
      setDispatchState(snapshot.dispatchState);
      // Everything on screen is read: advance the monotonic cursor and clear
      // this thread's badge locally so back-navigation is immediately honest.
      const upToSequence = snapshot.messages.length;
      if (markRead) {
        setChannelThreads((current) =>
          current.map((entry) => (entry.id === threadId ? { ...entry, unreadCount: 0 } : entry)),
        );
        const marked = markedRead.current;
        const key = `${workspaceId}\u0000${threadId}`;
        if ((marked.get(key) ?? -1) >= upToSequence) return;
        marked.set(key, upToSequence);
        void bridge()
          .markChatThreadRead({ workspaceId, threadId, upToSequence })
          .then(
            // Only once the cursor write landed: a panel refetch before that
            // would read the same count back and look like nothing happened.
            () => onThreadRead?.(),
            () => {
              // Mark-read is best-effort; the badge re-appears on next refresh
              // if the cursor write did not land.
              if (marked.get(key) === upToSequence) marked.delete(key);
            },
          );
      }
    },
    [onThreadRead, workspaceId],
  );

  const openThread = useCallback(
    async (channel: ChatChannelRecord, thread: ChannelThreadRecord, focusMessageId?: string) => {
      const listed = listedChannel(channel, latestChannels.current);
      if (listed.kind === "agent") {
        await openChannel(listed, "chat", focusMessageId ?? thread.openingMessage?.id);
        return;
      }
      const token = ++liveToken.current;
      const refreshSeq = ++threadRefreshSeq.current;
      setLastRead(null);
      setGoneIn(null);
      setNav({
        level: "thread",
        channel: listed,
        thread,
        ...(focusMessageId ? { focusMessageId } : {}),
      });
      focusedMessageJump.current = null;
      // The messages it last showed, until they read again. Whether an agent
      // is working is read fresh, so a stale Stop never shows.
      const shown = viewCache?.threads.get(thread.id);
      setMessages(shown?.messages ?? []);
      setDecisions(shown?.decisions ?? []);
      setAttachments(shown?.attachments ?? []);
      setRunRecords(shown?.runRecords ?? {});
      setDispatchState(null);
      setDispatchActionBusy(false);
      setReplyTarget(null);
      setResolveTargetMessageId(null);
      setPollOptionsSelected(new Map());
      setPollOtherDrafts(new Map());
      setFlashMessageId(null);
      messageNodes.current.clear();
      setMessagesLoading(!shown);
      try {
        const snapshot = await loadThreadSnapshot(thread.id);
        if (token !== liveToken.current || refreshSeq !== threadRefreshSeq.current) {
          return;
        }
        applyThreadSnapshot(thread.id, snapshot, !channelIsLocked(listed, "read"));
        readWorked(thread.id);
      } catch (error) {
        if (token !== liveToken.current || refreshSeq !== threadRefreshSeq.current) return;
        readFailed(thread.id, "dohc could not load this chat.", error, token);
      } finally {
        if (token === liveToken.current && refreshSeq === threadRefreshSeq.current) {
          setMessagesLoading(false);
        }
      }
    },
    [
      applyThreadSnapshot,
      channelIsLocked,
      loadThreadSnapshot,
      openChannel,
      readFailed,
      readWorked,
      viewCache,
    ],
  );

  // Keep what an open Group or post shows, including the user's own sends, so
  // its tab can show it again at once.
  useEffect(() => {
    if (!viewCache || nav.level !== "channel" || threadsLoading || channelThreads.length === 0)
      return;
    keepChatView(viewCache.posts, nav.channel.id, { threads: channelThreads, feedPosts });
  }, [channelThreads, feedPosts, nav, threadsLoading, viewCache]);
  useEffect(() => {
    if (!viewCache || nav.level !== "thread" || messagesLoading || messages.length === 0) return;
    keepChatView(viewCache.threads, nav.thread.id, {
      messages,
      decisions,
      attachments,
      runRecords,
    });
  }, [attachments, decisions, messages, messagesLoading, nav, runRecords, viewCache]);

  // Main emits workspaceActivity for CLI writes, follow mutations, runner
  // reports/failures, and run-record completion. Treat it as an invalidation
  // for every mounted Chats surface. Every response carries the follow request
  // sequence, the navigation token, or both the token and a per-surface
  // request sequence, so a slow refresh cannot repaint a newer one.
  const refreshForActivity = useCallback(() => {
    if (nav.level === "channels") {
      // The roll-up unread badge lives on this list, so a write to a chat
      // the user does not have open is only visible here.
      void refreshChannelBadges();
      return;
    }
    if (nav.level === "feed") {
      if (showDirectory) void refreshChannelBadges();
      void refreshPersonalFeed();
      return;
    }
    // An open Group's composer offers files by the rule in the channel list,
    // which a change to the Group's shares moves.
    if (nav.level === "thread" || nav.level === "channel") void refreshChannelBadges();
    if (nav.level === "thread") {
      const threadId = nav.thread.id;
      const token = liveToken.current;
      const refreshSeq = ++threadRefreshSeq.current;
      void loadThreadSnapshot(threadId)
        .then((snapshot) => {
          if (token !== liveToken.current || refreshSeq !== threadRefreshSeq.current) {
            return;
          }
          applyThreadSnapshot(threadId, snapshot, !channelIsLocked(nav.channel, "read"));
          readWorked(threadId);
          setMessagesLoading(false);
        })
        .catch((error: unknown) => {
          if (token === liveToken.current && refreshSeq === threadRefreshSeq.current) {
            setMessagesLoading(false);
            readFailed(threadId, "dohc could not load this chat.", error, token);
          }
        });
      return;
    }
    if (nav.level === "channel") {
      const channelId = nav.channel.id;
      const token = liveToken.current;
      const refreshSeq = ++channelRefreshSeq.current;
      void loadChannelSnapshot(channelId)
        .then((snapshot) => {
          if (token !== liveToken.current || refreshSeq !== channelRefreshSeq.current) {
            return;
          }
          applyChannelSnapshot(snapshot);
          readWorked(channelId);
          setThreadsLoading(false);
        })
        .catch((error: unknown) => {
          if (token === liveToken.current && refreshSeq === channelRefreshSeq.current) {
            setThreadsLoading(false);
            readFailed(channelId, "dohc could not load this Group.", error, token);
          }
        });
    }
  }, [
    applyChannelSnapshot,
    applyThreadSnapshot,
    channelIsLocked,
    loadChannelSnapshot,
    loadThreadSnapshot,
    nav,
    readFailed,
    readWorked,
    refreshChannelBadges,
    refreshPersonalFeed,
    showDirectory,
  ]);
  // The open post keeps the thread it opened with. When its first message is
  // deleted, the engine titles an untitled post "New chat", so the thread is
  // read again for its title.
  const openThreadId = nav.level === "thread" ? nav.thread.id : null;
  const openChannelId = nav.level === "thread" ? nav.channel.id : null;
  const openingNowDeleted =
    nav.level === "thread" &&
    nav.thread.openingMessage?.deletedAtMs === undefined &&
    messages[0]?.threadId === nav.thread.id &&
    messages[0].deletedAtMs !== undefined;
  const openingTitle = useWorkspaceQuery(useWorkspaceSession(), {
    key: `chats-opening-title:${workspaceId}:${openChannelId}:${openThreadId}`,
    manual: true,
    load: async () => {
      if (openChannelId === null) return null;
      const result = await bridge().listChannelThreads({ workspaceId, channelId: openChannelId });
      return result.threads.find((entry) => entry.id === openThreadId) ?? null;
    },
  });
  const readOpeningTitle = openingTitle.retry;
  // Each read of the messages tries again until the title lands, so a failed
  // read recovers at the next activity.
  useEffect(() => {
    if (openingNowDeleted) void readOpeningTitle();
  }, [messages, openingNowDeleted, readOpeningTitle]);
  const freshThread = openingTitle.value;
  useEffect(() => {
    if (!freshThread) return;
    setNav((current) =>
      current.level === "thread" && current.thread.id === freshThread.id
        ? {
            ...current,
            thread: {
              ...current.thread,
              title: freshThread.title,
              openingMessage: freshThread.openingMessage,
            },
          }
        : current,
    );
  }, [freshThread]);
  const askingPosts = channelThreads.flatMap((thread) => {
    const opening = thread.openingMessage;
    return opening && opening.deletedAtMs === undefined && thread.openDecisionCount
      ? [{ threadId: thread.id, messageId: opening.id, open: thread.openDecisionCount }]
      : [];
  });
  const postPolls = useWorkspaceQuery(useWorkspaceSession(), {
    key: `chats-post-polls:${workspaceId}:${askingPosts
      .map((post) => `${post.threadId}/${post.messageId}/${post.open}`)
      .join(",")}`,
    manual: askingPosts.length === 0,
    load: async () =>
      Object.fromEntries(
        await Promise.all(
          askingPosts.map(async (post) => {
            const listed = await bridge().listChatThreadDecisions({
              workspaceId,
              threadId: post.threadId,
            });
            const poll = listed.decisions.find(
              (decision) =>
                decision.messageId === post.messageId &&
                decision.state === "open" &&
                (decision.options?.length ?? 0) > 0,
            );
            return [post.threadId, poll] as const;
          }),
        ),
      ),
  });
  const postPollsError = postPolls.error;
  const retryPostPolls = postPolls.retry;
  useEffect(() => {
    if (!postPollsError) return;
    reportError.current(
      ipcErrorMessage(postPollsError, "dohc could not load this Group's polls."),
      postPollsError,
      () => void retryPostPolls(),
    );
  }, [postPollsError, retryPostPolls]);
  const latestRefresh = useRef(refreshForActivity);
  latestRefresh.current = refreshForActivity;
  const homeRefresh = useRef<(() => Promise<void>) | null>(null);
  homeRefresh.current = nav.level === "feed" ? refreshPersonalFeed : null;
  // False once this view unmounts, so its notices' Try again reloads nothing.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // A message that saved while a later step failed. What the window shows
  // reloads to list it, and the notice's Try again reloads it again while the
  // window still shows the conversation it saved in, in this workspace.
  const reportUnshown = useCallback(
    (words: string, failure: string, context: string) => {
      const reload = () => {
        if (mounted.current && activeSendContext.current === context) latestRefresh.current();
      };
      reload();
      props.onError(words, failure, reload);
    },
    [props.onError],
  );
  // A question marked answered. Its Group lists one fewer open question when
  // this thread showed it open.
  const showResolved = useCallback((threadId: string, resolved: ChatDecisionRecord) => {
    const wasOpen = reconcileResolvedChatDecision(latestDecisions.current, resolved).wasOpen;
    setDecisions((current) => reconcileResolvedChatDecision(current, resolved).decisions);
    if (!wasOpen) return;
    setChannelThreads((current) =>
      current.map((thread) =>
        thread.id === threadId
          ? { ...thread, openDecisionCount: Math.max(0, (thread.openDecisionCount ?? 0) - 1) }
          : thread,
      ),
    );
  }, []);
  // An answer whose reply saved while its question stayed open. Try again
  // marks the question answered with that reply while the window still shows
  // that conversation, in this workspace, and never posts the reply again.
  // A failed try offers Try again again.
  const reportStillOpen = useCallback(
    (
      words: string,
      failure: unknown,
      context: string,
      answer: {
        threadId: string;
        messageId: string;
        resolvedByMessageId: string;
        chosenOption?: string;
      },
    ) => {
      const shown = () => mounted.current && activeSendContext.current === context;
      const report = (cause: unknown) =>
        props.onError(words, cause, () => {
          if (!shown()) return;
          void bridge()
            .resolveChatDecision({ workspaceId, ...answer })
            .then(
              ({ resolved }) => {
                if (!shown()) return;
                showResolved(answer.threadId, resolved);
                latestRefresh.current();
              },
              (error: unknown) => {
                if (shown()) report(error);
              },
            );
        });
      report(failure);
    },
    [props.onError, showResolved, workspaceId],
  );
  // Resuming after a suspension owes one catch-up pass: the activity events
  // that fired meanwhile reached only the page instance, and waiting for the
  // next event would leave this surface stale for as long as the workspace
  // stays quiet. The mount value is deliberately not a resumption.
  const pollingWasSuspended = useRef(props.suspendPolling === true);
  useEffect(() => {
    if (props.suspendPolling) {
      pollingWasSuspended.current = true;
      // The open page reloads only its own conversation, so the Group list
      // stays this navigator's to keep: an agent can add a Group while Ice
      // reads a DM. It is one coalesced listing; DM syncs and thread reads
      // stay with the page. While an agent's chat is missing, the effect
      // that waits for it already reloads the list.
      if (awaitingAgentChannel) return;
      return bridge().onWorkspaceActivity((event) => {
        if (event.workspaceId === workspaceId) void refreshChannelBadges();
      });
    }
    const unsubscribe = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId === undefined || event.workspaceId === workspaceId)
        refreshForActivity();
    });
    if (pollingWasSuspended.current) {
      pollingWasSuspended.current = false;
      refreshForActivity();
    }
    return unsubscribe;
  }, [
    awaitingAgentChannel,
    props.suspendPolling,
    refreshChannelBadges,
    refreshForActivity,
    workspaceId,
  ]);
  // A resume puts requests back to waiting on a busy agent, and no activity
  // says so, so the open thread reads its dispatch again.
  const dispatchWasPaused = useRef(computerDispatchPaused);
  useEffect(() => {
    const resumed = dispatchWasPaused.current && !computerDispatchPaused;
    dispatchWasPaused.current = computerDispatchPaused;
    if (resumed && nav.level === "thread") refreshForActivity();
  }, [computerDispatchPaused, nav.level, refreshForActivity]);

  // The anti-forum move: typing in the channel composer starts the chat.
  // One Enter = thread + first message; no title prompt exists on this path.
  const pending = usePendingSends();
  const startThread = useCallback(() => {
    if (nav.level !== "channel") return;
    const body = newThreadDraft.get().trim();
    if (body.length === 0) return;
    const asked = openPollChoices(newThreadPoll);
    const options = asked ? pollChoicesToSend(asked) : null;
    if (asked && !options) return;
    const references = extractChatFileReferences(body);
    pending.send({
      conversation: `posts:${nav.channel.id}`,
      start: { channelId: nav.channel.id, lane: "posts" },
      body,
      ...(options ? { options } : {}),
      ...(references.length > 0 ? { fileReferences: references } : {}),
      target: { to: "chat-channel", channel: nav.channel.id },
    });
    setNewThreadBody("");
    setNewThreadPoll(null);
  }, [nav, newThreadDraft, newThreadPoll, pending]);
  usePendingSaved((saved) => {
    const thread = nav.level === "thread" ? nav.thread.id : null;
    if (saved.conversation === `thread:${thread}`) {
      const sent = saved.message;
      if (!sent) return refreshForActivity();
      setMessages((current) =>
        current.some((message) => message.id === sent.id) ? current : [...current, sent],
      );
      const asked = saved.decision;
      if (asked)
        setDecisions((current) =>
          current.some((decision) => decision.messageId === asked.messageId)
            ? current
            : [...current, asked],
        );
      return;
    }
    if (!saved.conversation.startsWith("posts:")) return;
    props.onThreadStarted?.();
    const started = saved.thread;
    const message = saved.message;
    if (
      !started ||
      !message ||
      nav.level !== "channel" ||
      shownLane !== null ||
      `posts:${nav.channel.id}` !== saved.conversation ||
      newThreadDraft.get().trim().length > 0 ||
      newThreadPoll !== null ||
      pending
        .rows()
        .some((row) => row.conversation === saved.conversation && row.state !== "failed")
    )
      return refreshForActivity();
    const channel = nav.channel;
    if (saved.viewerAuthorId)
      reactions.ingest([
        {
          threadId: started.id,
          messageIds: [message.id],
          reactions: [],
          viewerAuthorId: saved.viewerAuthorId,
          ticket: reactions.ticket(),
        },
      ]);
    props.onNavCommand?.({ level: "thread", channel, thread: started });
    setNav({ level: "thread", channel, thread: started });
    setMessages([message]);
    setDecisions(saved.decision ? [saved.decision] : []);
    setAttachments(message.attachments ?? []);
    setRunRecords({});
    setDispatchState(NEW_CONVERSATION);
    setDispatchActionBusy(false);
    setReplyTarget(null);
    setResolveTargetMessageId(null);
    setPollOptionsSelected(new Map());
    setPollOtherDrafts(new Map());
    messageNodes.current.clear();
    setChannelThreads((current) => [started, ...current]);
  });

  const sendMessage = useCallback(async () => {
    if (nav.level !== "thread") return;
    const composer = composerDraft.get();
    const trimmedBody = composer.trim();
    const resolvingMessageId = resolveTargetMessageId;
    // An answer with no words of its own records the fact.
    const body =
      trimmedBody.length > 0 ? trimmedBody : resolvingMessageId !== null ? "Resolved ✓" : "";
    if (
      body.length === 0 ||
      sending ||
      sendingRef.current ||
      inFlightSendByContext.current.has(sendContextKey)
    ) {
      return;
    }
    // A poll's question is the message's own words, never a fallback.
    const asked = openPollChoices(poll);
    const options = asked ? pollChoicesToSend(asked) : null;
    if (asked && (!options || trimmedBody.length === 0)) return;
    const parentMessageId = replyTarget?.messageId;
    if (resolvingMessageId === null) {
      const thread = nav.thread.id;
      const references = extractChatFileReferences(body);
      pending.send({
        conversation: `thread:${thread}`,
        threadId: thread,
        ...(parentMessageId ? { parentMessageId } : {}),
        body,
        ...(options ? { options } : {}),
        ...(references.length > 0 ? { fileReferences: references } : {}),
        target: { to: "chat", thread, channel: nav.channel.id },
      });
      setComposer("");
      setPoll(null);
      setReplyTarget(null);
      threadEndRef.current?.scrollIntoView({ block: "end" });
      return;
    }
    const request = ++sendRequestGeneration.current;
    inFlightSendByContext.current.set(sendContextKey, request);
    const requestOwnsActiveContext = () =>
      inFlightSendByContext.current.get(sendContextKey) === request &&
      activeSendContext.current === sendContextKey;
    const clearMatchingComposer = () => {
      const latest = latestComposerState.current;
      const next = { ...latest };
      if (composerDraft.get() === composer) setComposer("");
      if (latest.poll === poll) {
        next.poll = null;
        setPoll(null);
      }
      if (latest.replyMessageId === replyTarget?.messageId) {
        next.replyMessageId = undefined;
        setReplyTarget(null);
      }
      if (latest.resolveTargetMessageId === resolvingMessageId) {
        next.resolveTargetMessageId = null;
        setResolveTargetMessageId(null);
      }
      latestComposerState.current = next;
    };
    // The message's poll lands with it, so it shows wherever the message does.
    const showSent = (sent: Exclude<SendChatMessageResult, { failure: string }>) => {
      setMessages((current) =>
        current.some((message) => message.id === sent.message.id)
          ? current
          : [...current, sent.message],
      );
      const asked = sent.decision;
      if (asked) {
        setDecisions((current) =>
          current.some((decision) => decision.messageId === asked.messageId)
            ? current
            : [...current, asked],
        );
      }
    };
    sendingRef.current = true;
    setSending(true);
    try {
      const result = await bridge().sendChatMessage({
        workspaceId,
        threadId: nav.thread.id,
        ...(parentMessageId ? { parentMessageId } : {}),
        body,
        ...(options ? { needsDecision: true, options } : {}),
        ...(resolvingMessageId ? { resolves: [{ messageId: resolvingMessageId }] } : {}),
        ...(extractChatFileReferences(body).length > 0
          ? { fileReferences: extractChatFileReferences(body) }
          : {}),
      });
      // A navigation token mismatch normally fences the response. The one safe
      // exception is returning to the exact workspace conversation while this
      // request still owns its send slot.
      if (!requestOwnsActiveContext()) return;
      // A message that saved without showing reloads below.
      if (!("failure" in result)) {
        if (result.waitsForTrust) props.onAgentWaitsForTrust?.(workspaceId);
        showSent(result);
        for (const resolved of result.resolved ?? []) showResolved(nav.thread.id, resolved);
      }
      // A message that saved leaves the composer, and a reply whose answer
      // failed leaves the mode, so retrying cannot silently post either twice.
      clearMatchingComposer();
      threadEndRef.current?.scrollIntoView({ block: "end" });
      const resolveFailure = result.resolveFailures?.[0];
      if (resolvingMessageId !== null && resolveFailure) {
        if ("failure" in result) refreshForActivity();
        reportStillOpen(
          "Sent your reply. dohc could not mark the question answered.",
          resolveFailure.failure,
          sendContextKey,
          {
            threadId: nav.thread.id,
            messageId: resolvingMessageId,
            resolvedByMessageId: result.message.id,
          },
        );
      } else if ("failure" in result) {
        reportUnshown(
          "Sent your message. dohc could not show it yet.",
          result.failure,
          sendContextKey,
        );
      }
    } catch (error) {
      if (!requestOwnsActiveContext()) return;
      props.onError(ipcErrorMessage(error, "dohc could not send that message."), error);
    } finally {
      const ownsContext = inFlightSendByContext.current.get(sendContextKey) === request;
      if (ownsContext) {
        inFlightSendByContext.current.delete(sendContextKey);
      }
      if (ownsContext && activeSendContext.current === sendContextKey) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  }, [
    composerDraft,
    nav,
    poll,
    props.onAgentWaitsForTrust,
    props.onError,
    refreshForActivity,
    reportStillOpen,
    reportUnshown,
    replyTarget,
    resolveTargetMessageId,
    sendContextKey,
    sending,
    showResolved,
    workspaceId,
  ]);

  const answerThreadPoll = useCallback(
    async (
      target: ChatMessageRecord,
      input: { body: string; chosenOption?: string; scanFiles?: boolean; label: string },
    ): Promise<boolean> => {
      if (nav.level !== "thread") return false;
      if (sending || sendingRef.current || inFlightSendByContext.current.has(sendContextKey)) {
        return false;
      }
      const threadId = nav.thread.id;
      const request = ++sendRequestGeneration.current;
      inFlightSendByContext.current.set(sendContextKey, request);
      const requestOwnsActiveContext = () =>
        inFlightSendByContext.current.get(sendContextKey) === request &&
        activeSendContext.current === sendContextKey;
      sendingRef.current = true;
      setSending(true);
      try {
        const references = input.scanFiles ? extractChatFileReferences(input.body) : [];
        const result = await bridge().sendChatMessage({
          workspaceId,
          threadId,
          parentMessageId: target.id,
          body: input.body,
          resolves: [
            {
              messageId: target.id,
              ...(input.chosenOption !== undefined ? { chosenOption: input.chosenOption } : {}),
            },
          ],
          ...(references.length > 0 ? { fileReferences: references } : {}),
        });
        if (!requestOwnsActiveContext()) return true;
        if (!("failure" in result)) {
          if (result.waitsForTrust) props.onAgentWaitsForTrust?.(workspaceId);
          setMessages((current) =>
            current.some((message) => message.id === result.message.id)
              ? current
              : [...current, result.message],
          );
          for (const resolved of result.resolved ?? []) showResolved(threadId, resolved);
        }
        threadEndRef.current?.scrollIntoView({ block: "end" });
        const resolveFailure = result.resolveFailures?.[0];
        if (resolveFailure) {
          if ("failure" in result) refreshForActivity();
          reportStillOpen(
            `Sent your ${input.label}. dohc could not mark the question answered.`,
            resolveFailure.failure,
            sendContextKey,
            {
              threadId,
              messageId: target.id,
              resolvedByMessageId: result.message.id,
              ...(input.chosenOption !== undefined ? { chosenOption: input.chosenOption } : {}),
            },
          );
        } else if ("failure" in result) {
          reportUnshown(
            `Sent your ${input.label}. dohc could not show it yet.`,
            result.failure,
            sendContextKey,
          );
        }
        return true;
      } catch (error) {
        if (requestOwnsActiveContext()) {
          props.onError(ipcErrorMessage(error, `dohc could not send that ${input.label}.`), error);
        }
        return false;
      } finally {
        const ownsContext = inFlightSendByContext.current.get(sendContextKey) === request;
        if (ownsContext) inFlightSendByContext.current.delete(sendContextKey);
        if (ownsContext && activeSendContext.current === sendContextKey) {
          sendingRef.current = false;
          setSending(false);
        }
      }
    },
    [
      nav,
      props.onAgentWaitsForTrust,
      props.onError,
      refreshForActivity,
      reportStillOpen,
      reportUnshown,
      sendContextKey,
      sending,
      showResolved,
      workspaceId,
    ],
  );

  // Reactions write and paint through the workspace's reaction
  // store. Errors reach the user even after they left the chat.
  const reactionThreadId = nav.level === "thread" ? nav.thread.id : null;
  const threadReactions = reactionThreadId ? reactions.view(reactionThreadId) : NO_REACTIONS;
  const toggleInView = useCallback(
    (input: {
      threadId: string;
      messageId: string;
      emoji: string;
      nextState: "added" | "removed";
      viewerAuthorId: string;
      viewerLabel?: string;
    }) => reactions.toggle({ ...input, onError: props.onError }),
    [props.onError, reactions],
  );
  const toggleReaction = useCallback(
    (input: { messageId: string; emoji: string; nextState: "added" | "removed" }) => {
      const threadId = reactionThreadId;
      if (!threadId || !threadReactions.viewerAuthorId) return;
      toggleInView({ ...input, threadId, viewerAuthorId: threadReactions.viewerAuthorId });
    },
    [nav, reactionThreadId, threadReactions.viewerAuthorId, toggleInView],
  );

  // Like from Home. The item's own viewer (per thread) paints the change at
  // once, under the name the composer shows for you, never an id. An item
  // that names no viewer still writes, and its listing names them.
  const viewerLabel = collaboration?.displayName || props.agentSetup?.preferredName || "You";
  const homeLanded = useLandedReaction();
  const toggleHomeReaction = useCallback(
    (
      item: ChatFeedItemRecord,
      viewerAuthorId: string,
      emoji: string,
      nextState: "added" | "removed",
    ) => {
      if (nav.level !== "feed") return;
      homeLanded.mark(`${item.message.id}:${emoji}`, nextState);
      toggleInView({
        threadId: item.thread.id,
        messageId: item.message.id,
        emoji,
        nextState,
        viewerAuthorId,
        viewerLabel,
      });
    },
    [homeLanded.mark, nav.level, toggleInView, viewerLabel],
  );

  const toggleFeedReaction = useCallback(
    (
      threadId: string,
      viewerAuthorId: string,
      input: { messageId: string; emoji: string; nextState: "added" | "removed" },
    ) => {
      if (nav.level !== "channel" || !viewerAuthorId) return;
      toggleInView({ ...input, threadId, viewerAuthorId });
    },
    [nav.level, toggleInView],
  );

  // Direct messages live on the account's server, so opening one only
  // navigates: DirectConversationView and NewDirectMessage read what they show.
  const openDirect = useCallback(
    (target: Extract<ChatsNav, { level: "direct" | "direct-new" }>) => {
      liveToken.current += 1;
      focusedMessageJump.current = null;
      setNav(target);
    },
    [],
  );
  // The tab shows the people's names once the conversation list knows them.
  const setDirectTitle = useCallback((title: string) => {
    setNav((current) =>
      current.level === "direct" && current.title !== title ? { ...current, title } : current,
    );
  }, []);

  const openFeed = useCallback(() => {
    const target: ChatsNav = { level: "feed" };
    if (sidebarNavigator && props.onOpenInTab) {
      props.onOpenInTab(target);
      return;
    }
    liveToken.current += 1;
    prepareOpen();
    setNav(target);
    void refreshPersonalFeed();
  }, [prepareOpen, props.onOpenInTab, refreshPersonalFeed, sidebarNavigator]);

  const answerPost = useCallback((thread: ChannelThreadRecord, option: string) => {
    const opening = thread.openingMessage;
    if (!opening) return;
    setPollOptionsSelected(new Map([[opening.id, option]]));
  }, []);

  const openConversation = useCallback(
    (
      next: Extract<ChatsNav, { level: "channel" | "thread" | "direct" | "direct-new" | "feed" }>,
    ) => {
      const target = canonicalChatsNav(
        next.level === "channel" || next.level === "thread"
          ? { ...next, channel: listedChannel(next.channel, latestChannels.current) }
          : next,
      );
      if (
        props.onOpenInTab &&
        (sidebarNavigator ||
          (props.editorTabPath && chatEditorPath(target) !== props.editorTabPath))
      ) {
        props.onOpenInTab(target);
        return;
      }
      // In-place navigation is still a command. Report it as one before the
      // local loaders run: an exact repeat of the current destination changes
      // no nav state, so the passive report alone would cancel nothing.
      props.onNavCommand?.(target);
      if (target.level === "feed") openFeed();
      else if (target.level === "channel")
        void openChannel(target.channel, target.lane, target.focusMessageId, target.focusThreadId);
      else if (target.level === "thread") {
        void openThread(target.channel, target.thread, target.focusMessageId);
        if (target.answer) answerPost(target.thread, target.answer);
      } else if (target.level === "direct" || target.level === "direct-new") openDirect(target);
    },
    [
      answerPost,
      openChannel,
      openDirect,
      openFeed,
      openThread,
      props.onNavCommand,
      props.onOpenInTab,
      props.editorTabPath,
      sidebarNavigator,
    ],
  );

  // Expand-to-tab seam, outbound: report where this view is (and what's
  // typed) so the shell can seed the next mount with this instance's current
  // conversation and unsent drafts. While a seed is still pending the
  // reports are suppressed — nav/drafts start as mount defaults, and
  // reporting those would overwrite the very state the seed is about to
  // restore (closing the tab while the overview is still loading would then
  // hand "channels" and empty drafts back to the panel).
  const handoffReportBlocked = useRef(props.initialNav !== undefined || conversationSurface);
  useEffect(() => {
    if (handoffReportBlocked.current) return;
    onNavChange?.(nav);
  }, [nav, onNavChange]);
  // The composer's text reports as it changes, without a render; the rest
  // reports after the render that changed it.
  const reportDrafts = useRef(() => {});
  reportDrafts.current = () => {
    if (handoffReportBlocked.current) return;
    onDraftsChange?.({
      composer: composerDraft.get(),
      newThreadBody: newThreadDraft.get(),
      replyTarget,
      resolveTargetMessageId,
      poll,
      newThreadPoll,
      ...(groupLaneSlot
        ? {
            groupLane: {
              channelId: groupLaneSlot.channelId,
              composer: groupLaneText(groupLaneSlot.channelId).get(),
              poll: groupLaneSlot.poll,
            },
          }
        : {}),
      ...(pollOptionsSelected.size > 0 ? { pollOptionsSelected: [...pollOptionsSelected] } : {}),
      ...(pollOtherDrafts.size > 0 ? { pollOtherDrafts: [...pollOtherDrafts] } : {}),
    });
  };
  useEffect(() => composerDraft.subscribe(() => reportDrafts.current()), [composerDraft]);
  useEffect(() => newThreadDraft.subscribe(() => reportDrafts.current()), [newThreadDraft]);
  useEffect(() => {
    reportDrafts.current();
  }, [
    groupLaneSlot,
    newThreadPoll,
    onDraftsChange,
    poll,
    pollOptionsSelected,
    pollOtherDrafts,
    replyTarget,
    resolveTargetMessageId,
  ]);

  // Expand-to-tab seam, inbound: once the overview is ready, jump to the
  // seeded conversation exactly the way a click would (same loaders, same
  // token discipline) and restore the unsent drafts. Waiting for "ready"
  // matters — the open* navigations advance the shared liveness token, so
  // seeding earlier would cancel the initial overview load. Applied once per
  // mount (the ref guard): workspace switches and later navigation never
  // re-apply a stale seed.
  useEffect(() => {
    if (seededRef.current || (overview.status !== "ready" && !directPage)) return;
    // A page opened from the cached list, whose own read the workspace reset left to this seed.
    const fromCachedList =
      conversationSurface &&
      !directPage &&
      overview.status === "ready" &&
      overview.channels === cachedChannelsAtMount.current;
    let seed = props.initialNav;
    const tab = parseTab(props.editorTabPath ?? null);
    const target = tab?.kind === "chat" ? tab.target : null;
    const partialSeedChannelId =
      seed?.level === "channel" &&
      seed.channel.kind === "channel" &&
      seed.channel.type === undefined
        ? seed.channel.id
        : null;
    if (
      fromCachedList &&
      partialSeedChannelId !== null &&
      !overview.channels.some((entry) => entry.id === partialSeedChannelId)
    ) {
      // A partial Group stub (missing type/wireId) opened from an unread snapshot
      // hydrates from local SQLite first so slow relay sync never stalls opening it.
      if (!cachedListReread.current) {
        localOnlyHydrated.current = true;
        void refreshOverview({ localOnly: true });
      }
      cachedListReread.current = true;
      return;
    }
    if (!seed && target?.kind === "channel" && overview.status === "ready") {
      const channel = overview.channels.find((entry) => entry.id === target.id);
      // The cached list can be older than the Group, so only a read list closes its tab.
      if (!channel && fromCachedList) {
        if (!cachedListReread.current) void refreshOverview();
        cachedListReread.current = true;
        return;
      }
      // A Group Chats no longer lists takes its tab with it, as a deleted file does.
      if (!channel && props.onCloseTab) {
        seededRef.current = true;
        props.onCloseTab();
        return;
      }
      seed = channel ? { level: "channel", channel } : { level: "channels" };
    } else if (!seed && target?.kind === "dm") {
      seed = { level: "direct", conversationId: target.id };
    } else if (!seed && target?.kind === "new") {
      seed = { level: "direct-new" };
    }
    seed ??= variant === "page" ? { level: "feed" } : undefined;
    if (seed) seed = canonicalChatsNav(seed);
    seededRef.current = true;
    handoffReportBlocked.current = false;
    if (seed) {
      if (seed.level === "feed") openFeed();
      else if (seed.level === "channel")
        void openChannel(seed.channel, seed.lane, seed.focusMessageId, seed.focusThreadId);
      else if (seed.level === "thread") {
        void openThread(seed.channel, seed.thread, seed.focusMessageId);
      } else if (seed.level === "direct" || seed.level === "direct-new") openDirect(seed);
    }
    const drafts = props.initialDrafts;
    if (drafts) {
      setComposer(drafts.composer);
      setNewThreadBody(drafts.newThreadBody);
      const lane = drafts.groupLane;
      groupLaneSlotRef.current = lane && { channelId: lane.channelId, poll: lane.poll };
      setGroupLaneSlot(groupLaneSlotRef.current);
      if (lane) groupLaneText(lane.channelId).set(lane.composer);
      // After the open* call above: navigation resets these, and restoring
      // the composer text without its mode would post a drafted reply (or
      // decision resolution) as a plain top-level comment.
      setReplyTarget(drafts.replyTarget);
      setResolveTargetMessageId(drafts.resolveTargetMessageId);
      setPoll(drafts.poll);
      setNewThreadPoll(drafts.newThreadPoll);
      setPollOptionsSelected(new Map(drafts.pollOptionsSelected ?? []));
      setPollOtherDrafts(new Map(drafts.pollOtherDrafts ?? []));
    }
    if (seed?.level === "thread" && seed.answer) answerPost(seed.thread, seed.answer);
    // After the open has taken the live token, so the open does not drop this read.
    if (fromCachedList || localOnlyHydrated.current) void refreshOverview({ background: true });
  }, [
    answerPost,
    conversationSurface,
    openChannel,
    directPage,
    openDirect,
    openFeed,
    openThread,
    overview.status,
    props.initialDrafts,
    props.initialNav,
    props.editorTabPath,
    props.onCloseTab,
    overview,
    refreshOverview,
    variant,
  ]);
  // Hydrate an open channel/thread when a fresh overview brings updated channel metadata
  // (e.g. type, wireId, folderPath, purpose) without churning nav on unchanged refreshes.
  useEffect(() => {
    if (overview.status !== "ready") return;
    setNav((current) => {
      if (current.level !== "channel" && current.level !== "thread") return current;
      const listed = overview.channels.find((entry) => entry.id === current.channel.id);
      if (!listed || listed === current.channel) return current;
      const cur = current.channel;
      if (
        listed.name === cur.name &&
        listed.slug === cur.slug &&
        listed.type === cur.type &&
        listed.purpose === cur.purpose &&
        listed.folderPath === cur.folderPath &&
        listed.wireId === cur.wireId &&
        listed.agentId === cur.agentId &&
        listed.unreadCount === cur.unreadCount &&
        listed.threadCount === cur.threadCount &&
        listed.updatedAtMs === cur.updatedAtMs
      ) {
        return current;
      }
      return { ...current, channel: listed };
    });
  }, [overview]);

  const grantedByWire = useMemo(() => {
    const map = new Map<string, ChatChannelShareGrantRow[]>();
    for (const row of channelShares?.granted ?? []) {
      if (row.revokedAtMs !== null) continue;
      map.set(row.channelWireId, [...(map.get(row.channelWireId) ?? []), row]);
    }
    return map;
  }, [channelShares]);
  // The people Add people suggests: everyone this account shares a group
  // with or was invited by.
  const knownPeople = useMemo(() => {
    const people = new Map<string, string>();
    const note = (email: string | null | undefined) => {
      const address = email?.trim();
      if (address && isEmail(address) && !people.has(emailKey(address)))
        people.set(emailKey(address), address);
    };
    for (const row of channelShares?.granted ?? []) note(row.recipientEmail);
    for (const row of channelShares?.received ?? []) note(row.granterEmail);
    return [...people.values()];
  }, [channelShares]);
  const viewRef = useRef<HTMLDivElement | null>(null);
  const { revealInvitation, onInvitationRevealed } = props;
  const receivedNotJoined = useMemo(() => {
    if (!channelShares) return [];
    // An ended row is a durable leave tombstone, not an active join. Keep its
    // invitation visible so Leave has an explicit reverse path; a successful
    // rejoin replaces the tombstone through mergeJoinedChannel.
    //
    // An invitation the joined lane did not answer for stays listed. Join is
    // a user-initiated action that main gates in full, so offering it once too
    // often costs a redundant click; hiding it would take away the only route
    // back into a channel this workspace left.
    const joinedIds = new Set<string>();
    for (const answer of channelShares.joined) {
      if (answer.joined && answer.joined.ended !== true) {
        joinedIds.add(answer.joined.shareId);
      }
    }
    return channelShares.received.filter((row) => !joinedIds.has(row.shareId));
  }, [channelShares]);
  const [markedInvitation, setMarkedInvitation] = useState<ChatsInvitation | null>(null);
  useEffect(() => {
    if (revealInvitation === undefined) return;
    // A person who clicked, typed or left the window after pressing Open has
    // moved on, so focus stays where they put it.
    if (inputCount() !== revealInvitation.inputs) {
      onInvitationRevealed?.();
      return;
    }
    const action = viewRef.current?.querySelector<HTMLElement>(
      `[data-invitation="${CSS.escape(revealInvitation.shareId)}"]`,
    );
    if (!action) return;
    action.scrollIntoView({ block: "nearest" });
    action.focus();
    // Every Join is disabled while another join is in flight. The reveal
    // waits until its action can take focus.
    if (document.activeElement !== action) return;
    setMarkedInvitation({ shareId: revealInvitation.shareId, inputs: inputCount() });
    onInvitationRevealed?.();
  }, [joiningShareId, onInvitationRevealed, receivedNotJoined, revealInvitation]);
  // The revealed row stays marked until the person's next click or key press,
  // which joins it or acts elsewhere.
  useEffect(() => {
    if (markedInvitation === null) return;
    if (inputCount() !== markedInvitation.inputs) {
      setMarkedInvitation(null);
      return;
    }
    return onNextInput(() => setMarkedInvitation(null));
  }, [markedInvitation]);
  const joinedFor = useCallback(
    (channel: ChatChannelRecord) =>
      channel.wireId ? (joinedByWire.get(channel.wireId) ?? null) : null,
    [joinedByWire],
  );
  const folderIsLocal = (channel: ChatChannelRecord) =>
    inJoinedWorkspace ||
    !channel.wireId ||
    (channelShares !== null && joinedByWire.get(channel.wireId) === null);
  const groupSettingsWireId = (channel: ChatChannelRecord): string | null =>
    channel.kind === "channel" &&
    channel.wireId &&
    channel.wireId !== GENERAL_CHANNEL_WIRE_ID &&
    (inJoinedWorkspace ? createsGroups : channelShares !== null && joinedFor(channel) === null)
      ? channel.wireId
      : null;
  // The share a Group row stands for, while that share lasts.
  const groupShareId = useCallback(
    (channel: ChatChannelRecord) => {
      const joined = joinedFor(channel);
      return joined && joined.ended !== true ? joined.shareId : null;
    },
    [joinedFor],
  );
  const agentChats = useMemo(
    () => (overview.status === "ready" ? orderAgentChats(overview.channels, settingsAgents) : []),
    [overview, settingsAgents],
  );
  // Agents shared by other people that reach this workspace: an agent that posted in
  // a channel shared to the user belongs to whoever shared it. Derived from
  // the Home items already read, so it costs nothing and lists exactly the
  // agents whose work the user has seen arrive. Read-only: nothing here runs
  // or configures them.
  // Agents that speak only in a group's chat lane never enter Home, so the
  // Agents list also reads each joined group's chat lane. One page of the
  // lane per group, on the nav and after activity; a handful of calls.
  const [laneAgents, setLaneAgents] = useState<LaneAgent[]>([]);
  const laneAgentSeq = useRef(0);
  // What a lane said, by group, keyed on the lane's updated time. Message
  // facts only; the channel and the share are attached when the list is
  // assembled, so a renamed group or a re-issued share shows as it is now.
  const laneAgentCache = useRef(
    new Map<
      string,
      { updatedAtMs: number; spoke: Array<{ id: string; label: string; atMs: number }> }
    >(),
  );
  // The joined chat groups, as one string, so the read runs when that set
  // changes and not on every overview or share refresh.
  const joinedChatGroups = useMemo(() => {
    if (overview.status !== "ready") return [];
    return overview.channels.filter(
      (channel) =>
        typeof channel.wireId === "string" &&
        (channel.type === "chat" || channel.type === "both") &&
        joinedByWire.get(channel.wireId),
    );
  }, [joinedByWire, overview]);
  const joinedChatGroupsKey = joinedChatGroups.map((channel) => channel.id).join("\u0000");
  useEffect(() => {
    if (nav.level !== "channels" && !showDirectory) return;
    const token = liveToken.current;
    const seq = ++laneAgentSeq.current;
    const isCurrent = () => token === liveToken.current && seq === laneAgentSeq.current;
    if (joinedChatGroups.length === 0) {
      setLaneAgents([]);
      return;
    }
    void Promise.all(
      joinedChatGroups.map(async (channel): Promise<LaneAgent[]> => {
        const listed = await bridge().listChannelThreads({
          workspaceId,
          channelId: channel.id,
          lane: "chat",
        });
        // The lane the group shows is its oldest chat thread, as ChatLane reads it.
        const lane = [...listed.threads].sort(
          (left, right) =>
            left.createdAtMs - right.createdAtMs ||
            (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
        )[0];
        if (!lane) return [];
        const cached = laneAgentCache.current.get(channel.id);
        let spoke = cached && cached.updatedAtMs === lane.updatedAtMs ? cached.spoke : undefined;
        if (!spoke) {
          const page = await bridge().listChatMessages({ workspaceId, threadId: lane.id });
          spoke = page.messages
            .filter((message) => message.authorKind === "agent")
            .map((message) => ({
              id: message.authorUserId ?? message.authorDisplayName,
              label: chatAuthorLabel(message),
              atMs: message.createdAtMs,
            }));
          // An obsolete read must not seed the cache for a later hit.
          if (isCurrent())
            laneAgentCache.current.set(channel.id, { updatedAtMs: lane.updatedAtMs, spoke });
        }
        const joined = joinedByWire.get(channel.wireId ?? "");
        const owner = joined?.granterEmail ?? "someone else";
        return spoke.map((who) => ({
          key: `${joined?.shareId ?? channel.id}\u0000${who.id}`,
          label: who.label,
          owner,
          channel,
          atMs: who.atMs,
        }));
      }),
    )
      .then((found) => {
        if (!isCurrent()) return;
        setLaneAgents(found.flat());
      })
      .catch(() => {
        // The lane read is a convenience for the list; Home's items still
        // name every agent that posts. A failed read leaves the list as is.
      });
    // The group list itself is read through its key, so a new overview
    // object with the same groups does not start another read.
  }, [
    joinedChatGroupsKey,
    joinedByWire,
    nav.level,
    props.threadRevision,
    showDirectory,
    workspaceId,
  ]);

  const otherAgents = useMemo(() => {
    const seen = new Map<
      string,
      {
        key: string;
        label: string;
        owner: string;
        atMs: number;
        fromFeed: boolean;
        open: () => void;
      }
    >();
    for (const item of personalFeed) {
      if (item.message.authorKind !== "agent" || !item.channel?.wireId) continue;
      const joined = joinedByWire.get(item.channel.wireId);
      if (!joined) continue;
      const owner = joined.granterEmail ?? "someone else";
      const key = `${joined.shareId}\u0000${item.authorFollowTarget?.targetId ?? item.message.authorDisplayName}`;
      const known = seen.get(key);
      if (!known || known.atMs < item.message.createdAtMs) {
        const channel = item.channel;
        seen.set(key, {
          key,
          label: chatAuthorLabel(item.message),
          owner,
          atMs: item.message.createdAtMs,
          fromFeed: true,
          open: () =>
            openConversation({
              level: "thread",
              channel: {
                ...channel,
                wireId: channel.wireId,
                createdAtMs: 0,
                updatedAtMs: 0,
                threadCount: 0,
                unreadCount: 0,
              },
              thread: {
                ...item.thread,
                channelId: channel.id,
                messageCount: 0,
                lastReadSequence: 0,
                unreadCount: 0,
              },
              focusMessageId: item.message.id,
            }),
        });
      }
    }
    for (const agent of laneAgents) {
      const known = seen.get(agent.key);
      if (known && (known.fromFeed || known.atMs >= agent.atMs)) continue;
      seen.set(agent.key, {
        key: agent.key,
        label: agent.label,
        owner: agent.owner,
        atMs: agent.atMs,
        fromFeed: false,
        open: () => openConversation({ level: "channel", channel: agent.channel }),
      });
    }
    return [...seen.values()].sort((left, right) => left.label.localeCompare(right.label));
  }, [joinedByWire, laneAgents, openConversation, personalFeed]);

  // Cross-user co-presence for the open channel/thread turns on two decisions
  // per conversation: the scope it lands in and the topic both sides key on.
  //
  //  • Scope: where the presence lands on the relay. A participant viewing a
  //    channel shared to them must publish into a share scope keyed by their
  //    grant's shareId. The relay maps a {kind:"share"} request to the
  //    granter's workspace, so the owner (workspace scope) and every
  //    participant (share scope) meet in one relay scope and see each other.
  //    An owner of a shared channel, and any plain local channel, uses the
  //    plain workspace scope.
  //
  //  • Topic: the per-conversation key both sides must agree on. A channel's
  //    local id differs across machines, so channel presence keys on the
  //    cross-machine wireId. The relay's share gate admits exactly the bare
  //    channel wireId as a chat-share presence topic
  //    (presenceTopicAllowedForShare), so the channel topic is the wireId. For
  //    a plain local channel wireId === channel.id. A thread keys on its own
  //    id, which is already cross-machine, so typing in one thread never
  //    shows in a sibling thread.
  //
  // A direct conversation lives on the account's server, not in a workspace,
  // so it has no workspace presence.
  const activeChannel = nav.level === "channel" || nav.level === "thread" ? nav.channel : null;
  const activeJoined = activeChannel ? joinedFor(activeChannel) : null;
  const activeWireId = activeChannel ? (activeChannel.wireId ?? activeChannel.id) : null;
  const presenceTopic =
    nav.level === "channel"
      ? (activeWireId ?? "")
      : nav.level === "thread"
        ? `chat:thread:${nav.thread.id}`
        : "";
  // The scope's stable identity for memoization: a joined channel pins to its
  // grant's shareId (which fans into the granter's workspace scope so both
  // sides meet), and every channel the viewer owns pins to the workspace. The transport is rebuilt only when this changes, so usePresence
  // re-creates its channel on a real scope switch (aborting the old poll — the
  // no-repaint invariant) and never churns on an unrelated re-render.
  const scopeShareId = activeJoined?.shareId ?? null;
  const workspacePresenceTransport = useMemo(() => {
    if (!collaboration) return null;
    return collaboration.transportForScope({ kind: "workspace", workspaceId });
  }, [collaboration, workspaceId]);
  const presenceTransport = useMemo(() => {
    if (!collaboration) return null;
    if (!scopeShareId) return workspacePresenceTransport;
    const scope: PresenceScopeInput = {
      kind: "share",
      workspaceId,
      shareId: scopeShareId,
    };
    return collaboration.transportForScope(scope);
  }, [collaboration, scopeShareId, workspacePresenceTransport]);
  // Presence stays dormant until the scope is DEFINITIVELY resolved for the
  // active conversation in the current workspace: a joined channel's scope is
  // derived from channelShares, so publishing before that share state loads
  // would land a participant in their own workspace scope (convergence lost)
  // and a workspace switch could briefly publish under the previous workspace's
  // scope. Gating on (channelShares loaded for this workspaceId) closes both.
  const scopeResolved = sharesWorkspaceId === workspaceId;
  // The files the open Group's composers offer, by the rule in the latest
  // channel list, since the open Group's own record is the one it was opened
  // with. Until this workspace's share listing answers, whether the Group is
  // joined is unknown, so it offers every file.
  const shareMounts = props.shareMounts ?? EMPTY_SHARE_MOUNTS;
  const listedChannels = overview.status === "ready" ? overview.channels : null;
  const tabReference = props.sidePane ? (props.currentTabReference ?? null) : null;
  const { channelFiles, channelFolder, currentTabReference } = useMemo(() => {
    if (!scopeResolved) {
      return {
        channelFiles: fileMentionCandidates,
        channelFolder: null,
        currentTabReference: null,
      };
    }
    const listed = activeChannel
      ? (listedChannels?.find((entry) => entry.id === activeChannel.id) ?? activeChannel)
      : null;
    const wireId = listed?.wireId ?? null;
    const share = wireId === null ? null : (joinedByWire.get(wireId) ?? null);
    const mounts = share ? shareMounts.filter((mount) => mount.shareId === share.shareId) : [];
    const joined = share ? { mountLabel: mounts.length === 1 ? mounts[0]!.label : null } : null;
    return {
      channelFiles: channelFileCandidates(fileMentionCandidates, listed, joined),
      channelFolder: channelFileFolder(listed, joined !== null),
      currentTabReference:
        tabReference && /\.md$/i.test(tabReference.path)
          ? (channelFileCandidates([tabReference], listed, joined)[0] ?? null)
          : null,
    };
  }, [
    activeChannel,
    fileMentionCandidates,
    joinedByWire,
    listedChannels,
    scopeResolved,
    shareMounts,
    tabReference,
  ]);
  const withCurrentTabReference = (content: ReactNode) => (
    <CurrentTabReferenceContext value={currentTabReference}>{content}</CurrentTabReferenceContext>
  );
  const reportError = useRef(props.onError);
  reportError.current = props.onError;
  const addMessageFiles = useMemo<AddMessageFiles | undefined>(() => {
    if (channelFolder === null) return undefined;
    const add: AddMessageFiles = async (link, files) => {
      try {
        const added = await addChatFiles(bridge(), workspaceId, channelFolder, files);
        const unlinked = link(added.paths);
        if (unlinked > 0)
          reportError.current(
            `A message links at most ${CHAT_FILE_REFERENCES_MAX} files. dohc saved ${unlinked} more in ${channelFolder === "" ? "the workspace folder" : channelFolder} without linking them.`,
          );
        if (added.stoppedAt) reportError.current(`dohc could not add ${added.stoppedAt}.`);
        else if (added.left > 0)
          reportError.current(
            `dohc could not add ${added.left} ${added.left === 1 ? "file" : "files"}.`,
          );
      } catch (error) {
        reportError.current(ipcErrorMessage(error, "dohc could not add the files."), error, () => {
          void add(link, files);
        });
      }
    };
    return add;
  }, [channelFolder, workspaceId]);
  const presence = usePresence({
    enabled: collaboration !== null && presenceTopic !== "" && scopeResolved,
    transport: presenceTransport,
    topic: presenceTopic,
    clientId: collaboration?.clientId ?? "",
    displayName: collaboration?.displayName ?? "",
  });
  // Agent summary presence is workspace-private and deliberately independent
  // from the open conversation. It lets the overview row report the one
  // workspace runner while a task-specific thread keeps its own presence
  // scope. With no agent channel/collaboration this channel is never built.
  const agentSummaryPresence = usePresence({
    enabled: collaboration !== null && agentChats.length > 0 && scopeResolved,
    transport: workspacePresenceTransport,
    topic: CHAT_AGENT_PRESENCE_TOPIC,
    clientId: collaboration?.clientId ?? "",
    displayName: collaboration?.displayName ?? "",
  });
  const conversationAgentActivity = resolveAgentPresenceActivity(presence.others);
  // The workspace runs one agent at a time, and its presence carries that
  // agent's Settings name, so each agent's chat shows only its own activity.
  const agentSummaryOthers = agentSummaryPresence.others;
  const agentActivity = useCallback(
    (name: string) =>
      resolveAgentPresenceActivity(
        agentSummaryOthers.filter(
          (peer) => (peer.state as { displayName?: unknown } | null)?.displayName === name,
        ),
      ),
    [agentSummaryOthers],
  );
  const peoplePresence = useMemo(
    () =>
      presence.others.filter((peer) => (peer.state as { agent?: unknown } | null)?.agent !== true),
    [presence.others],
  );

  // About for this tab: the conversation it shows, who is here, and whether
  // it came through someone else's share. Only a tab's own page publishes.
  const aboutConversation = useMemo<AboutConversationEntry | null>(() => {
    if (props.sidePane || !props.editorTabPath) return null;
    // A direct conversation has no workspace history or presence to show.
    if (nav.level === "direct" || nav.level === "direct-new") return "none";
    // A channel always has a wire id here, the same one presence keys on.
    if (!activeChannel || activeWireId === null) {
      // The tab's conversation is gone, or Chats could not list it: About
      // has nothing to show. Until then it is still loading.
      const tab = parseTab(props.editorTabPath);
      const target = tab.kind === "chat" ? tab.target : null;
      if (overview.status === "unavailable") return "none";
      if (overview.status !== "ready") return null;
      if (target?.kind === "channel") {
        return overview.channels.some((channel) => channel.id === target.id) ? null : "none";
      }
      return "none";
    }
    if (activeChannel.kind === "agent") {
      return {
        kind: "agent",
        name: chatEditorTitle(nav, settingsAgents),
        channelWireId: activeWireId,
        received: false,
        // The agent is the conversation, so its own presence is not a face,
        // the same as the page's header.
        present: peoplePresence,
      };
    }
    const joined = activeChannel.wireId ? joinedByWire.get(activeChannel.wireId) : null;
    return {
      kind: "group",
      name: activeChannel.name,
      channelWireId: activeWireId,
      received: joined === undefined ? null : joined !== null,
      present: presence.others,
    };
  }, [
    activeChannel,
    activeWireId,
    settingsAgents,
    joinedByWire,
    nav,
    overview,
    peoplePresence,
    presence.others,
    props.editorTabPath,
    props.sidePane,
  ]);
  useEffect(() => {
    if (!props.editorTabPath || aboutConversation === null) return;
    return publishAboutConversation(workspaceId, props.editorTabPath, aboutConversation);
  }, [aboutConversation, props.editorTabPath, workspaceId]);

  const refreshShares = useCallback(async (): Promise<void> => {
    // This reader has no channel list of its own, and the joined lane answers
    // what a caller NAMES. While the overview is unresolved there is nothing
    // to name, and asking anyway would claim the lane with an answer covering
    // no channel — every channel then reads unanswered, which locks it, and
    // the overview's own fully-scoped answer is refused for being older.
    //
    // refreshOverview is the reader that knows: it reads the channel list
    // first and then asks about exactly those channels. Background, because
    // nobody asked for this refresh and it must not bump liveToken under an
    // in-flight navigation.
    const shown = latestShownWireIds.current;
    if (shown === null) return refreshOverview({ background: true });
    const ticket = takeCommitTicket();
    const session = sessionGeneration.current;
    const shares = await bridge()
      .listChatChannelShares({ workspaceId, channelWireIds: shown })
      .catch(() => null);
    // Deliberately not liveToken-guarded: the share listing is
    // workspace-scoped, not conversation-scoped, so navigating into a
    // channel must not discard a session refresh's answer. A workspace
    // switch bumps sessionGeneration, and the commit point refuses the
    // stale response there.
    commitShareListing(ticket, session, shares);
  }, [commitShareListing, refreshOverview, takeCommitTicket, workspaceId]);
  // A cloud session transition re-scopes the relay-backed share rows: the
  // granted/received lanes belong to the signed-in account. The generic
  // activity ping only reaches the badge path, which deliberately never asks
  // the relay — so the session signal runs the full listing, whose signed-out
  // answer clears the previous account's rows without any manual refresh.
  useEffect(() => {
    return bridge().onCloudSessionChanged(({ sessionKey, phase }) => {
      // A read marked before this session may not be published yet; let the
      // next refresh send it again.
      markedRead.current.clear();
      // A rotation within the same session — same server, relay, and user;
      // the key deliberately excludes the token — invalidates nothing: the
      // rows stay (an outage during rotation must not hide them), in-flight
      // reads stay valid, and the refresh below simply reloads.
      const current = latestChannelShares.current;
      const changed = current === null || current.sessionKey !== sessionKey;
      if (
        cacheScopeRef.current.accountKey !== undefined &&
        cacheScopeRef.current.accountKey !== sessionKey
      )
        clearWorkspaceChatsCache();
      if (changed) {
        // Everything issued under the previous session is now stale: a read
        // still in flight must not land the old account's rows after the
        // clear below. A failure under the previous account says nothing
        // about this one, so its hold goes too.
        sessionGeneration.current += 1;
        // And the previous session's rows leave the screen now, not when
        // the next listing resolves — a stalled relay would otherwise keep
        // showing another account's invitations and emails indefinitely.
        // The joined rows stay: they are local, and channelIsLocked depends
        // on them.
        setChannelShares((state) =>
          state === null ? state : { ...state, granted: [], received: [], sessionKey },
        );
        // The failure is account-scoped too, and it is a PERSISTENT claim
        // rather than a transient one: an over-limit answer names the previous
        // account's share counts, and leaving it up would show them under the
        // new account for as long as its own listing takes to arrive — or for
        // good, if that listing stalls. It goes with the rows it explains.
        setShareReadFailure(null);
        // What the reveal's lists said was about the previous account.
        setOwed((current) => (current === null ? current : { ...current, shares: "waiting" }));
        // The members dialog holds the previous account's picks and contacts.
        setSharePanelOpen(false);
        setGroupSettingsFor(null);
        setMessages([]);
        setMessagesLoading(false);
        setComposer("");
        setPoll(null);
        resetForWorkspace();
        void refreshShares();
      }
      // Same key, two moments. The changing phase refreshes nothing:
      // mid-transition the credential cache is deliberately empty, and a
      // listing issued now answers an authoritative signed-out that would
      // clear the very rows the same-key rule preserved. The ready phase is
      // adoption end — the one revalidation, now against the settled
      // session, so invitations and revocations from during the reauth
      // land.
      if (!changed && phase === "ready") void refreshShares();
      holdForSession(phase === "changing");
      if (phase === "ready") void homeRefresh.current?.();
    });
  }, [holdForSession, refreshShares, resetForWorkspace]);

  const submitShare = useCallback(
    async (channelId: string, input: { email: string; viewOnly: boolean }): Promise<boolean> => {
      // The disabled control is honesty; this is the gate. A submit that slips
      // past it (a stale enter key, a re-render race) would still grow the lane
      // dohc already cannot list. Only the granted lane, though — an outgoing
      // share never touches the received one.
      if (grantedLaneIsOverLimit(shareReadFailure)) return false;
      const recipientEmail = input.email.trim();
      if (recipientEmail.length === 0) return false;
      const token = liveToken.current;
      try {
        await bridge().shareChatChannel({
          workspaceId,
          channelId,
          recipientEmail,
          ...(input.viewOnly ? { access: "read-only" as const } : {}),
        });
        if (token !== liveToken.current) return false;
        // Not awaited: the dialog clears its field now, so an address typed
        // while the list reloads is kept.
        void refreshShares();
        return true;
      } catch (error) {
        if (token !== liveToken.current) return false;
        props.onError(ipcErrorMessage(error, "dohc could not share that Group."), error);
        return false;
      }
    },
    [props.onError, refreshShares, shareReadFailure, workspaceId],
  );

  const revokeShare = useCallback(
    async (shareId: string, member: string, group: string) => {
      const token = liveToken.current;
      const session = sessionGeneration.current;
      try {
        const result = await bridge().revokeRelayShare({ shareId });
        props.shareRemovals?.removed({
          workspaceId,
          shareId,
          undo: result.undo,
          message: result.undo
            ? `Removed ${member} from ${group}.`
            : `Access to ${group} had already ended for ${member}.`,
          restoredMessage: `Restored ${member} to ${group}.`,
          restored: () => {
            if (token === liveToken.current) void refreshShares();
          },
        });
        if (token !== liveToken.current) return;
        // The revocation landed, so apply it to the cached relay lane before
        // asking the relay to confirm it. The follow-up listing can resolve
        // unreachable, and the keep-cached rule would otherwise keep showing
        // the removed person with a live Remove button. A local action takes
        // its own ticket, so a listing issued before the revoke cannot put
        // the row back; the refresh below is newer still and lands normally.
        //
        // Only under the session it started in: a revoke finishing after a
        // switch would otherwise claim a new ticket in the new session's
        // commit order and reject that session's own in-flight answer.
        if (
          session === sessionGeneration.current &&
          claimLanes(["relayShares"], takeCommitTicket())
        ) {
          const revokedAtMs = Date.now();
          setChannelShares((current) =>
            current === null
              ? current
              : {
                  ...current,
                  granted: current.granted.map((row) =>
                    row.shareId === shareId && row.revokedAtMs === null
                      ? { ...row, revokedAtMs }
                      : row,
                  ),
                },
          );
        }
        await refreshShares();
      } catch (error) {
        if (token !== liveToken.current) return;
        const message = "dohc could not remove that person.";
        if (props.shareRemovals) {
          props.shareRemovals.failed({
            workspaceId,
            message,
            cause: error,
            retry: () => void revokeShare(shareId, member, group),
          });
        } else {
          props.onError(ipcErrorMessage(error, message), error);
        }
      }
    },
    [claimLanes, props.onError, props.shareRemovals, refreshShares, takeCommitTicket, workspaceId],
  );

  // Only the relay's removed lane may say the owner did it. A grant that is
  // still listed as active is one the person left, with Join as the way
  // back. Anything else, including no listing at all, stays neutral.
  const ownerRemoved = useCallback(
    (shareId: string) => channelShares?.removed.includes(shareId) === true,
    [channelShares],
  );
  const endedGroupNotice = useCallback(
    (joined: JoinedSharedChannelRow) =>
      ownerRemoved(joined.shareId)
        ? "The owner removed your access to this Group. You can still read it."
        : channelShares?.received.some((row) => row.shareId === joined.shareId)
          ? "You left this Group. You can still read it."
          : "This Group is no longer shared with you. You can still read it.",
    [channelShares, ownerRemoved],
  );

  const joinShared = useCallback(
    async (shareId: string) => {
      if (joiningShareId !== null) return;
      const token = liveToken.current;
      setJoiningShareId(shareId);
      try {
        await bridge().joinSharedChannel({ workspaceId, shareId });
        if (token !== liveToken.current) return;
        await refreshOverview();
      } catch (error) {
        if (token !== liveToken.current) return;
        props.onError(ipcErrorMessage(error, "dohc could not join that Group."), error);
      } finally {
        // Unconditional reset (the sendingRef/startingThreadRef precedent):
        // refreshOverview bumps liveToken itself, so a token-equality check
        // here can never pass after a successful join and would leave every
        // other Join button dead for the session. A workspace switch already
        // clears joiningShareId in its own effect, so resetting late is
        // harmless there.
        setJoiningShareId(null);
      }
    },
    [joiningShareId, props.onError, refreshOverview, workspaceId],
  );

  const leaveShared = useCallback(
    async (shareId: string) => {
      const token = liveToken.current;
      try {
        await bridge().leaveSharedChannel({ workspaceId, shareId });
        if (token !== liveToken.current) return;
        // Full Chats (tab://chats) stays on its directory + Posts view when
        // leaving a Group from the directory; a standalone conversation tab
        // drops back to the cleared state.
        if (!showDirectory) {
          props.onNavCommand?.({ level: "channels" });
          setNav({ level: "channels" });
        }
        await refreshOverview();
      } catch (error) {
        if (token !== liveToken.current) return;
        props.onError(ipcErrorMessage(error, "dohc could not leave that Group."), error);
      }
    },
    [props.onError, props.onNavCommand, refreshOverview, showDirectory, workspaceId],
  );

  // Chats this person archived here. They leave the sidebar's lists for
  // Archived and stay readable; nobody else's sidebar changes.
  const archivedIds = useMemo(
    () => new Set(archivedChatsFor(props.userSettings, workspaceId)),
    [props.userSettings, workspaceId],
  );
  // Removed agents' chats this person took off Archived. A chat shows again
  // when an agent with its id is added again.
  const hiddenIds = useMemo(
    () => new Set(hiddenChatsFor(props.userSettings, workspaceId)),
    [props.userSettings, workspaceId],
  );
  // An agent chat whose agent left Settings, or a personal agent's chat
  // whose agent left your roster, stays readable in Archived. It returns
  // when an agent with its id is added again.
  const agentRemoved = useCallback(
    (channel: Pick<ChatChannelRecord, "agentId">) =>
      isAgentRemoved(channel, {
        hasSettings: props.userSettings != null,
        settingsAgents,
        personalRosterHolds,
      }),
    // The roster changes outside these values; its version follows it.
    [props.userSettings, settingsAgents, personalNames],
  );
  const [archiveOpen, setArchiveOpen] = useState(false);
  const prevScopeKey = useRef(cacheScopeKey);
  useEffect(() => {
    if (props.workspaces) pruneWorkspaceChatsCache(props.workspaces);
    const prev = prevScopeKey.current;
    prevScopeKey.current = cacheScopeKey;
    if (cacheScopeKey && prev !== cacheScopeKey) void refreshOverview({ background: true });
  }, [cacheScopeKey, props.workspaces, refreshOverview]);
  useEffect(() => {
    if (
      !cacheScopeKey ||
      overview.status !== "ready" ||
      overview.scopeKey !== cacheScopeKey ||
      !activeWorkspace ||
      props.accountKey === undefined
    )
      return;
    recordWorkspaceChats(
      activeWorkspace,
      props.accountKey,
      overview.channels.filter((c) => c.kind === "channel" && !archivedIds.has(c.id)),
      inJoinedWorkspace ? [] : agentChats.filter((c) => !archivedIds.has(c.id) && !agentRemoved(c)),
    );
  }, [
    activeWorkspace,
    agentChats,
    agentRemoved,
    archivedIds,
    cacheScopeKey,
    inJoinedWorkspace,
    overview,
    props.accountKey,
  ]);

  // A notice's Open can name an invitation that arrived after Chats last
  // listed it. Each reveal reads the shares again. That read, and any poll or
  // activity pass after it, records into `owed`.
  useEffect(() => {
    if (revealInvitation === undefined) return;
    owedFrom.current = { shareTicket: commitTicket.current };
    setOwed({ reveal: revealInvitation, shares: "waiting" });
    void refreshShares();
  }, [refreshShares, revealInvitation]);
  const { onInvitationProgress, onShareRowMounted } = props;
  const owedReveal = owed?.reveal ?? null;
  // A row reports itself (ShareRowMark), so a report means the row is in the
  // mounted list. The newest reveal's row is scrolled into view.
  const reportRow = useMemo(() => {
    if (owedReveal === null || onShareRowMounted === undefined) return null;
    let scrolled = false;
    return (shareId: string, row: HTMLElement) => {
      onShareRowMounted(shareId);
      if (shareId !== owedReveal.shareId || scrolled) return;
      scrolled = true;
      row.scrollIntoView({ block: "nearest" });
    };
  }, [owedReveal, onShareRowMounted]);
  useEffect(() => {
    if (owed === null || onInvitationProgress === undefined) return;
    const { shareId } = owed.reveal;
    onInvitationProgress(shareId, { shares: owed.shares });
    return () => onInvitationProgress(shareId, null);
  }, [onInvitationProgress, owed]);
  // An archived Group mounts its row only while Archived is open, so a reveal
  // of one opens Archived, in this render so the row mounts in the same commit.
  const revealArchived = useMemo(() => {
    if (owedReveal === null) return false;
    const { shareId } = owedReveal;
    return (
      overview.status === "ready" &&
      overview.channels.some(
        (channel) => archivedIds.has(channel.id) && groupShareId(channel) === shareId,
      )
    );
  }, [archivedIds, groupShareId, overview, owedReveal]);
  const [archiveOpenedFor, setArchiveOpenedFor] = useState<ChatsInvitation | null>(null);
  if (revealArchived && archiveOpenedFor !== owedReveal) {
    setArchiveOpenedFor(owedReveal);
    setArchiveOpen(true);
  }
  const setChatArchived = useCallback(
    async (channelId: string, label: string, archived: boolean): Promise<void> => {
      try {
        await bridge().setChatArchived({
          workspaceId,
          channelId,
          state: archived ? "archived" : "active",
        });
        if (archived) {
          props.onNotice?.(
            `Archived ${label}`,
            () => void setChatArchived(channelId, label, false),
          );
        }
      } catch (error) {
        props.onError(
          ipcErrorMessage(
            error,
            archived ? `dohc could not archive ${label}.` : `dohc could not unarchive ${label}.`,
          ),
          error,
          () => void setChatArchived(channelId, label, archived),
        );
      }
    },
    [props.onError, props.onNotice, workspaceId],
  );
  // Marks every thread in a chat read, as opening each one would.
  const markChatRead = useCallback(
    async (channelId: string, label: string): Promise<void> => {
      const read = chatReadHolds().hold(workspaceId, channelId);
      try {
        const lanes = await Promise.all(
          (["posts", "chat"] as const).map((lane) =>
            bridge().listChannelThreads({ workspaceId, channelId, lane }),
          ),
        );
        const marks = await Promise.allSettled(
          lanes
            .flatMap(({ threads }) => threads)
            .filter((thread) => thread.unreadCount > 0)
            .map((thread) =>
              bridge().markChatThreadRead({
                workspaceId,
                threadId: thread.id,
                upToSequence: thread.messageCount,
              }),
            ),
        );
        for (const mark of marks) if (mark.status === "rejected") throw mark.reason;
        read.landed();
      } catch (error) {
        read.failed();
        if (workspaceRef.current !== workspaceId) return;
        props.onError(
          ipcErrorMessage(error, `dohc could not mark ${label} as read.`),
          error,
          () => void markChatRead(channelId, label),
        );
      }
    },
    [props.onError, workspaceId],
  );
  const setAgentEnabled = useCallback(
    async (agentId: string, enabled: boolean): Promise<void> => {
      const settings = props.userSettings;
      const name = settings?.agents[agentId]?.name;
      if (!settings || name === undefined || !props.onSaveUserSettings) return;
      try {
        await props.onSaveUserSettings(
          withAgent(settings, agentId, (agent) => ({ ...agent, enabled })),
          settings,
        );
      } catch (error) {
        props.onError(
          ipcErrorMessage(error, `dohc could not turn ${enabled ? "on" : "off"} ${name}.`),
          error,
        );
      }
    },
    [props.onError, props.onSaveUserSettings, props.userSettings],
  );
  // Settings removes an agent the same way, with the same Undo. Its chat
  // stays, in Archived.
  const removeAgent = useCallback(
    async (agentId: string): Promise<void> => {
      const name = props.userSettings?.agents[agentId]?.name ?? agentId;
      // The file, with the entries dohc could not use, so Undo knows where the agent sat.
      let file: DesktopUserSettingsResult;
      try {
        file = await bridge().getUserSettings();
      } catch (error) {
        props.onError(ipcErrorMessage(error, `dohc could not remove ${name}.`), error);
        return;
      }
      const settings = file.settings;
      const entry = settings.agents[agentId];
      if (!entry) return;
      await removeAgentWithUndo({
        workspaceId,
        settings,
        agentProblems: file.agentProblems,
        agent: { id: agentId, name: entry.name },
        chatId: agentChats.find((channel) => channel.agentId === agentId)?.id,
        save: async (next) => {
          try {
            return await bridge().setUserSettings({ settings: next, base: settings });
          } catch (error) {
            props.onError(ipcErrorMessage(error, `dohc could not remove ${entry.name}.`), error);
            return null;
          }
        },
        order: async (order, failure) => {
          try {
            await bridge().orderAgents({ order: [...order] });
            return true;
          } catch (error) {
            props.onError(
              ipcErrorMessage(
                error,
                failure ?? `dohc could not put ${entry.name} back in its place.`,
              ),
              error,
            );
            return false;
          }
        },
        onError: props.onError,
        onClearError: props.onClearError,
        onNotice: props.onNotice,
      });
    },
    [
      agentChats,
      props.onClearError,
      props.onError,
      props.onNotice,
      props.userSettings,
      workspaceId,
    ],
  );
  // The members dialog, opened from a group's menu in the sidebar.
  const [membersFor, setMembersFor] = useState<{
    workspaceId: string;
    channel: ChatChannelRecord;
    session: number;
  } | null>(null);
  type RowMenu = {
    workspaceId: string;
    key: string;
    at: { x: number; y: number };
    fromKeyboard: boolean;
    target: ChatRowMenuTarget;
    label: string;
    channelId: string;
    channel?: ChatChannelRecord;
    shareId?: string;
    agentId?: string;
  };
  const [rowMenu, setRowMenu] = useState<RowMenu | null>(null);
  // Closed while rendering: a menu or dialog opened in one workspace must
  // never draw, or act, in the next.
  if (rowMenu && rowMenu.workspaceId !== workspaceId) setRowMenu(null);
  if (membersFor && membersFor.workspaceId !== workspaceId) setMembersFor(null);
  // Remove agent and Remove from list ask first. A dialog opened in one
  // workspace closes in the next, like the menu.
  const [agentDialog, setAgentDialog] = useState<
    | { workspaceId: string; kind: "remove"; agentId: string; name: string }
    | { workspaceId: string; kind: "hide"; channelId: string; name: string }
    | null
  >(null);
  if (agentDialog && agentDialog.workspaceId !== workspaceId) setAgentDialog(null);
  const rowMenuItems = rowMenu
    ? chatRowMenuItems(rowMenu.target, {
        markRead: () => void markChatRead(rowMenu.channelId, rowMenu.label),
        setArchived: (archived) => void setChatArchived(rowMenu.channelId, rowMenu.label, archived),
        addPeople: () => {
          if (rowMenu.channel)
            setMembersFor({
              workspaceId,
              channel: rowMenu.channel,
              session: sessionGeneration.current,
            });
        },
        leave: () => {
          if (rowMenu.shareId) void leaveShared(rowMenu.shareId);
        },
        openGroupSettings: () => {
          if (rowMenu.channel) setGroupSettingsFor(rowMenu.channel);
        },
        ...(props.onShowFolder
          ? {
              showFolder: () => {
                if (rowMenu.channel?.folderPath) props.onShowFolder?.(rowMenu.channel.folderPath);
              },
            }
          : {}),
        ...(props.onSetupAgent
          ? {
              openAgentSettings: () =>
                props.onSetupAgent?.(
                  rowMenu.target.kind === "agent" && !rowMenu.target.removed
                    ? rowMenu.agentId
                    : undefined,
                ),
            }
          : {}),
        setAgentEnabled: (enabled) => {
          if (rowMenu.agentId) void setAgentEnabled(rowMenu.agentId, enabled);
        },
        removeAgent: () => {
          const agentId = rowMenu.agentId;
          const name = agentId ? props.userSettings?.agents[agentId]?.name : undefined;
          if (agentId && name !== undefined)
            setAgentDialog({ workspaceId, kind: "remove", agentId, name });
        },
        hideChat: () =>
          setAgentDialog({
            workspaceId,
            kind: "hide",
            channelId: rowMenu.channelId,
            name: rowMenu.label,
          }),
      })
    : [];

  // The new group dialog's create. A failure stays in the dialog.
  const createChannel = useCallback(
    async (input: {
      name: string;
      type: GroupType;
      purpose: string;
      level?: GroupRuleLevel;
    }): Promise<string | null> => {
      const token = liveToken.current;
      try {
        const result = await bridge().createChatChannel({
          workspaceId,
          name: input.name,
          type: input.type,
          ...(input.purpose ? { purpose: input.purpose } : {}),
          ...(input.level ? { level: input.level } : {}),
        });
        if (input.level) groupAccessChanged();
        if (token !== liveToken.current) return null;
        resetGroupForm();
        setOverview((current) =>
          current.status === "ready"
            ? {
                ...current,
                channels: [
                  ...current.channels.filter((channel) => channel.id !== result.channel.id),
                  result.channel,
                ],
              }
            : current,
        );
        // In the same update that shows the channel: a channel on screen with
        // no answer in the lane is a locked channel. Registered as answered
        // locally, so the read already in flight — issued before this channel
        // existed, and therefore evicting to a view without it — keeps it.
        if (result.channel.wireId) {
          answerLocally(joinedOrder.current, workspaceId, result.channel.wireId);
        }
        setChannelShares((current) => answerCreatedChannel(current, result.channel));
        // The new group opens where any click on it would.
        openConversation({ level: "channel", channel: result.channel });
        return null;
      } catch (error) {
        // The open dialog says why and keeps the draft. Notices hears of it
        // only if the person closes the dialog without a retry that worked.
        const message = ipcErrorMessage(error, `dohc could not create ${input.name}.`);
        if (token !== liveToken.current) return message;
        let notice: ChatErrorNotice | undefined;
        if (isGroupNameTaken(error)) {
          const slug = nameSlug(input.name);
          notice = {
            title: `dohc could not create #${input.name}`,
            identity: `group-name-taken:${slug}`,
          };
          const listing = await bridge()
            .listChatChannels({ workspaceId })
            .catch(() => null);
          if (token !== liveToken.current) return message;
          const existing = listing?.channels.find(
            (channel) => channel.kind === "channel" && channel.slug === slug,
          );
          if (existing)
            notice.action = {
              label: "Open",
              run: () => openConversation({ level: "channel", channel: existing }),
              ends: true,
            };
        }
        unreportedCreateFailure.current = { message, error, input, ...(notice ? { notice } : {}) };
        return message;
      }
    },
    [resetGroupForm, openConversation, workspaceId, groupAccessChanged],
  );
  const closeGroupDialog = useCallback(() => {
    const failure = unreportedCreateFailure.current;
    resetGroupForm();
    if (!failure) return;
    const report = (next: NonNullable<typeof failure>) => {
      if (next.notice)
        props.onError(
          next.message,
          next.error,
          next.notice.action ? undefined : again,
          undefined,
          next.notice,
        );
      else props.onError(next.message, next.error, again);
    };
    // Try again creates the same group; a failure there reports again.
    const again = () =>
      void createChannel(failure.input).then(() => {
        const next = unreportedCreateFailure.current;
        unreportedCreateFailure.current = null;
        if (next) report(next);
      });
    report(failure);
  }, [createChannel, props.onError, resetGroupForm]);

  const goBack = useCallback(() => {
    // Back is an explicit command like any conversation click: report it
    // synchronously through the same seam, so an answer queued in this tick
    // cannot pass its isCurrent() check and remount over the place the user
    // just went back to. Every ChatHeader (and the keyboard shortcut)
    // routes through here.
    const backChannel =
      nav.level === "thread" ? listedChannel(nav.channel, latestChannels.current) : null;
    props.onNavCommand?.(
      backChannel ? { level: "channel", channel: backChannel } : { level: "channels" },
    );
    liveToken.current += 1;
    if (backChannel) {
      // Re-open the channel so thread ordering/badges reflect what happened
      // inside the thread.
      void openChannel(backChannel, backChannel.type === "both" ? "posts" : undefined);
    } else if (nav.level === "channel" || nav.level === "feed") {
      setNav({ level: "channels" });
      setChannelThreads([]);
      setFeedPosts({});
      // Home's rows stay: the nav lists agents shared by other people from them, and
      // opening Home again reloads them before it paints.
      void refreshOverview();
    } else if (nav.level === "direct" || nav.level === "direct-new") {
      setNav({ level: "channels" });
    }
  }, [nav, openChannel, props.onNavCommand, refreshOverview]);

  const reactionsByMessage = useMemo(() => {
    const result = new Map<string, ChatReactionRecord[]>();
    for (const reaction of threadReactions.reactions) {
      const current = result.get(reaction.messageId);
      if (current) current.push(reaction);
      else result.set(reaction.messageId, [reaction]);
    }
    return result;
  }, [threadReactions.reactions]);

  // Memoized reaction controls: an inline object literal would change
  // identity on every keystroke and defeat the message-list memo boundaries.
  // readOnly is derived first so the memo keys on a boolean, not the whole
  // nav object.
  const threadLocked = nav.level === "thread" && channelIsLocked(nav.channel);
  const reactionReadOnly = threadLocked;
  const reactionControls = useMemo<ChatReactionControls>(
    () => ({
      reactions: threadReactions.reactions,
      viewerAuthorId: threadReactions.viewerAuthorId,
      onToggle: toggleReaction,
      readOnly: reactionReadOnly,
    }),
    [threadReactions.reactions, reactionReadOnly, toggleReaction, threadReactions.viewerAuthorId],
  );
  // Only a Group's posts can be deleted: not General's, an agent's or a DM's.
  const threadDelete = useMessageDelete({
    workspaceId,
    viewerAuthorId: threadReactions.viewerAuthorId,
    enabled:
      nav.level === "thread" && isWorkspaceGroup(nav.channel.wireId ?? null, nav.channel.kind),
  });

  const decisionsByMessage = useMemo(
    () => new Map(decisions.map((decision) => [decision.messageId, decision])),
    [decisions],
  );

  const attachmentsByMessage = useMemo(() => {
    const result = new Map<string, ChatAttachmentRecord[]>();
    const seen = new Set<string>();
    const add = (attachment: ChatAttachmentRecord) => {
      if (seen.has(attachment.attachmentId)) return;
      seen.add(attachment.attachmentId);
      const current = result.get(attachment.messageId);
      if (current) current.push(attachment);
      else result.set(attachment.messageId, [attachment]);
    };
    for (const attachment of attachments) add(attachment);
    for (const message of messages) {
      for (const attachment of message.attachments ?? []) add(attachment);
    }
    return result;
  }, [attachments, messages]);

  const scrollToMessage = useCallback((messageId: string) => {
    const node = messageNodes.current.get(messageId);
    if (flatChatListRef.current) {
      if (!flatChatListRef.current.scrollToMessage(messageId)) return;
    } else {
      if (!node) return;
      node.scrollIntoView({ block: "center" });
    }
    setFlashMessageId(messageId);
    const token = liveToken.current;
    requestAnimationFrame(() => {
      if (token === liveToken.current) focusMessage(document, messageId);
    });
    window.setTimeout(() => {
      if (token === liveToken.current) {
        setFlashMessageId((current) => (current === messageId ? null : current));
      }
    }, TARGET_FLASH_MS);
  }, []);

  useEffect(() => {
    const focusMessageId = nav.level === "thread" ? nav.focusMessageId : undefined;
    const conversationId = nav.level === "thread" ? nav.thread.id : undefined;
    if (!focusMessageId || !conversationId || messagesLoading) return;
    if (!messages.some((message) => message.id === focusMessageId)) {
      if (lastRead?.ok && lastRead.id === conversationId) {
        setGoneIn(conversationId);
        forgetFocusMessage(focusMessageId);
      }
      return;
    }
    const jumpKey = `${conversationId}:${focusMessageId}`;
    if (focusedMessageJump.current === jumpKey) return;
    // Marked when it lands: messages that read again before the frame cancel it.
    const frame = requestAnimationFrame(() => {
      focusedMessageJump.current = jumpKey;
      scrollToMessage(focusMessageId);
      forgetFocusMessage(focusMessageId);
    });
    return () => cancelAnimationFrame(frame);
  }, [forgetFocusMessage, lastRead, messages, messagesLoading, nav, scrollToMessage]);

  const beginReply = useCallback((message: ChatMessageRecord) => {
    setReplyTarget({
      messageId: message.id,
      authorLabel: chatAuthorLabel(message),
    });
  }, []);

  useEffect(() => {
    if (!replyTarget) return;
    threadComposerRef.current?.querySelector("textarea")?.focus();
  }, [replyTarget]);

  const beginResolve = useCallback((message: ChatMessageRecord) => {
    setResolveTargetMessageId(message.id);
    // A resolving message is also an explicit reply to the decision-bearing
    // message, preserving both pieces of causal structure in one send.
    setReplyTarget({
      messageId: message.id,
      authorLabel: chatAuthorLabel(message),
    });
  }, []);
  const threadPollActions = useMemo(
    () => ({
      sending,
      selectedOptionFor: (messageId: string) => pollOptionsSelected.get(messageId),
      onSelectOption: (messageId: string, option: string | undefined) =>
        setPollOptionsSelected((current) => {
          const next = new Map(current);
          if (option === undefined) next.delete(messageId);
          else next.set(messageId, option);
          return next;
        }),
      otherDraftFor: (messageId: string) => pollOtherDrafts.get(messageId) ?? "",
      onOtherDraftChange: (messageId: string, text: string) =>
        setPollOtherDrafts((current) => {
          const next = new Map(current);
          if (text.length === 0) next.delete(messageId);
          else next.set(messageId, text);
          return next;
        }),
      onAnswerOption: (message: ChatMessageRecord, option: string) =>
        answerThreadPoll(message, { body: option, chosenOption: option, label: "choice" }),
      onFreeForm: (message: ChatMessageRecord, body: string) =>
        answerThreadPoll(message, { body, scanFiles: true, label: "answer" }),
      onDecline: (message: ChatMessageRecord) =>
        answerThreadPoll(message, { body: chatWords.declineBody, label: "reply" }),
    }),
    [answerThreadPoll, pollOptionsSelected, pollOtherDrafts, sending],
  );
  const answeringMessage = useMemo(
    () =>
      resolveTargetMessageId === null
        ? undefined
        : messages.find((message) => message.id === resolveTargetMessageId),
    [messages, resolveTargetMessageId],
  );

  const liveRunId = dispatchState?.liveRunId ?? null;
  const stopThreadRun = useCallback(async () => {
    if (nav.level !== "thread" || liveRunId === null || dispatchActionBusy) {
      return;
    }
    const token = liveToken.current;
    const refreshSeq = ++threadRefreshSeq.current;
    const threadId = nav.thread.id;
    setDispatchActionBusy(true);
    try {
      await bridge().stopAgentRun({
        workspaceId,
        runId: liveRunId,
      });
      const next = await bridge().chatDispatchStateForThread({
        workspaceId,
        threadId,
      });
      if (token !== liveToken.current || refreshSeq !== threadRefreshSeq.current) {
        return;
      }
      setDispatchState(next);
    } catch (error) {
      if (token !== liveToken.current || refreshSeq !== threadRefreshSeq.current) {
        return;
      }
      props.onError(ipcErrorMessage(error, "dohc could not stop this agent run."), error);
    } finally {
      if (token === liveToken.current) setDispatchActionBusy(false);
    }
  }, [dispatchActionBusy, liveRunId, nav, props.onError, workspaceId]);

  const dispatchPaused = dispatchState?.paused === true;
  const resumeThreadDispatch = useCallback(async () => {
    if (nav.level !== "thread" || !dispatchPaused || dispatchActionBusy) {
      return;
    }
    const token = liveToken.current;
    const refreshSeq = ++threadRefreshSeq.current;
    const threadId = nav.thread.id;
    setDispatchActionBusy(true);
    try {
      await bridge().resumeThreadDispatch({ workspaceId, threadId });
      const next = await bridge().chatDispatchStateForThread({
        workspaceId,
        threadId,
      });
      if (token !== liveToken.current || refreshSeq !== threadRefreshSeq.current) {
        return;
      }
      setDispatchState(next);
    } catch (error) {
      if (token !== liveToken.current || refreshSeq !== threadRefreshSeq.current) {
        return;
      }
      props.onError(ipcErrorMessage(error, "dohc could not resume agent replies."), error);
    } finally {
      if (token === liveToken.current) setDispatchActionBusy(false);
    }
  }, [dispatchActionBusy, dispatchPaused, nav, props.onError, workspaceId]);

  const failedRun = dispatchState?.failedRun ?? null;
  // The messages that wait for an agent to end its run, by the agent's name
  // and colors. None do while this computer's pause holds them.
  const waitingDispatch = computerDispatchPaused ? undefined : dispatchState?.waiting;
  const waiting = useMemo(
    () =>
      waitingDispatch
        ? {
            agentName: waitingDispatch.name,
            presentation: agentChatIdentity(
              { agentId: waitingDispatch.agentId, name: waitingDispatch.name },
              settingsAgents,
            ).presentation,
            messageIds: new Set(waitingDispatch.triggerMessageIds),
          }
        : null,
    [settingsAgents, waitingDispatch],
  );
  const retryFailedRun = useCallback(async () => {
    if (nav.level !== "thread" || !failedRun?.retryable || dispatchActionBusy) return;
    const { id: threadId, title } = nav.thread;
    const { runId } = failedRun;
    const token = liveToken.current;
    const refreshSeq = ++threadRefreshSeq.current;
    const current = () => token === liveToken.current && refreshSeq === threadRefreshSeq.current;
    const failed = (error: unknown) =>
      withErrorWords(`dohc could not start your agent's run in "${title}" again.`, error);
    setDispatchActionBusy(true);
    try {
      await bridge().retryStoppedRun({ workspaceId, threadId, runId });
      const next = await bridge().chatDispatchStateForThread({ workspaceId, threadId });
      if (current()) setDispatchState(next);
    } catch (error) {
      // A refresh of the conversation meanwhile doesn't answer the failure.
      if (token !== liveToken.current) return;
      // The failure's Try again can come from another conversation, so it
      // only asks again. The run's update refreshes whichever one is open.
      const again = () =>
        void bridge()
          .retryStoppedRun({ workspaceId, threadId, runId })
          .catch((retryError: unknown) => props.onError(failed(retryError), retryError, again));
      props.onError(failed(error), error, again);
    } finally {
      if (token === liveToken.current) setDispatchActionBusy(false);
    }
  }, [dispatchActionBusy, failedRun, nav, props.onError, workspaceId]);

  // Escape walks back up one level — but never steals Escape from a composer
  // holding a draft (that Escape reads as "leave my text alone").
  const onKeyDownCapture = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-chat-escape-local='true']")) return;
      if (
        target instanceof HTMLTextAreaElement &&
        nav.level === "thread" &&
        (replyTarget !== null || resolveTargetMessageId !== null)
      ) {
        return;
      }
      if (
        (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) &&
        target.value.trim().length > 0
      ) {
        return;
      }
      if (nav.level === "channels" || (conversationSurface && nav.level !== "thread")) return;
      event.stopPropagation();
      goBack();
    },
    [conversationSurface, goBack, nav.level, replyTarget, resolveTargetMessageId],
  );

  // A post's view shows its thread, so an agent's notice about a run there
  // is skipped while it's on screen.
  const postThreadId = nav.level === "thread" ? nav.thread.id : null;
  const postChatThreadIds = useMemo(() => [postThreadId], [postThreadId]);
  const showPost = useCallback(
    (node: HTMLDivElement | null) =>
      node && postThreadId ? showChat(postThreadId, node) : undefined,
    [postThreadId],
  );

  const laneOf = (channelId: string): GroupLane =>
    (groupLanes.workspaceId === workspaceId ? groupLanes.lanes[channelId] : undefined) ??
    viewCache?.groupLanes.get(channelId) ??
    "posts";
  const shownLane =
    nav.level === "channel" &&
    (nav.channel.kind === "agent" ||
      nav.channel.type === "chat" ||
      (nav.channel.type === "both" && laneOf(nav.channel.id) === "chat"))
      ? nav.channel.id
      : null;
  const readShown =
    nav.level === "thread" ? nav.thread.id : nav.level === "channel" ? nav.channel.id : null;
  useEffect(() => {
    if (lastRead?.id === readShown && readShown !== shownLane) lastRead.report?.();
  }, [lastRead, readShown, shownLane]);
  retryRead.current = () => {
    if (shownLane !== null && lastRead?.ok === false) return false;
    setLastRead(null);
    if (nav.level === "thread") setMessagesLoading(messages.length === 0);
    if (nav.level === "channel") setThreadsLoading(channelThreads.length === 0);
    refreshForActivity();
  };

  if (nav.level === "direct-new") {
    return (
      <NewDirectMessage
        workspaceId={workspaceId}
        memberId={nav.memberId}
        variant={variant}
        onBack={conversationSurface ? undefined : goBack}
        onError={props.onError}
        onClearError={props.onClearError}
        serverNamed={props.serverNamed}
        onOpenSettings={props.onOpenSettings}
        onOpenConversation={(conversationId, title) => {
          // The conversation takes a tab of its own, so New message's has done its job. It closes after,
          // so a group holding only New message keeps the conversation. The composer's focus makes its group active.
          openConversation({ level: "direct", conversationId, title });
          if (conversationSurface && props.editorTabPath && props.onOpenInTab) props.onCloseTab?.();
        }}
      />
    );
  }

  if (nav.level === "direct") {
    return (
      <DirectConversationView
        key={nav.conversationId}
        conversationId={nav.conversationId}
        variant={variant}
        onBack={conversationSurface ? undefined : goBack}
        onTitle={setDirectTitle}
        savedName={props.savedDirectName?.(nav.conversationId)}
        onOpenSettings={props.onOpenSettings}
        onError={props.onError}
        onClearError={props.onClearError}
        serverNamed={props.serverNamed}
      />
    );
  }

  const otherWorkspaces =
    variant === "panel" && !conversationSurface
      ? (props.workspaces ?? []).filter(
          (ws) => ws.workspaceId !== workspaceId && isWorkspaceChatsEligible(ws, props.accountKey),
        )
      : [];
  const otherWorkspacesSection =
    otherWorkspaces.length > 0 ? (
      <OtherWorkspaceChats
        workspaces={otherWorkspaces}
        accountKey={props.accountKey}
        agents={settingsAgents}
        onSwitchWorkspace={props.onSwitchWorkspace}
      />
    ) : null;

  if (overview.status === "loading" || overview.status === "unavailable") {
    const state =
      overview.status === "loading" ? (
        conversationSurface ? (
          <PendingState layout="panel" label="Loading Chats…" />
        ) : null
      ) : (
        <EmptyState icon={TriangleAlert} tone="danger" title={overview.message}>
          <SecondaryButton onClick={() => void refreshOverview()}>Try again</SecondaryButton>
        </EmptyState>
      );
    if (!otherWorkspacesSection) return state;
    return (
      <div
        ref={viewRef}
        data-testid="chats-view"
        data-variant={variant}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="min-h-0 flex-1 overflow-y-auto">
          {state}
          <nav aria-label="Chat" className="flex flex-col pb-3">
            {otherWorkspacesSection}
          </nav>
        </div>
      </div>
    );
  }

  const settingsWireId = groupSettingsFor ? groupSettingsWireId(groupSettingsFor) : null;
  const groupSettingsDialog =
    groupSettingsFor && settingsWireId ? (
      <GroupSettingsDialog
        groupName={groupSettingsFor.name}
        {...(groupSettingsFor.folderPath ? { folderPath: groupSettingsFor.folderPath } : {})}
        load={() => loadGroupAccess(settingsWireId)}
        save={(level) => saveGroupAccess(settingsWireId, level)}
        {...(props.onShowFolder ? { onOpenFolder: props.onShowFolder } : {})}
        {...(props.onOpenSettings
          ? { onInviteMembers: () => props.onOpenSettings?.("members") }
          : {})}
        onClose={() => setGroupSettingsFor(null)}
      />
    ) : null;

  const selectedChannelId =
    props.selectedNav?.level === "channel" || props.selectedNav?.level === "thread"
      ? props.selectedNav.channel.id
      : null;
  const selectedConversationId =
    props.selectedNav?.level === "direct" ? props.selectedNav.conversationId : null;

  // Archived chats leave their sections for Archived at the bottom. A new
  // message never brings one back; Archived goes bold and counts it instead.
  const menuFor = (menu: Omit<RowMenu, "workspaceId" | "at" | "fromKeyboard">) => ({
    menuOpen: rowMenu?.key === menu.key,
    onMenu: (at: { x: number; y: number }, fromKeyboard: boolean) =>
      setRowMenu({ ...menu, workspaceId, at, fromKeyboard }),
  });
  const readAt = settled?.at ?? overview.readAt;
  const groupChannels = overview.channels.filter((channel) => channel.kind === "channel");
  const activeGroups = groupChannels.filter((channel) => !archivedIds.has(channel.id));
  const activeAgentChats = agentChats.filter(
    (channel) => !archivedIds.has(channel.id) && !agentRemoved(channel),
  );
  const archivedGroups = groupChannels.filter((channel) => archivedIds.has(channel.id));
  const archivedAgents = agentChats.filter((channel) =>
    agentRemoved(channel) ? !hiddenIds.has(channel.id) : archivedIds.has(channel.id),
  );
  const archivedCount = archivedGroups.length + archivedAgents.length;
  const archivedUnread =
    archivedGroups.reduce((sum, channel) => sum + channelUnread(channel), 0) +
    archivedAgents.reduce((sum, channel) => sum + channelUnread(channel), 0);
  const renderArchivedRows = () => [
    ...archivedGroups.map((channel) => groupRow(channel, true)),
    ...archivedAgents.map((channel) => <li key={channel.id}>{agentRow(channel, true)}</li>),
  ];

  // The row menu and the dialogs it opens, for the Chats list and for Posts.
  const chatOverlays = (
    <>
      {rowMenu && rowMenuItems.length > 0 ? (
        <Menu
          label={`${rowMenu.label} options`}
          menuTestId="chat-row-menu"
          items={rowMenuItems}
          at={rowMenu.at}
          fromKeyboard={rowMenu.fromKeyboard}
          width={200}
          open
          onOpenChange={(open) => {
            if (!open) setRowMenu(null);
          }}
        />
      ) : null}
      {agentDialog?.kind === "remove" && props.userSettings ? (
        <RemoveAgentDialog
          agent={{ id: agentDialog.agentId, name: agentDialog.name }}
          settings={props.userSettings}
          onCancel={() => setAgentDialog(null)}
          onConfirm={() => {
            setAgentDialog(null);
            void removeAgent(agentDialog.agentId);
          }}
        />
      ) : null}
      {agentDialog?.kind === "hide" ? (
        <HideAgentChatDialog
          name={agentDialog.name}
          onCancel={() => setAgentDialog(null)}
          onConfirm={() => {
            setAgentDialog(null);
            void hideAgentChat({
              workspaceId,
              channelId: agentDialog.channelId,
              name: agentDialog.name,
              onError: props.onError,
              onNotice: props.onNotice,
            });
          }}
        />
      ) : null}
      {membersFor && membersFor.session === sessionGeneration.current && channelShares !== null ? (
        <ChatMembersDialog
          groupName={membersFor.channel.name}
          members={
            membersFor.channel.wireId ? (grantedByWire.get(membersFor.channel.wireId) ?? []) : []
          }
          knownPeople={knownPeople}
          readFailure={shareReadFailure}
          blocked={grantedLaneIsOverLimit(shareReadFailure)}
          onAdd={(input) =>
            membersFor.session === sessionGeneration.current
              ? submitShare(membersFor.channel.id, input)
              : Promise.resolve(false)
          }
          onRemove={(grant) =>
            void revokeShare(
              grant.shareId,
              grant.recipientEmail ?? "the invited person",
              membersFor.channel.name,
            )
          }
          onRetryRead={() => void refreshShares()}
          onClose={() => setMembersFor(null)}
        />
      ) : null}
      {groupSettingsDialog}
      {creatingGroup ? (
        <NewGroupDialog
          onCreate={createChannel}
          access={loadNewGroupAccess}
          onClose={closeGroupDialog}
        />
      ) : null}
    </>
  );

  // The Agents list's rule: a name to post as, and a runner that starts it.
  // The row keeps one name while any agent exists, whether or not it's on.
  const hasAgent = (props.agentSetup?.agents.length ?? 0) > 0;
  const renderDirectoryNav = () => (
    <nav aria-label="Chat" className="flex flex-col pb-3">
      <NavRow
        testId="chats-feed-link"
        active={showDirectory ? nav.level === "feed" : props.selectedNav?.level === "feed"}
        onClick={() => openConversation({ level: "feed" })}
        icon={<Newspaper size={15} strokeWidth={1.9} aria-hidden className="shrink-0 text-muted" />}
        label="Posts"
        className="mt-2"
      />
      <div className="group mt-4 flex h-6 items-center pl-3 pr-2">
        <SectionLabel as="p" data-testid="chats-channels-heading" className="min-w-0 flex-1">
          Groups
        </SectionLabel>
        {createsGroups ? (
          <SectionActionButton
            testId="chats-new-channel"
            label="New Group"
            onClick={() => setCreatingGroup(true)}
          >
            <Plus size={12} aria-hidden />
          </SectionActionButton>
        ) : null}
      </div>
      {activeGroups.length > 0 ? (
        <ul className="m-0 list-none p-0">
          {activeGroups.map((channel) => groupRow(channel, false))}
        </ul>
      ) : (
        <p
          data-testid="chats-channels-empty"
          className="m-0 px-3 py-1.5 text-[12px] leading-4 text-muted"
        >
          No Groups yet.
        </p>
      )}
      {receivedNotJoined.length > 0 || shareReadFailure !== null ? (
        <div data-testid="chats-shared-with-you">
          <SectionLabel as="p" className="mt-4 flex h-6 items-center px-3">
            Shared with you
          </SectionLabel>
          {/* The section stays even with nothing to list. Hiding it on an
              unreadable listing was the whole of #618: the invitations
              vanished with no copy anywhere saying dohc could not read
              them. */}
          {shareReadFailure ? (
            <ShareReadFailureNotice
              testId="chats-shares-unreadable"
              failure={shareReadFailure}
              stale={receivedNotJoined.length > 0}
              onRetry={() => void refreshShares()}
            />
          ) : null}
          <ul className="m-0 list-none p-0">
            {receivedNotJoined.map((row) => (
              <li
                key={row.shareId}
                aria-current={markedInvitation?.shareId === row.shareId ? "true" : undefined}
                className={`mx-1 flex min-h-8 items-center gap-2 rounded-md px-2 py-1${markedInvitation?.shareId === row.shareId ? " bg-selected" : ""}`}
              >
                <ShareRowMark shareId={row.shareId} report={reportRow} />
                <Users size={15} strokeWidth={1.9} aria-hidden className="shrink-0 text-muted" />
                <div
                  className="min-w-0 flex-1"
                  title={`${row.subjectName ?? "Untitled Group"} · ${shareSenderLabel(row.sharerName, row.granterEmail)}`}
                >
                  <div className="truncate text-[13px] text-ink">
                    {row.subjectName ?? "Untitled Group"}
                    <span className="sr-only"> · </span>
                  </div>
                  <ShareSender name={row.sharerName} email={row.granterEmail} />
                </div>
                <span className="shrink-0 text-[12px] text-muted">
                  {shareAccessLabel(row.access)}
                </span>
                <button
                  type="button"
                  data-testid="chats-join-shared"
                  data-invitation={row.shareId}
                  disabled={joiningShareId !== null}
                  onClick={() => void joinShared(row.shareId)}
                  className="h-6 shrink-0 cursor-pointer rounded border border-line px-2 text-[12px] text-muted hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-50"
                >
                  {joiningShareId === row.shareId ? "Joining…" : "Join"}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {/* Direct messages belong to the account, so every workspace lists them. */}
      <DirectPeopleSection
        selectedConversationId={selectedConversationId}
        onOpen={(conversationId, title) =>
          openConversation({ level: "direct", conversationId, title })
        }
        // New message picks from this workspace's members. Once the membership ended,
        // the server lists none to this account, so only the existing conversations stay.
        {...(props.joinedWorkspace?.ended
          ? {}
          : { onNew: () => openConversation({ level: "direct-new" }) })}
        onError={props.onError}
        onClearError={props.onClearError}
        serverNamed={props.serverNamed}
      />
      {/* Agents cannot run in a joined workspace yet, so it lists none. */}
      {!inJoinedWorkspace &&
      (agentChats.length > 0 || props.userSettings || otherAgents.length > 0) ? (
        <section data-testid="chats-my-agent-section" aria-label="Agents">
          <SectionLabel as="p" className="mt-4 flex h-6 items-center px-3">
            Agents
          </SectionLabel>
          {activeAgentChats.map((channel) => agentRow(channel, false))}
          {otherAgents.length > 0 ? (
            <ul data-testid="chats-other-agents" className="m-0 list-none p-0">
              {otherAgents.map((agent) => (
                <li key={agent.key}>
                  <NavRow
                    testId="chats-other-agent"
                    data={{ "data-owner": agent.owner }}
                    active={false}
                    onClick={agent.open}
                    icon={
                      <ChatAvatar
                        presentation={neutralPresentation}
                        name={agent.label}
                        kind="agent"
                        size="strip"
                      />
                    }
                    label={agent.label}
                    labelTestId="chats-other-agent-name"
                    muted
                    trailing={
                      <span className="max-w-[50%] shrink-0 truncate text-[12px] tabular-nums text-muted">
                        via {agent.owner}
                      </span>
                    }
                  />
                </li>
              ))}
            </ul>
          ) : null}
          {props.userSettings && (hasAgent ? props.onSetupAgent : props.onAddAgent) ? (
            <button
              type="button"
              data-testid={hasAgent ? "chats-manage-agent" : "chats-add-agent-open"}
              onClick={() => (hasAgent ? props.onSetupAgent?.() : props.onAddAgent?.())}
              className="dohc-focus-row mx-1 flex h-7 w-[calc(100%-0.5rem)] cursor-pointer items-center gap-2 rounded-md px-2 text-[12px] text-muted transition-colors duration-75 hover:bg-hover hover:text-ink"
            >
              {hasAgent ? (
                <>
                  <AgentGlyph size={13} aria-hidden className="shrink-0 text-subtle" />
                  Manage agents
                </>
              ) : (
                <>
                  <Plus size={13} aria-hidden className="shrink-0 text-subtle" />
                  Add an agent
                </>
              )}
            </button>
          ) : null}
        </section>
      ) : null}
      {archivedCount > 0 ? (
        <section data-testid="chats-archived-section" aria-label="Archived">
          <button
            type="button"
            data-testid="chats-archived-toggle"
            aria-expanded={archiveOpen}
            onClick={() => setArchiveOpen((open) => !open)}
            className="dohc-focus-row mx-1 mt-4 flex h-8 w-[calc(100%-0.5rem)] cursor-pointer items-center gap-2 rounded-md px-2 text-left transition-colors duration-75 hover:bg-hover"
          >
            <Archive size={15} strokeWidth={1.9} aria-hidden className="shrink-0 text-muted" />
            <span
              className={`min-w-0 flex-1 truncate text-[13px] ${archivedUnread > 0 ? "font-medium text-ink" : "text-muted"}`}
            >
              Archived
            </span>
            {archivedUnread > 0 ? (
              <UnreadPill count={archivedUnread} tone="quiet" testId="chats-archived-unread" />
            ) : (
              <span
                data-testid="chats-archived-count"
                className="shrink-0 text-[12px] tabular-nums text-subtle"
              >
                {archivedCount}
              </span>
            )}
            {archiveOpen ? (
              <ChevronDown size={13} aria-hidden className="shrink-0 text-subtle" />
            ) : (
              <ChevronRight size={13} aria-hidden className="shrink-0 text-subtle" />
            )}
          </button>
          {archiveOpen ? (
            <ul data-testid="chats-archived-list" className="m-0 list-none p-0">
              {renderArchivedRows()}
            </ul>
          ) : null}
        </section>
      ) : null}
      {otherWorkspacesSection}
    </nav>
  );

  if (nav.level === "feed") {
    const feedRetry = personalFeedFailed ? (
      <RetryRow testId="chats-feed-retry" onRetry={personalFeedFailed.retry}>
        dohc could not load Posts.
      </RetryRow>
    ) : null;
    // In a tab, Posts starts what the Chats list starts, so the list need not be open.
    const feedActions = (
      <>
        {createsGroups ? (
          <GhostButton
            size="toolbar"
            data-testid="chats-feed-new-group"
            onClick={() => setCreatingGroup(true)}
          >
            <Plus size={14} aria-hidden />
            New Group
          </GhostButton>
        ) : null}
        {/* New message picks from this workspace's members, as People's does. */}
        {props.joinedWorkspace?.ended ? null : (
          <FeedNewMessage onNew={() => openConversation({ level: "direct-new" })} />
        )}
        {archivedCount > 0 ? (
          <GhostButton
            size="toolbar"
            data-testid="chats-feed-archived"
            aria-expanded={archiveOpen}
            onClick={() => setArchiveOpen((open) => !open)}
            className={archivedUnread > 0 ? "font-medium text-ink" : ""}
          >
            <Archive size={14} aria-hidden />
            Archived
            {archivedUnread > 0 ? (
              <UnreadPill count={archivedUnread} tone="quiet" testId="chats-feed-archived-unread" />
            ) : (
              <span className="tabular-nums text-subtle">{archivedCount}</span>
            )}
            {archiveOpen ? (
              <ChevronDown size={13} aria-hidden className="text-subtle" />
            ) : (
              <ChevronRight size={13} aria-hidden className="text-subtle" />
            )}
          </GhostButton>
        ) : null}
      </>
    );
    const feedPane = (
      <div
        data-testid="chats-personal-feed"
        data-variant={variant}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        onKeyDownCapture={showDirectory ? undefined : onKeyDownCapture}
      >
        <ChatHeader
          label="Posts"
          testId="chats-feed"
          onBack={conversationSurface ? undefined : goBack}
          icon={<Newspaper size={14} aria-hidden className="shrink-0 text-subtle" />}
          trailing={variant === "page" ? feedActions : undefined}
        />
        {variant === "page" && !showDirectory && archiveOpen && archivedCount > 0 ? (
          <div className="shrink-0 border-b border-line">
            <nav aria-label="Archived" className={pageColumn}>
              <ul
                data-testid="chats-archived-list"
                className="m-0 max-h-64 list-none overflow-y-auto p-0 py-1"
              >
                {renderArchivedRows()}
              </ul>
            </nav>
          </div>
        ) : null}
        <PostFeedList
          key={`${workspaceId}:home`}
          items={homeFeed}
          itemKey={(item) => item.message.id}
          columnClassName={pageColumn}
          empty={
            personalFeedLoading ? undefined : feedRetry ? (
              <div className="flex flex-1 justify-center py-12">{feedRetry}</div>
            ) : (
              <div className="flex flex-1 py-12">
                <EmptyState picture={EMPTY_ART.posts} title="No posts in your Groups yet.">
                  {showDirectory ? null : (
                    <SecondaryButton
                      data-testid="chats-feed-empty-groups"
                      size="compact"
                      onClick={variant === "page" ? props.onOpenNavigator : goBack}
                    >
                      Open Groups
                    </SecondaryButton>
                  )}
                </EmptyState>
              </div>
            )
          }
          footer={
            <>
              {personalFeedLoading || personalFeedOlderLoading ? (
                <PendingState label="Loading…" className="py-5" />
              ) : null}
              {homeFeed.length > 0 ? feedRetry : null}
              {personalFeedNextCursor && !personalFeedOlderLoading ? (
                <SecondaryButton
                  data-testid="chats-feed-more"
                  onClick={() => void loadOlderPersonalFeed()}
                  className="mt-4 w-full justify-center"
                >
                  Load older
                </SecondaryButton>
              ) : null}
            </>
          }
          renderItem={(listed) => {
            const [message = listed.message] = threadDelete.shown([listed.message]);
            const item = { ...listed, message };
            const fileThread = item.channel
              ? null
              : (overview.fileThreads.find((thread) => thread.id === item.thread.id) ?? {
                  ...item.thread,
                  path: null,
                });
            const isComment = item.openingMessage
              ? item.openingMessage.id !== item.message.id
              : item.message.parentMessageId !== undefined;
            const bookmarkTarget = isComment
              ? { kind: "message" as const, threadId: item.thread.id, messageId: item.message.id }
              : { kind: "thread" as const, threadId: item.thread.id };
            const bookmarkId = isComment ? item.message.id : item.thread.id;
            const bookmark = bookmarkFor(bookmarkTarget.kind, bookmarkId);
            const bookmarkKey = `${bookmarkTarget.kind}:${bookmarkId}`;
            // Same authority as the channel view: an unresolved or
            // unanswered share listing fails closed, so Home never offers
            // a write the channel would refuse.
            const locked = item.channel
              ? channelIsLocked({
                  ...item.channel,
                  wireId: item.channel.wireId,
                  createdAtMs: 0,
                  updatedAtMs: 0,
                  threadCount: 0,
                  unreadCount: 0,
                })
              : false;
            const hasFileMentions = hasChatLinks(item.message.body);
            const time = formatChatTime(item.message.createdAtMs);
            const itemView = reactions.view(item.thread.id, item.message.id);
            const itemReactions = itemView.reactions.filter(
              (reaction) => reaction.messageId === item.message.id,
            );
            const byEmoji = new Map<string, number>();
            for (const reaction of itemReactions) {
              byEmoji.set(reaction.emoji, (byEmoji.get(reaction.emoji) ?? 0) + 1);
            }
            const itemViewer = itemView.viewerAuthorId;
            const where = item.channel
              ? item.channel.kind === "agent"
                ? agentChatIdentity(listedChannel(item.channel, overview.channels), settingsAgents)
                    .label
                : `#${item.channel.name}`
              : fileThread?.path
                ? basenameOf(fileThread.path)
                : item.thread.title;
            const open = () => {
              if (!item.channel) {
                props.onOpenFileChat(fileThread!, item.message.id);
                return;
              }
              openConversation({
                level: "thread",
                channel: {
                  ...item.channel,
                  wireId: item.channel.wireId,
                  createdAtMs: 0,
                  updatedAtMs: 0,
                  threadCount: 0,
                  unreadCount: 0,
                },
                thread: {
                  ...item.thread,
                  channelId: item.channel.id,
                  messageCount: 0,
                  lastReadSequence: 0,
                  unreadCount: 0,
                },
                focusMessageId: item.message.id,
              });
            };
            const strippedBody = stripFeedMarkdown(item.message.body, mentionCandidates);
            const strippedTitle = stripPostMarkdown(item.thread.title) || item.thread.title;
            const body =
              item.message.deletedAtMs !== undefined ? (
                <DeletedMessageLine testId="chats-feed-item-deleted" className="mt-0.5" />
              ) : (
                <span className="mt-0.5 block whitespace-pre-wrap break-words text-[14px] leading-[21px] text-ink">
                  <MentionText
                    body={strippedBody}
                    candidates={mentionCandidates}
                    attachments={item.message.attachments}
                    onOpenPath={hasFileMentions ? props.onOpenPath : undefined}
                  />
                </span>
              );
            return (
              <div
                key={item.message.id}
                data-testid="chats-feed-item"
                data-author-kind={item.message.authorKind}
                className={FEED_ROW}
              >
                <button
                  type="button"
                  onClick={open}
                  {...middleClick(open)}
                  className="dohc-focus-row flex w-full cursor-pointer gap-3 rounded-md text-left"
                >
                  <ChatAvatar
                    presentation={item.message.presentation}
                    name={chatAuthorLabel(item.message)}
                    kind={item.message.authorKind}
                    linkAgent={item.message.linkAgent === true}
                    size="row"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-1.5 leading-[18px]">
                      <span className="truncate text-[13px] font-semibold text-ink">
                        {/* The row is one button, so the agent's badge cannot sit in it; its name says agent. */}
                        {item.message.authorKind === "link" && item.message.linkAgent === true ? (
                          <span data-testid="chats-feed-link-agent" className="sr-only">
                            agent{" "}
                          </span>
                        ) : null}
                        <AgentName
                          kind={item.message.authorKind}
                          presentation={item.message.presentation}
                          linkAgent={item.message.linkAgent === true}
                        >
                          {chatAuthorLabel(item.message)}
                        </AgentName>
                      </span>
                      <AgentPerson author={item.message} testId="chats-feed-person" />
                      {item.message.authorKind === "link" ? (
                        <LinkHolderMark testId="chats-feed-link-holder" />
                      ) : null}
                      <span className="truncate text-[12px] tabular-nums text-subtle">{where}</span>
                      <time
                        dateTime={time.iso}
                        title={time.label}
                        className="shrink-0 text-[12px] tabular-nums text-subtle"
                      >
                        {formatShortTime(item.message.createdAtMs)}
                      </time>
                    </span>
                    {isComment ? (
                      <span className="mt-0.5 flex items-center gap-1.5 text-[12px] text-muted">
                        <MessageSquare size={12} aria-hidden className="shrink-0" />
                        <span className="truncate">
                          <WorkLinkText text={strippedTitle} interactive={false} />
                        </span>
                      </span>
                    ) : null}
                    {hasFileMentions ? null : body}
                  </span>
                </button>
                {hasFileMentions || byEmoji.size > 0 ? (
                  <div className="pl-11">
                    {hasFileMentions ? body : null}
                    {byEmoji.size > 0 ? (
                      <div data-testid="chats-feed-item-footer" className={FEED_META}>
                        {[...byEmoji.entries()].map(([emoji, count]) => {
                          const mine = itemReactions.some(
                            (reaction) =>
                              reaction.emoji === emoji &&
                              reaction.authorKind === "human" &&
                              reaction.authorId === itemViewer,
                          );
                          return (
                            <FeedReactionPill
                              key={emoji}
                              testId="chats-feed-reaction-pill"
                              emoji={emoji}
                              count={count}
                              mine={mine}
                              beat={homeLanded.beat(`${item.message.id}:${emoji}`)}
                              onLanded={homeLanded.done}
                              disabled={locked}
                              onClick={(event) => {
                                // Removing the only row unmounts this pill. Focus
                                // that came with the activation stays in the post.
                                if (
                                  mine &&
                                  count === 1 &&
                                  document.activeElement === event.currentTarget
                                ) {
                                  homeLikeTriggers.current.get(item.message.id)?.focus();
                                }
                                toggleHomeReaction(
                                  item,
                                  itemViewer,
                                  emoji,
                                  mine ? "removed" : "added",
                                );
                              }}
                            />
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <MessageReactions
                  testIdPrefix="chats-feed"
                  actionTestId="chats-feed-like"
                  pickerOnly
                  hoverToolbar
                  toolbarClassName={HOME_TOOLBAR}
                  messageId={item.message.id}
                  records={itemReactions}
                  triggerRef={(node) => {
                    if (node) homeLikeTriggers.current.set(item.message.id, node);
                    else homeLikeTriggers.current.delete(item.message.id);
                  }}
                  controls={{
                    reactions: itemReactions,
                    viewerAuthorId: itemViewer,
                    readOnly: locked,
                    onToggle: ({ emoji, nextState }) =>
                      toggleHomeReaction(item, itemViewer, emoji, nextState),
                  }}
                  toolbarActions={
                    <>
                      <ActionButton
                        label={isComment ? "Reply" : "Comment"}
                        icon={<MessageSquare size={14} strokeWidth={1.9} aria-hidden />}
                        onClick={open}
                      />
                      <SaveAsFileActions
                        testIdPrefix="chats-feed-bookmark"
                        bookmark={bookmark}
                        busy={bookmarkBusy.has(bookmarkKey)}
                        onToggle={(mode) =>
                          void toggleBookmark({
                            target: bookmarkTarget,
                            mode,
                          })
                        }
                        onOpen={
                          bookmark && props.onOpenPath
                            ? () => props.onOpenPath?.(bookmark.destinationPath)
                            : undefined
                        }
                      />
                    </>
                  }
                />
              </div>
            );
          }}
        />
        {showDirectory ? null : chatOverlays}
      </div>
    );
    if (!showDirectory) return feedPane;
    return (
      <div className="flex min-h-0 flex-1" onKeyDownCapture={onKeyDownCapture}>
        <div
          ref={viewRef}
          data-testid="chats-view"
          data-variant={variant}
          className="flex w-56 max-w-[42%] shrink-0 flex-col overflow-y-auto border-r border-line"
        >
          {renderDirectoryNav()}
        </div>
        {feedPane}
        {chatOverlays}
      </div>
    );
  }

  if (nav.level === "thread") {
    const threadJoined = joinedFor(nav.channel);
    const threadBookmark = bookmarkFor("thread", nav.thread.id);
    const threadBookmarkKey = `thread:${nav.thread.id}`;
    const computerPausedStrip =
      computerDispatchPaused &&
      dispatchState !== null &&
      dispatchState.pendingCount > 0 &&
      liveRunId === null;
    const postQueued =
      computerPausedStrip || dispatchState?.paused ? 0 : (dispatchState?.pendingCount ?? 0);
    const liveAgent = dispatchState?.liveAgent;
    const liveStartedAtMs = dispatchState?.liveStartedAtMs;
    const postIdentity = liveAgent
      ? agentChatIdentity(liveAgent, settingsAgents)
      : nav.channel.kind === "agent"
        ? agentChatIdentity(nav.channel, settingsAgents)
        : { label: "Your agent", presentation: neutralPresentation };
    const postWorking: ChatWorking | null =
      liveRunId === null
        ? null
        : {
            agentName: postIdentity.label,
            presentation: postIdentity.presentation,
            stopping: dispatchActionBusy,
            ...(liveStartedAtMs === undefined ? {} : { startedAtMs: liveStartedAtMs }),
            ...(threadLocked ? {} : { onStop: () => void stopThreadRun() }),
          };
    return withCurrentTabReference(
      <div
        ref={showPost}
        data-testid="chats-thread-view"
        data-variant={variant}
        data-open-decision-count={
          channelThreads.find((thread) => thread.id === nav.thread.id)?.openDecisionCount ?? 0
        }
        className="flex min-h-0 flex-1 flex-col"
        onKeyDownCapture={onKeyDownCapture}
      >
        <ChatHeader
          label={threadHeading(nav)}
          testId="chats-thread"
          onBack={goBack}
          backLabel={`#${nav.channel.name}`}
          action={
            <BookmarkAction
              active={Boolean(threadBookmark)}
              busy={bookmarkBusy.has(threadBookmarkKey)}
              destinationPath={threadBookmark?.destinationPath}
              onToggle={
                threadLocked
                  ? undefined
                  : (mode) =>
                      void toggleBookmark({
                        target: { kind: "thread", threadId: nav.thread.id },
                        mode,
                      })
              }
              onOpen={
                threadBookmark && props.onOpenPath
                  ? () => props.onOpenPath?.(threadBookmark.destinationPath)
                  : undefined
              }
              testId="chats-thread-bookmark"
            />
          }
          trailing={
            <>
              {nav.channel.kind === "agent" ? (
                <AgentPresenceHint
                  activity={conversationAgentActivity}
                  testId="chats-thread-agent-presence"
                />
              ) : null}
              <PresenceFaces
                others={nav.channel.kind === "agent" ? peoplePresence : presence.others}
              />
            </>
          }
        />
        {computerPausedStrip || dispatchState?.paused ? (
          <PausedDispatchLine
            testIdPrefix="chats"
            computer={computerPausedStrip}
            locked={threadLocked}
            resuming={!computerPausedStrip && dispatchActionBusy}
            onResume={() =>
              computerPausedStrip
                ? void bridge()
                    .setChatDispatchPaused({ paused: false })
                    .catch((error: unknown) =>
                      props.onError(
                        withErrorWords(
                          "dohc could not resume agent replies on this computer.",
                          error,
                        ),
                        error,
                      ),
                    )
                : void resumeThreadDispatch()
            }
          />
        ) : null}
        {postWorking || postQueued > 0 ? (
          <div
            data-testid="chats-run-strip"
            className="flex min-h-7 shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-line bg-panel-2/35 px-3 text-[13px] tabular-nums text-muted"
          >
            {postWorking ? (
              <WorkingLine className="min-w-0" testIdPrefix="chats" working={postWorking} />
            ) : null}
            {postQueued > 0 ? `${postQueued} queued` : null}
          </div>
        ) : null}
        <DispatchAnnouncement
          testId="chats-dispatch-announcement"
          text={
            computerPausedStrip
              ? "Agent replies paused on this computer"
              : dispatchState?.paused
                ? "Agent replies paused"
                : dispatchAnnouncement(liveRunId !== null, dispatchState?.pendingCount ?? 0)
          }
        />
        <EndScroller
          resetKey={goneIn === nav.thread.id ? `${nav.thread.id}:gone` : nav.thread.id}
          hold={nav.focusMessageId !== undefined}
          testId="chats-thread-scroller"
          messages={messages.filter((message) => message.threadId === nav.thread.id)}
        >
          <div
            data-testid="chats-thread-column"
            className="mx-auto w-full max-w-[640px] px-3 pb-3 pt-3 sm:px-4"
          >
            <ThreadMessages
              workspaceId={workspaceId}
              nav={nav}
              channelLabel={
                nav.channel.kind === "agent"
                  ? agentChatIdentity(nav.channel, settingsAgents).label
                  : `#${nav.channel.name}`
              }
              messages={threadDelete.shown(messages)}
              messagesLoading={messagesLoading}
              failed={
                lastRead?.id === nav.thread.id && !lastRead.ok ? (
                  <RetryRow testId="chats-thread-retry" onRetry={retryRead.current}>
                    dohc could not load this chat.
                  </RetryRow>
                ) : undefined
              }
              threadLocked={threadLocked}
              flashMessageId={flashMessageId}
              runRecords={runRecords}
              failedRun={failedRun}
              retryBusy={dispatchActionBusy}
              onRetryFailedRun={threadLocked ? undefined : retryFailedRun}
              onOpenAgentSettings={
                props.onSetupAgent
                  ? () =>
                      props.onSetupAgent?.(
                        nav.channel.kind === "agent" ? nav.channel.agentId : undefined,
                      )
                  : undefined
              }
              onAskAgain={threadLocked || sending ? undefined : askAgainInComment}
              waiting={waiting}
              reactionsByMessage={reactionsByMessage}
              decisionsByMessage={decisionsByMessage}
              attachmentsByMessage={attachmentsByMessage}
              reactionControls={reactionControls}
              mentionCandidates={mentionCandidates}
              bookmarkFor={bookmarkFor}
              bookmarkBusy={bookmarkBusy}
              toggleBookmark={toggleBookmark}
              beginReply={beginReply}
              beginResolve={beginResolve}
              pollActions={threadPollActions}
              scrollToMessage={scrollToMessage}
              onOpenPath={props.onOpenPath}
              onNavCommand={props.onNavCommand}
              setMessageNode={setMessageNode}
              deleteAction={threadDelete.action}
            />
            {goneIn === nav.thread.id ? (
              <MessageGoneLine testId="chats-thread-gone" className="mt-2 px-2" />
            ) : null}
            {threadDelete.dialog}
          </div>
          <AgentThreadLines
            workspaceId={workspaceId}
            chatThreadIds={postChatThreadIds}
            className="mx-auto w-full max-w-[640px] px-3 pt-2 sm:px-4"
          />
          <div ref={threadEndRef} />
        </EndScroller>
        <div className="max-h-[60%] shrink-0 overflow-y-auto">
          <TypingIndicator
            names={presence.typingNames}
            agentEditing={conversationAgentActivity === "working"}
            className="mx-auto w-full max-w-[640px] px-3 sm:px-4"
          />
          {threadLocked ? (
            // With no composer, the note lines up with the posts above, which sit 8px further in.
            <ComposerNotice
              testId="chats-readonly-note"
              className="mx-auto w-full max-w-[640px] px-5 pb-4 pt-3 sm:px-6"
            >
              {threadJoined?.ended ? endedGroupNotice(threadJoined) : lockedLineFor(nav.channel)}
            </ComposerNotice>
          ) : (
            <div ref={threadComposerRef} className="mx-auto w-full max-w-[640px] px-2 pt-2">
              <PendingSendRows
                show={(row) => row.conversation === `thread:${nav.thread.id}`}
                testIdPrefix="chats"
                className="mx-3 mb-2"
              />
              <TextDraftValue draft={composerDraft}>
                {(composer) => (
                  <MentionComposer
                    inset="thread"
                    above={
                      <>
                        {resolveTargetMessageId ? (
                          <ComposerModeBar
                            testId="chats-resolving-mode"
                            cancelTestId="chats-resolving-cancel"
                            cancelLabel="Cancel answer"
                            onCancel={() => {
                              if (replyTarget?.messageId === resolveTargetMessageId) {
                                setReplyTarget(null);
                              }
                              setResolveTargetMessageId(null);
                            }}
                          >
                            {answeringWords(answeringMessage)}
                          </ComposerModeBar>
                        ) : null}
                        {/* An answer is also a reply to its question, so that reply needs no bar of its own. */}
                        {replyTarget && replyTarget.messageId !== resolveTargetMessageId ? (
                          <ComposerModeBar
                            testId="chats-replying-mode"
                            cancelTestId="chats-replying-cancel"
                            cancelLabel="Cancel reply"
                            onCancel={() => setReplyTarget(null)}
                          >
                            Replying to {replyTarget.authorLabel}
                          </ComposerModeBar>
                        ) : null}
                      </>
                    }
                    testIdPrefix="chats"
                    composerId="chats-composer"
                    handle={commentComposer}
                    value={composer}
                    sending={sending}
                    allowEmptySend={resolveTargetMessageId !== null}
                    pinned
                    placeholder="Write a comment"
                    sendLabel="Send message"
                    candidates={mentionCandidates}
                    fileCandidates={channelFiles}
                    loadFileHeadings={loadFileHeadings}
                    onAddFiles={addMessageFiles}
                    onChange={(value) => {
                      setComposer(value);
                      presence.setTyping(value.trim().length > 0);
                    }}
                    poll={poll}
                    onPollChange={(next) => setPoll(next && { ...next, threadId: nav.thread.id })}
                    onEscape={() => {
                      setReplyTarget(null);
                      setResolveTargetMessageId(null);
                    }}
                    onSend={() => {
                      presence.setTyping(false);
                      void sendMessage();
                    }}
                    onRosterPick={agentOffer.onRosterPick}
                    rosterScope={agentOffer.scope}
                    agentOffer={agentOffer.offer}
                  />
                )}
              </TextDraftValue>
            </div>
          )}
        </div>
      </div>,
    );
  }

  if (nav.level === "channel") {
    const channelJoined = joinedFor(nav.channel);
    const channelLocked = channelIsLocked(nav.channel);
    const channelAgent =
      nav.channel.kind === "agent" ? agentChatIdentity(nav.channel, settingsAgents) : null;
    const channelSettingsAgent = channelAgent
      ? settingsAgents.find((agent) => agent.id === nav.channel.agentId)
      : undefined;
    // An agent DM is one conversation, with threads. A group keeps its kind.
    const agentDm = nav.channel.kind === "agent";
    const groupType = agentDm ? "chat" : (nav.channel.type ?? "posts");
    const lane = laneOf(nav.channel.id);
    const setLane = (next: GroupLane) => selectGroupLane(nav.channel.id, next);
    const showLane = shownLane !== null;
    const postsRetry =
      lastRead?.id === nav.channel.id && !lastRead.ok ? (
        <RetryRow testId="chats-channel-retry" onRetry={retryRead.current}>
          dohc could not load this Group.
        </RetryRow>
      ) : null;
    // Only when the agent can't answer: what's wrong, and the fix. An agent
    // you run has no launch; it answers whenever it's connected. One with a
    // thread is off while dohc forwards nothing to it.
    const agentProblem =
      !agentDm || !props.agentSetup
        ? null
        : agentRemoved(nav.channel)
          ? {
              words: channelAgent?.label
                ? `The agent ${channelAgent.label} was removed.`
                : "This agent was removed.",
              action: "Agents",
            }
          : (channelSettingsAgent?.launch || channelSettingsAgent?.thread) &&
              !channelSettingsAgent.enabled
            ? {
                words: `The agent ${channelSettingsAgent.name} is off.`,
                action: "Turn on",
                off: true,
              }
            : null;
    const channelGrants = nav.channel.wireId ? (grantedByWire.get(nav.channel.wireId) ?? []) : [];
    // Sharing an owned channel needs the sharing surface up; a joined channel
    // is never re-shareable from here (only its owner manages members).
    // Over the cap, a new grant only deepens the state: the relay's create
    // path has no matching cap, so each one grows the lane dohc already
    // cannot list, and the granted rows are empty on an over-limit read so
    // the user cannot remove any to make room. A refusal has to leave a way
    // to retry or degrade; offering the one control that moves retry further
    // away is the opposite. Removal and paging belong to the lane-scoping
    // work, not here.
    const shareGrantsBlocked = grantedLaneIsOverLimit(shareReadFailure);
    const canShare =
      !inJoinedWorkspace &&
      nav.channel.kind !== "agent" &&
      channelShares !== null &&
      channelJoined === null &&
      !!nav.channel.wireId;
    const groupWireId = groupSettingsWireId(nav.channel);
    // The wide page carries the lane switch in the header. The panel can be
    // 240px, where the header's fixed controls already fill the row, so the
    // switch keeps its own row there.
    const laneTabs =
      groupType === "both" ? (
        <div
          className={
            variant === "page" ? "shrink-0" : "flex shrink-0 border-b border-line px-3 py-1.5"
          }
        >
          <div
            role="tablist"
            aria-label="Group lanes"
            className="flex rounded-lg border border-line bg-panel-2 p-0.5 dark:bg-bg"
          >
            {(
              [
                ["posts", "Posts"],
                ["chat", "Chat"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={lane === value}
                data-testid={`chats-group-lane-${value}`}
                onClick={() => setLane(value)}
                className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
                  lane === value
                    ? "border-transparent bg-bg text-ink shadow-sm dark:border-line/70 dark:bg-panel-2"
                    : "border-transparent text-muted hover:text-ink"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      ) : null;
    const top = (
      <>
        <ChatHeader
          label={channelAgent ? channelAgent.label : nav.channel.name}
          testId="chats-channel"
          titleMark={groupAccessMark(nav.channel, 14)}
          onBack={conversationSurface ? undefined : goBack}
          icon={
            channelAgent ? (
              <AgentMark presentation={channelAgent.presentation} name={channelAgent.label} />
            ) : (
              <Hash size={14} aria-hidden className="shrink-0 text-subtle" />
            )
          }
          afterTitle={variant === "page" ? laneTabs : undefined}
          description={
            nav.channel.purpose?.trim() ? (
              <span data-testid="chats-channel-purpose">{nav.channel.purpose}</span>
            ) : undefined
          }
          trailing={
            <>
              {nav.channel.kind === "agent" ? (
                <AgentPresenceHint
                  activity={channelSettingsAgent ? agentActivity(channelSettingsAgent.name) : null}
                  testId="chats-channel-agent-presence"
                />
              ) : null}
              {/* Presence is a live status region, so it stays beside the
                  members control rather than inside the button. */}
              <PresenceFaces
                others={nav.channel.kind === "agent" ? peoplePresence : presence.others}
              />
              {agentDm && props.onSetupAgent ? (
                <button
                  type="button"
                  data-testid="chats-agent-settings"
                  aria-label={`${channelAgent?.label ?? "Agent"} settings`}
                  title={`${channelAgent?.label ?? "Agent"} settings`}
                  onClick={() => props.onSetupAgent?.(nav.channel.agentId)}
                  className="grid size-7 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-ink"
                >
                  <Settings size={16} strokeWidth={1.9} aria-hidden />
                </button>
              ) : null}
              {groupWireId ? (
                <button
                  type="button"
                  data-testid="chats-group-settings"
                  aria-label="Group settings"
                  title="Group settings"
                  aria-haspopup="dialog"
                  aria-expanded={groupSettingsFor?.id === nav.channel.id}
                  onClick={() => setGroupSettingsFor(nav.channel)}
                  className="grid size-7 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-ink"
                >
                  <Settings size={16} strokeWidth={1.9} aria-hidden />
                </button>
              ) : null}
              {canShare ? (
                <button
                  type="button"
                  data-testid="chats-share-channel"
                  title={channelGrants.length > 0 ? "Members" : "Add people"}
                  aria-label={
                    channelGrants.length > 0
                      ? `${channelGrants.length} ${channelGrants.length === 1 ? "member" : "members"}`
                      : "Add people"
                  }
                  aria-haspopup="dialog"
                  aria-expanded={sharePanelOpen}
                  onClick={() => {
                    setSharePanelSession(sessionGeneration.current);
                    setSharePanelOpen(true);
                  }}
                  className="flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[12px] text-muted hover:bg-hover hover:text-ink"
                >
                  {channelGrants.length > 0 ? (
                    <span className="flex items-center -space-x-1.5">
                      {channelGrants.slice(0, 3).map((grant) => (
                        <ChatAvatar
                          presentation={neutralPresentation}
                          key={grant.shareId}
                          name={grant.recipientEmail ?? "?"}
                          kind="human"
                          size="strip"
                          className="ring-2 ring-panel"
                        />
                      ))}
                    </span>
                  ) : (
                    <UserPlus size={13} aria-hidden />
                  )}
                  {channelGrants.length > 0 ? channelGrants.length : "Add people"}
                </button>
              ) : null}
            </>
          }
        />
        {variant === "panel" ? laneTabs : null}
        {channelJoined !== null ? (
          <div
            data-testid="chats-joined-banner"
            className="flex shrink-0 items-center gap-1.5 border-b border-line bg-panel-2/40 px-3 py-1.5"
          >
            <ChatAvatar
              presentation={neutralPresentation}
              name={channelJoined.granterEmail ?? "?"}
              kind="human"
              size="strip"
            />
            <span className="min-w-0 flex-1 truncate text-[12px] text-muted">
              {joinedChannelLabel(channelJoined, ownerRemoved(channelJoined.shareId))}
            </span>
            <button
              type="button"
              data-testid="chats-leave-shared"
              onClick={() => void leaveShared(channelJoined.shareId)}
              className="h-5 shrink-0 cursor-pointer rounded border border-line px-1.5 text-[12px] text-muted hover:bg-hover hover:text-ink"
            >
              Leave
            </button>
          </div>
        ) : null}
        {archivedIds.has(nav.channel.id) && !(agentDm && agentRemoved(nav.channel)) ? (
          <ArchivedLine
            onUnarchive={() =>
              void setChatArchived(nav.channel.id, channelAgent?.label ?? nav.channel.name, false)
            }
          />
        ) : null}
        {canShare && sharePanelOpen ? (
          <ChatMembersDialog
            groupName={nav.channel.name}
            members={channelGrants}
            knownPeople={knownPeople}
            readFailure={shareReadFailure}
            blocked={shareGrantsBlocked}
            onAdd={(input) =>
              sharePanelSession === sessionGeneration.current
                ? submitShare(nav.channel.id, input)
                : Promise.resolve(false)
            }
            onRemove={(grant) =>
              void revokeShare(
                grant.shareId,
                grant.recipientEmail ?? "the invited person",
                nav.channel.name,
              )
            }
            onRetryRead={() => void refreshShares()}
            onClose={() => setSharePanelOpen(false)}
          />
        ) : null}
        {groupSettingsDialog}
      </>
    );
    return withCurrentTabReference(
      <div
        data-testid="chats-channel-view"
        data-variant={variant}
        data-group-type={groupType}
        className="flex min-h-0 flex-1 flex-col"
        onKeyDownCapture={onKeyDownCapture}
      >
        {showLane ? null : top}
        {showLane ? (
          <ChatLane
            workspaceId={workspaceId}
            channel={nav.channel}
            locked={channelLocked}
            lockedLine={
              channelJoined?.ended ? endedGroupNotice(channelJoined) : lockedLineFor(nav.channel)
            }
            mentionCandidates={mentionCandidates}
            fileCandidates={channelFiles}
            loadFileHeadings={loadFileHeadings}
            onAddFiles={addMessageFiles}
            onOpenPath={props.onOpenPath}
            onError={props.onError}
            onNotice={props.onNotice}
            onThreadRead={props.onThreadRead}
            onOpenAgentSettings={
              props.onSetupAgent
                ? () =>
                    props.onSetupAgent?.(
                      nav.channel.kind === "agent" ? nav.channel.agentId : undefined,
                    )
                : undefined
            }
            revision={props.threadRevision ?? 0}
            agentSetup={props.agentSetup}
            agents={settingsAgents}
            onAgentWaitsForTrust={props.onAgentWaitsForTrust}
            workspacePath={props.workspacePath}
            {...(nav.focusMessageId === undefined ? {} : { focusMessageId: nav.focusMessageId })}
            {...(nav.focusThreadId === undefined ? {} : { focusThreadId: nav.focusThreadId })}
            onFocusLanded={forgetFocusMessage}
            viewCache={viewCache}
            header={top}
            notice={
              agentProblem ? (
                <AgentProblemLine
                  words={agentProblem.words}
                  action={agentProblem.action}
                  off={"off" in agentProblem}
                  onAction={
                    props.onSetupAgent
                      ? () =>
                          props.onSetupAgent?.(
                            nav.channel.kind === "agent" ? nav.channel.agentId : undefined,
                          )
                      : undefined
                  }
                />
              ) : null
            }
            dispatchPaused={computerDispatchPaused}
            {...(agentDm
              ? {
                  agentName: channelAgent?.label ?? channelSettingsAgent?.name ?? "Your agent",
                  ...(channelAgent ? { agentPresentation: channelAgent.presentation } : {}),
                  draft: {
                    text: newThreadDraft,
                    poll: newThreadPoll,
                    onPollChange: (next) =>
                      setNewThreadPoll(next && { ...next, channelId: nav.channel.id }),
                  },
                }
              : conversationSurface
                ? {
                    draft: {
                      text: groupLaneText(nav.channel.id),
                      poll: groupLaneSlot?.channelId === nav.channel.id ? groupLaneSlot.poll : null,
                      onPollChange: setGroupLanePoll,
                    },
                  }
                : {})}
          />
        ) : (
          <>
            <PostFeedList
              key={`${workspaceId}:${nav.channel.id}`}
              testId="chats-feed-column"
              items={threadsLoading ? [] : channelThreads}
              itemKey={(thread) => thread.id}
              columnClassName="mx-auto w-full max-w-[640px]"
              bottomPadding={12}
              footer={channelThreads.length > 0 ? (postsRetry ?? undefined) : undefined}
              empty={
                threadsLoading ? (
                  <PendingState label="Loading…" className="pt-4" />
                ) : postsRetry ? (
                  <div className="flex flex-1 justify-center py-12">{postsRetry}</div>
                ) : (
                  <div className="flex flex-1 py-12">
                    <EmptyState
                      data-testid="chats-channel-empty"
                      picture={EMPTY_ART.posts}
                      title={agentDm ? "No posts." : `No posts in #${nav.channel.name} yet.`}
                    />
                  </div>
                )
              }
              renderItem={(thread) => {
                const post = feedPosts[thread.id] ?? NO_POST;
                const [openingMessage = null] = post.openingMessage
                  ? threadDelete.shown([post.openingMessage])
                  : [];
                const postPoll = postPolls.value?.[thread.id];
                // A preview covers its opening message only.
                const postView = reactions.view(thread.id, post.openingMessage?.id ?? "");
                const bookmark = bookmarkFor("thread", thread.id);
                const bookmarkKey = `thread:${thread.id}`;
                return (
                  <PostCard
                    key={thread.id}
                    thread={thread}
                    data={{ ...post, openingMessage, ...postView }}
                    reactionControls={{
                      reactions: postView.reactions,
                      viewerAuthorId: postView.viewerAuthorId,
                      onToggle: (input) =>
                        toggleFeedReaction(thread.id, postView.viewerAuthorId, input),
                      readOnly: channelLocked,
                    }}
                    onOpen={() =>
                      openConversation({ level: "thread", channel: nav.channel, thread })
                    }
                    poll={
                      postPoll ? (
                        <PollOptions
                          decision={postPoll}
                          testIdPrefix="chats-post"
                          {...(channelLocked
                            ? {}
                            : {
                                onChoose: (option: string) =>
                                  openConversation({
                                    level: "thread",
                                    channel: nav.channel,
                                    thread,
                                    answer: option,
                                  }),
                              })}
                        />
                      ) : undefined
                    }
                    bookmark={bookmark}
                    bookmarkBusy={bookmarkBusy.has(bookmarkKey)}
                    onToggleBookmark={
                      channelLocked
                        ? undefined
                        : (mode) =>
                            void toggleBookmark({
                              target: { kind: "thread", threadId: thread.id },
                              mode,
                            })
                    }
                    onOpenPath={props.onOpenPath}
                    onOpenBookmark={
                      bookmark && props.onOpenPath
                        ? () => props.onOpenPath?.(bookmark.destinationPath)
                        : undefined
                    }
                  />
                );
              }}
            />
            {channelLocked ? (
              <ComposerNotice
                testId="chats-readonly-note"
                className="mx-auto w-full max-w-[640px] px-5 pb-4 pt-3 sm:px-6"
              >
                {channelJoined?.ended
                  ? endedGroupNotice(channelJoined)
                  : lockedLineFor(nav.channel)}
              </ComposerNotice>
            ) : (
              <div className="mx-auto max-h-[60%] w-full max-w-[640px] shrink-0 overflow-y-auto px-2 pt-2">
                <PendingSendRows
                  show={groupRows(`posts:${nav.channel.id}`, nav.channel.id)}
                  testIdPrefix="chats-new-thread"
                  className="mx-3 mb-2"
                />
                <TextDraftValue draft={newThreadDraft}>
                  {(value) => (
                    <MentionComposer
                      inset="thread"
                      pinned
                      testIdPrefix="chats-new-thread"
                      composerId="chats-new-thread-composer"
                      value={value}
                      sending={false}
                      placeholder={`Post to #${nav.channel.name}`}
                      sendLabel="Start post"
                      candidates={mentionCandidates}
                      fileCandidates={channelFiles}
                      loadFileHeadings={loadFileHeadings}
                      onAddFiles={addMessageFiles}
                      onChange={setNewThreadBody}
                      poll={newThreadPoll}
                      onPollChange={(next) =>
                        setNewThreadPoll(next && { ...next, channelId: nav.channel.id })
                      }
                      onSend={startThread}
                      onRosterPick={agentOffer.onRosterPick}
                      rosterScope={agentOffer.scope}
                      agentOffer={agentOffer.offer}
                    />
                  )}
                </TextDraftValue>
              </div>
            )}
          </>
        )}
      </div>,
    );
  }

  if (conversationSurface) {
    return (
      <EmptyState data-testid="chats-page-empty" title="Choose a conversation in Chats.">
        {props.onOpenNavigator ? (
          <SecondaryButton onClick={props.onOpenNavigator}>Open Chats</SecondaryButton>
        ) : null}
      </EmptyState>
    );
  }

  function channelUnread(channel: ChatChannelRecord): number {
    if (chatReadHeld(readHolds, workspaceId, channel.id, readAt)) return 0;
    if (channel.kind === "channel" && props.joinedWorkspace?.ended) return 0;
    return settled?.unread.get(channel.id) ?? channel.unreadCount;
  }
  function groupRow(channel: ChatChannelRecord, archived: boolean) {
    const joined = joinedFor(channel);
    const grants = channel.wireId ? (grantedByWire.get(channel.wireId) ?? []) : [];
    const sharedLabel = joined
      ? joinedChannelLabel(joined, ownerRemoved(joined.shareId))
      : grants.length > 0
        ? `Shared with ${grants.length}`
        : null;
    const unreadCount = channelUnread(channel),
      unread = unreadCount > 0;
    return (
      <li key={channel.id}>
        <ShareRowMark shareId={groupShareId(channel)} report={reportRow} />
        <NavRow
          testId="chats-channel"
          data={{
            "data-channel-id": channel.id,
            "data-channel-slug": channel.slug,
            "data-thread-count": String(channel.threadCount),
            ...(archived ? { "data-archived": "true" } : {}),
          }}
          active={selectedChannelId === channel.id}
          unread={unread}
          muted={!unread}
          onClick={() => openConversation({ level: "channel", channel })}
          icon={<Hash size={15} strokeWidth={1.9} aria-hidden className="shrink-0 text-muted" />}
          label={channel.name}
          labelTestId="chats-channel-name"
          mark={groupAccessMark(channel)}
          {...menuFor({
            key: channel.id,
            label: channel.name,
            channelId: channel.id,
            channel,
            ...(joined ? { shareId: joined.shareId } : {}),
            target: {
              kind: "group",
              unread,
              archived,
              canAddPeople:
                !inJoinedWorkspace && channelShares !== null && joined === null && !!channel.wireId,
              canLeave: joined !== null,
              hasSettings: groupSettingsWireId(channel) !== null,
              hasFolder: !!channel.folderPath && folderIsLocal(channel),
            },
          })}
          trailing={
            <>
              {sharedLabel ? (
                <span
                  data-testid="chats-channel-shared"
                  title={sharedLabel}
                  className="grid shrink-0 place-items-center text-subtle"
                >
                  <Users size={12} aria-hidden />
                  <span className="sr-only">{sharedLabel}</span>
                </span>
              ) : null}
              {archived ? (
                <UnreadPill count={unreadCount} tone="quiet" testId="chats-channel-unread" />
              ) : unread ? (
                <>
                  <span aria-hidden className="size-[5px] shrink-0 rounded-full bg-ink" />
                  <span data-testid="chats-channel-unread" className="sr-only">
                    {unreadCount} unread
                  </span>
                </>
              ) : null}
            </>
          }
        />
      </li>
    );
  }

  function agentRow(channel: ChatChannelRecord, archived: boolean) {
    const agent = settingsAgents.find((candidate) => candidate.id === channel.agentId);
    const { label, presentation } = agentChatIdentity(channel, settingsAgents);
    const launch = agent?.enabled ? agent.launch : undefined;
    const removed = agentRemoved(channel);
    const unreadCount = channelUnread(channel);
    const unread = unreadCount > 0;
    // An agent you run has no launch and no state here; Settings shows whether it's listening.
    // One dohc starts, or forwards to, has a switch.
    const hasSwitch = agent?.launch !== undefined || agent?.thread !== undefined;
    const off = hasSwitch && !agent?.enabled;
    return (
      <NavRow
        key={channel.id}
        testId="chats-my-agent"
        data={{
          "data-channel-id": channel.id,
          ...(channel.agentId ? { "data-agent-id": channel.agentId } : {}),
          ...(archived ? { "data-archived": "true" } : {}),
        }}
        active={selectedChannelId === channel.id}
        unread={unread}
        muted={!unread}
        onClick={() => openConversation({ level: "channel", channel })}
        icon={<ChatAvatar presentation={presentation} name={label} kind="agent" size="strip" />}
        label={label}
        labelTestId="chats-my-agent-name"
        {...menuFor({
          key: channel.id,
          label,
          channelId: channel.id,
          ...(channel.agentId ? { agentId: channel.agentId } : {}),
          target: {
            kind: "agent",
            unread,
            archived,
            removed,
            enabled: agent && hasSwitch ? agent.enabled : null,
            canRemove: agent !== undefined,
          },
        })}
        trailing={
          <>
            {off && !archived ? (
              <span data-testid="chats-my-agent-state" className="shrink-0 text-[12px] text-muted">
                Off
              </span>
            ) : null}
            {archived ? null : (
              <AgentPresenceHint
                activity={agent ? agentActivity(agent.name) : null}
                program={launch ? runnerProgram(launchCommand(launch)) : null}
                testId="chats-my-agent-presence"
              />
            )}
            <UnreadPill
              count={unreadCount}
              tone={archived ? "quiet" : "ink"}
              testId="chats-my-agent-unread"
            />
          </>
        }
      />
    );
  }

  return (
    <div
      ref={viewRef}
      data-testid="chats-view"
      data-variant={variant}
      className="flex min-h-0 flex-1 flex-col"
      onKeyDownCapture={onKeyDownCapture}
    >
      <div className={`min-h-0 flex-1 overflow-y-auto ${pageColumn}`}>{renderDirectoryNav()}</div>
      {chatOverlays}
    </div>
  );
}

// Its own component, so a direct message list change re-renders this button
// and not the whole Chats view. People shows nothing while signed out.
function FeedNewMessage(props: { onNew: () => void }) {
  const status = useDirectConversations().state.status;
  if (status === "signed-out" || status === "loading") return null;
  return (
    <GhostButton size="toolbar" data-testid="chats-feed-new-message" onClick={props.onNew}>
      <MessageSquare size={14} aria-hidden />
      New message
    </GhostButton>
  );
}
