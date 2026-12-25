import { signalChatWrite } from "./chatWriteSignals";
import { SharedFileReadOnlyError, type RoomPushMode } from "@dohc/workspace-contracts/relay";
import type {
  ChatMessage,
  ChatReportedAgent,
  ChatThreadLane,
  LinkedChatStore,
} from "@dohc/workspace-contracts/engine";
import type { ChatWorkReport } from "@dohc/workspace-contracts/chat-work";
import {
  createActorIssuer,
  deriveLocalActor,
  serializeActorKey,
} from "@dohc/workspace-contracts/actor-identity";
import type { CloudCredentials } from "./cloudCredentialStore";
import type { RegistryEntry } from "./registryStore";
import { normalizeChatMessageBody } from "@dohc/workspace-contracts/chat-message-body";
import {
  agentIdForChannelWireId,
  GENERAL_CHANNEL_WIRE_ID,
} from "@dohc/security-contract/chat-wire-ids";
import { assertJoinedChannelWritable, joinedSharedChannelForWireId } from "./sharedChannels";
import { shareViewIsPresent } from "./shareViewMarker";
import { logUnlessClosedCopy } from "./shareViewRebuild";
import { recordedShareSelector } from "./shareViewRecords";
import { grantOf, type LinkedRoom } from "./linkedRoom";
import { isCanvasFolder } from "../canvasFolder";
import {
  joinedByAccount,
  shareViewTakesPosts,
  shareViewWriteLevel,
  shareViewWriteScopeOf,
  type ShareViewWritePlace,
} from "./shareWriteGate";
import { JOINED_BY_ANOTHER_ACCOUNT, MEMBERSHIP_ENDED } from "../ipc/joinedAccountWords";
import type { CommentBlockedBy } from "../ipc/bridgeContract";
import { CHAT_SESSION_HELD } from "../ipc/errorWords";
import { AutomationChatSessionWait } from "@dohc/automation-executor/automation-chat";
import { launchProfile, type ProfileTool } from "../agents/agentToolCatalog";
import type { Agent } from "../settings/userSettings";
import { chatFileLinkScope, hasChatFileLink, refuseChatFileLinks } from "./chatFileLinkScope";
import {
  agentOutOfRoom,
  agentRoomStanding,
  homeRoom,
  assertPrivateRoom,
  ROOM_UNCHECKED,
  roomChannel,
  roomOf,
  roomSharing,
  type Room,
  type RoomWorkspace,
} from "./room";
import type {
  AnswerOutcome,
  AnswerStages,
  Answered,
  AnswerWithStages,
  BatchAnswerOutcome,
  ChatMessageContent,
  ChatMessageIds,
  ChatWriteHost,
  TargetCheck,
} from "@dohc/workspace-operations/chat-writes";
import {
  assertSharedChannelMessageIdentity,
  chatRelayAuthorId,
  type ChatRelayIdentityStore,
  type ChatRelayIdentityTarget,
} from "./chatRelayIdentity";

// Admits renderer, CLI, and automation chat writes; DM setup derives its key
// the same way, from its captured session. The renderer always writes as the
// local person. The CLI, and MCP through it, names its
// actor, and its messages carry origin "cli" so no device dispatches an agent
// on them. The automation executor writes as an automation that ran for the
// local person, naming the automation and its chain depth. Identity is never
// the caller's: it comes from the registry and the signed-in session.
// `agentName` is the name an agent gave for itself, such as an MCP client's
// handshake name. The message shows it; without it the message is from
// "Agent". It is only a claim, so the message's key is the unnamed agent's.
// `agentId` names an agent you run, or the agent of a run dohc dispatched.
// An agent's write goes in a Room only while it takes part there, except
// in `ownRoom`, the Room whose own run writes.
// Main knows both; the message carries that agent's id and settings name.
// `reported` is what the agent said about itself: its MCP client's product
// and version, and the model it stated. It sits beside the author's name and
// never replaces it.
// A person's own message in the app wakes its DM's agent, each of their
// agents it names, except the agents they run, and the agent dohc starts that
// it answers.
export type ChatWriter =
  | { via: "renderer"; targetAgentId?: string; modelTool?: ProfileTool }
  | {
      via: "cli";
      actor: "human" | "agent";
      agentName?: string;
      agentId?: string;
      ownRoom?: Room;
      reported?: ChatReportedAgent;
    }
  // `local` marks a message that stays on this computer, such as a wake in
  // an agent's chat, so it never waits for a session.
  | { via: "automation"; automationId: string; name: string; depth: number; local?: true }
  // An app its person approved to message their agent, on their press. It
  // shows as the app and wakes only `agentId`, whatever its text names.
  | { via: "app"; name: string; agentId: string };
// A person or their agent: only they react.
export type PersonWriter = Exclude<ChatWriter, { via: "automation" } | { via: "app" }>;

export type ChatWriteStore = ChatRelayIdentityStore &
  Pick<
    LinkedChatStore,
    | "createThread"
    | "sendMessage"
    | "startChannelThread"
    | "resolveChatDecision"
    | "listReactions"
    | "setReaction"
    | "getMessage"
    | "listChannelThreads"
    | "getThread"
    | "listMessagesPage"
    | "listThreadDecisions"
    | "listChannels"
  >;

export interface CommentAdmission {
  canComment: boolean;
  blockedBy?: CommentBlockedBy;
}

export interface ChatWritePlace {
  workspaceId: string;
  store: ChatWriteStore;
}

type ChatWorkspace = Pick<
  RegistryEntry,
  "remote" | "pausedRemote" | "shareView" | "sharedChannels" | "shareRoster"
>;

// The target and session a write was admitted under. channelWireId is
// undefined until a joined channel makes the lookup necessary.
interface Admission {
  target: ChatRelayIdentityTarget;
  room?: Room;
  // The Room an agent writes in, and the agent's name.
  agentRoom?: { room: Room | undefined; name: string };
  channelWireId: string | null | undefined;
  // In a joined workspace, whether the target is in a Group or on a file. A
  // thread's place, a channel's kind and its wire id never change, so
  // admission decides it once. Its level can change, so commit reads it again.
  inReach: boolean;
  // A received canvas's Room, as its read-write chat grant admitted it.
  linkedRoom: LinkedRoom | null;
  place: TargetPlace;
  generation: number;
  stamp: string | null | undefined;
  authorUserId: string | undefined;
  actorCredentials: Pick<CloudCredentials, "serverUrl" | "userId"> | null;
  installationId: string;
}

const SESSION_CHANGED = "Your server session changed. Try again.";
const ROOM_READ_ONLY = "This Room is read-only for you now.";
const ROOM_ENDED = "This Room isn't open to you now.";
const ROOM_CHANGED = "This Room changed while you were posting. Try again.";
// How long a Room post waits to learn whether the Room is shared before it wakes an agent.
const ROOM_CHECK_BUDGET_MS = 15_000;

// Where a member writes in a joined workspace: a Group, or a file's thread,
// which takes the level at the path the file sits at when it is written.
type TargetPlace = { group: string } | { objectId: string } | null;

type ChatAttachments = NonNullable<Parameters<LinkedChatStore["sendMessage"]>[0]["attachments"]>;

export interface ChatSavedNotice {
  message: ChatMessage;
  // What the person should know of the saved post, such as an agent it didn't ask.
  notice?: string;
  failure?: unknown;
  resolveFailures?: readonly { messageId: string; failure: unknown }[];
}

interface ChatMessageInput {
  writer: ChatWriter;
  body: string;
  needsDecision?: boolean;
  options?: string[];
  optionDetails?: (string | null)[];
  // What an agent reports about its work. The engine refuses one from a person.
  work?: ChatWorkReport;
  // Runs between admission and the final check, so a slow file lookup cannot
  // carry a stale grant or session into the write.
  resolveAttachments(): Promise<ChatAttachments>;
  rememberAgentModel?(agentId: string): Promise<void>;
  // The automation executor names its message and the key a retry replays.
  messageId?: string;
  idempotencyKey?: string;
  sessionKey?: string | null;
  // Ends the write before its row when a run stops, pauses, or times out.
  signal?: AbortSignal;
  // Hears of the message once the store holds it, before the work that
  // follows the write, so a caller whose later step fails knows it saved.
  // An answer's `failure` or `resolveFailures` says why a question stays open.
  onSaved?(saved: ChatSavedNotice): void;
  // An answer's read of its question, run once the write is admitted.
  checkTargets?: TargetCheck;
}

// What a person's write through the shared commands is bound to. The
// commands name none of it.
export interface ChatHostBinding {
  writer: PersonWriter;
  sessionKey?: string | null;
  work?: ChatWorkReport;
  resolveAttachments?(): Promise<ChatAttachments>;
  rememberAgentModel?(agentId: string): Promise<void>;
  onSaved?(saved: ChatSavedNotice): void;
}

function bodyWithoutPresetChoices(body: string, presetChoices: readonly string[]): string {
  if (presetChoices.length === 0) return body;
  const remaining = new Map<string, number>();
  for (const choice of presetChoices) remaining.set(choice, (remaining.get(choice) ?? 0) + 1);
  const take = (key: string) => {
    const count = remaining.get(key) ?? 0;
    if (count <= 0) return false;
    remaining.set(key, count - 1);
    return true;
  };
  return body
    .split("\n")
    .filter((line) => {
      const numbered = /^\d+\.\s+(.+)$/u.exec(line)?.[1];
      if (numbered !== undefined && take(numbered)) return false;
      return !take(line);
    })
    .join("\n");
}

export function createChatWrites(dependencies: {
  findWorkspace(workspaceId: string): ChatWorkspace | null;
  // A home as its Rooms are checked, with what this computer knows of its shares now.
  roomHome(workspaceId: string): RoomWorkspace | null;
  // Lists the home's shares when what it last listed no longer holds, or
  // waits for a listing under way, before a Room post that may wake an agent.
  // Rejects once `signal` aborts.
  listRoomShares(workspaceId: string, signal: AbortSignal): Promise<{ kind: string } | void>;
  warmCredentials(): Promise<unknown>;
  currentCredentials(): CloudCredentials | null;
  // Changes whenever the credential cache sets, clears, or reloads a session.
  currentCredentialGeneration(): number;
  currentSessionKey(): string | null;
  sessionChanging(): boolean;
  localUserDisplayName(): string;
  agentDisplayName(agentId: string): Promise<string>;
  // The agents a person's message wakes, from its body, its DM's agent and
  // the agent it answers.
  readRoomAgents?(): Promise<Agent[]>;
  agentIdsToWake(
    body: string,
    dmAgentId: string | null,
    answeredAgentIds: readonly string[],
  ): Promise<string[]>;
  // The stable per-install id a signed-out reaction is authored under.
  localInstallationId(): string;
  projectChatBookmarks(workspaceId: string): void;
  queueCloudSync(workspaceId: string): void;
  syncSharedChannelsForChatTarget(
    workspaceId: string,
    target: ChatRelayIdentityTarget,
  ): Promise<unknown>;
  // Sends a joined workspace's own Group posts and file comments to the owner.
  pushShareViewChat(workspaceId: string): Promise<unknown>;
  // Pushes a received canvas's Room after this person posts, reacts or
  // answers there, or after the Room refuses a write, in the mode the engine
  // holds to (`RoomPushMode`).
  sendRoomPosts?(workspaceId: string, mode: RoomPushMode): Promise<unknown>;
  scanChatDispatch(workspaceId: string): Promise<unknown>;
  // Runs a write of several rows where no dispatch scan of the workspace
  // reads it half done.
  betweenDispatchScans<Result>(workspaceId: string, write: () => Promise<Result>): Promise<Result>;
  // Tells open windows the workspace's chats changed, for writes they did not make.
  notifyRenderer(workspaceId: string): void;
  // An agent's new message was saved here.
  agentPosted?(workspaceId: string, threadId: string, messageId: string): void;
  // Where a file sits now in a joined workspace's store, or null when it
  // sits nowhere. A file's thread takes the level at that path.
  currentPathOf(workspaceId: string, objectId: string): Promise<string | null>;
  // A received canvas's Room, as the relay states it now (`resolveLinkedRoom`).
  linkedRoomFor?(workspaceId: string): Promise<LinkedRoom | null>;
  // A post saved in a received canvas's Room, waiting for its send.
  roomPostQueued?(workspaceId: string, messageId: string, room: LinkedRoom): void;
}) {
  const {
    findWorkspace,
    warmCredentials,
    currentCredentials,
    currentCredentialGeneration,
    currentSessionKey,
    sessionChanging,
    localUserDisplayName,
    agentDisplayName,
    agentIdsToWake,
    localInstallationId,
    projectChatBookmarks,
    queueCloudSync,
    syncSharedChannelsForChatTarget,
    pushShareViewChat,
    scanChatDispatch,
    betweenDispatchScans,
    notifyRenderer,
    currentPathOf,
  } = dependencies;

  // A received share at Comment or Edit posts where the relay's append lane
  // admits it: a joined workspace in its Groups and on its files, a live path
  // share such as a received canvas on its files only. Each target then needs
  // its own level (`takesPostsAt`). View and a version share are read-only for
  // chat. The engine sets aside each post the relay refuses, with a Notice.
  function viewPosts(workspace: ChatWorkspace): boolean {
    const view = workspace.shareView;
    const pin = recordedShareSelector(view?.grantedSelector);
    // The levels alone: `check` refuses another account in its own words.
    const scope = shareViewWriteScopeOf(view, null);
    return !!view && pin?.versionId === null && scope !== null && shareViewTakesPosts(scope);
  }

  const isMembership = (workspaceId: string) =>
    recordedShareSelector(findWorkspace(workspaceId)?.shareView?.grantedSelector)
      ?.wholeWorkspace === true;

  function chatWorkspace(workspaceId: string, linkedRoom = false): ChatWorkspace {
    const workspace = findWorkspace(workspaceId);
    if (!workspace) throw new Error("This workspace is not open. Open it again.");
    if (shareViewIsPresent(workspace.shareView) && !viewPosts(workspace) && !linkedRoom) {
      const pin = recordedShareSelector(workspace.shareView?.grantedSelector);
      throw new SharedFileReadOnlyError(
        pin?.wholeWorkspace !== true
          ? "Chats are read-only in this shared view."
          : MEMBERSHIP_ENDED,
      );
    }
    return workspace;
  }

  // The admitted workspace for one write. In a joined workspace only a Group
  // or a file's thread takes it.
  function writableWorkspace(
    workspaceId: string,
    inReach: boolean,
    linkedRoom = false,
  ): ChatWorkspace {
    const workspace = chatWorkspace(workspaceId, linkedRoom);
    if (shareViewIsPresent(workspace.shareView) && !inReach) {
      throw new SharedFileReadOnlyError(
        isMembership(workspaceId)
          ? "In a joined workspace you can post in Groups and comment on files only."
          : "In a shared view you can comment on its files only.",
      );
    }
    return workspace;
  }

  // The place a target in a joined workspace is, if a member writes there: a
  // Group, which is an ordinary channel and never General, a direct message
  // or an agent's chat; or a file's thread.
  async function targetPlaceOf(
    place: ChatWritePlace,
    target: ChatRelayIdentityTarget,
    wire: string | null,
  ): Promise<TargetPlace> {
    if (wire === null) {
      if ("channelId" in target) return null;
      const { thread } = await place.store.getThread({
        workspaceId: place.workspaceId,
        threadId: target.threadId,
      });
      if (thread.linkedFile === undefined || thread.channelId !== undefined) return null;
      return { objectId: thread.linkedFile.objectId };
    }
    if (wire === GENERAL_CHANNEL_WIRE_ID || agentIdForChannelWireId(wire) !== null) return null;
    const channelId =
      "channelId" in target
        ? target.channelId
        : await place.store.findThreadChannelId({
            workspaceId: place.workspaceId,
            threadId: target.threadId,
          });
    if (!channelId) return null;
    const channels = await place.store.listChannels({ workspaceId: place.workspaceId });
    return channels.some((channel) => channel.id === channelId && channel.kind === "channel")
      ? { group: wire }
      : null;
  }

  // Where a place's level is read: the Group, or the path its file sits at now.
  // A path share takes no Group post, whatever its level: it sends only file
  // comments, and a received canvas's Room has its own share.
  async function levelPlaceOf(
    workspaceId: string,
    target: TargetPlace,
  ): Promise<ShareViewWritePlace | null> {
    if (target === null) return null;
    if ("group" in target) return isMembership(workspaceId) ? target : null;
    const path = await currentPathOf(workspaceId, target.objectId);
    return path === null ? null : { path };
  }

  // The level decides. A Group takes its rule's level, and a file's thread
  // the level at the file's current path, by the rule every gate asks
  // (`shareViewWriteLevel`). Synchronous, so a caller reads it in the same
  // block as its write.
  const takesPostsAt = (workspaceId: string, at: ShareViewWritePlace | null) =>
    at !== null && takesPosts(levelOf(workspaceId, at));

  const takesPosts = (level: string | null) => level === "comment" || level === "edit";
  const levelOf = (workspaceId: string, place: ShareViewWritePlace) => {
    const scope = shareViewWriteScopeOf(findWorkspace(workspaceId)?.shareView, null);
    return scope === null ? null : shareViewWriteLevel(scope, place);
  };

  function hasJoinedChannels(workspaceId: string): boolean {
    return (findWorkspace(workspaceId)?.sharedChannels?.length ?? 0) > 0;
  }

  // The target's channel wire id. It never changes for a thread or channel,
  // so one lookup serves every check of a write.
  async function lookUpWireId(place: ChatWritePlace, target: ChatRelayIdentityTarget) {
    const channelId =
      "channelId" in target
        ? target.channelId
        : await place.store.findThreadChannelId({
            workspaceId: place.workspaceId,
            threadId: target.threadId,
          });
    return channelId
      ? await place.store.getChannelWireId({ workspaceId: place.workspaceId, channelId })
      : null;
  }

  // The agent whose DM the target is in, or null. The write keeps the wire
  // id, so its final check needs no second lookup.
  async function dmAgentIdOf(place: ChatWritePlace, admission: Admission): Promise<string | null> {
    if (admission.channelWireId === undefined) {
      admission.channelWireId = await lookUpWireId(place, admission.target);
    }
    return admission.channelWireId === null
      ? null
      : agentIdForChannelWireId(admission.channelWireId);
  }

  // Refuses a file link the place's readers may not open. Only a write that
  // holds a link reads the channel.
  async function checkFileLinks(
    place: ChatWritePlace,
    admission: Admission,
    texts: readonly string[],
  ): Promise<void> {
    if (!hasChatFileLink(texts)) return;
    const { workspaceId, store } = place;
    const { target } = admission;
    const channelId =
      "channelId" in target
        ? target.channelId
        : await store.findThreadChannelId({ workspaceId, threadId: target.threadId });
    const channel = channelId
      ? ((await store.listChannels({ workspaceId })).find((entry) => entry.id === channelId) ??
        null)
      : null;
    const wireId =
      admission.channelWireId !== undefined
        ? admission.channelWireId
        : channel
          ? await store.getChannelWireId({ workspaceId, channelId: channel.id })
          : null;
    refuseChatFileLinks(
      chatFileLinkScope(chatWorkspace(workspaceId, admission.linkedRoom !== null), channel, wireId),
      texts,
    );
  }

  // Synchronous: it reads the registry and the session as they are now, and
  // returns the author the session resolves to. channelWireId undefined means
  // the workspace has no joined channels, which the caller decided in this
  // same synchronous block. The renderer disabling its composer is honesty,
  // not authorization.
  function check(
    place: ChatWritePlace,
    channelWireId: string | null | undefined,
    generation: number,
    inReach: boolean,
    stamp?: string | null,
    linkedRoom = false,
  ): string | undefined {
    if (stamp !== undefined && (sessionChanging() || currentSessionKey() !== stamp)) {
      throw Object.assign(new Error(SESSION_CHANGED), { code: CHAT_SESSION_HELD });
    }
    const workspace = writableWorkspace(place.workspaceId, inReach, linkedRoom);
    const joinedChannel =
      channelWireId === undefined
        ? null
        : joinedSharedChannelForWireId(workspace.sharedChannels, channelWireId);
    assertJoinedChannelWritable(joinedChannel);
    const credentials = currentCredentials();
    const authorUserId = chatRelayAuthorId(workspace, joinedChannel, credentials);
    // A joined shared channel requires the account that joined it. Elsewhere
    // a signed-out write stays local and omits the relay author.
    assertSharedChannelMessageIdentity({
      joinedChannel,
      credentials,
      authorUserId,
      resolvedAuthorUserId: authorUserId,
    });
    // A joined workspace's post reaches the owner only as the account that
    // joined. Without it the post would look sent and never leave.
    if (workspace.shareView && !joinedByAccount(workspace.shareView, credentials)) {
      throw new Error(JOINED_BY_ANOTHER_ACCOUNT);
    }
    if (currentCredentialGeneration() !== generation) throw new Error(SESSION_CHANGED);
    return authorUserId;
  }

  // The Room a received canvas's write goes to, while the relay says its
  // grant is read-write, or null for any other target. Only the Room's own
  // chats ask the relay: a chat thread in an ordinary chat channel. Asked on
  // every write, and again at commit.
  async function linkedRoomOf(
    place: ChatWritePlace,
    target: ChatRelayIdentityTarget,
    lane?: ChatThreadLane,
  ): Promise<LinkedRoom | null> {
    const { workspaceId, store } = place;
    const workspace = findWorkspace(workspaceId);
    const pin = recordedShareSelector(workspace?.shareView?.grantedSelector);
    // Only a received canvas comes with a Room, and a Room's threads are its chats.
    if (
      !dependencies.linkedRoomFor ||
      pin?.paths.length !== 1 ||
      !isCanvasFolder(pin.paths[0]!) ||
      ("channelId" in target && lane !== "chat")
    )
      return null;
    const channelId =
      "channelId" in target
        ? target.channelId
        : await store.findThreadChannelId({ workspaceId, threadId: target.threadId });
    const channel = channelId
      ? (await store.listChannels({ workspaceId })).find((entry) => entry.id === channelId)
      : undefined;
    if (
      !channel ||
      channel.kind !== "channel" ||
      channel.type !== "chat" ||
      ("threadId" in target &&
        (await store.getThread({ workspaceId, threadId: target.threadId })).thread.lane !== "chat")
    )
      return null;
    const wireId = await store.getChannelWireId({ workspaceId, channelId: channel.id });
    if (!wireId) return null;
    // Throws when the relay can't be reached to say.
    const room = await dependencies.linkedRoomFor(workspaceId);
    // A received canvas's chat channel is its Room's.
    if (room && room.channelWireId !== wireId) return null;
    assertRoomTakesPosts(workspaceId, room);
    return room!;
  }

  // A Room that ended or went read-only takes no post, and the person's older
  // unsent posts there are set aside for good.
  function assertRoomTakesPosts(workspaceId: string, room: LinkedRoom | null) {
    if (room?.access === "read-write") return;
    // The Room is another account's: its posts stay for that account to send.
    if (
      room === null &&
      shareViewWriteScopeOf(findWorkspace(workspaceId)?.shareView, currentCredentials())?.writer ===
        "other"
    )
      throw new SharedFileReadOnlyError(JOINED_BY_ANOTHER_ACCOUNT);
    void dependencies
      .sendRoomPosts?.(workspaceId, "setAsideOnly")
      ?.catch(logUnlessClosedCopy("[desktop] Room posts set aside:"));
    throw new SharedFileReadOnlyError(room ? ROOM_READ_ONLY : ROOM_ENDED);
  }

  // Asks the relay again just before the write: a Room that went read-only,
  // ended or was granted again since admission takes no post.
  async function assertLinkedRoomHolds(place: ChatWritePlace, admitted: LinkedRoom) {
    const room = (await dependencies.linkedRoomFor?.(place.workspaceId)) ?? null;
    assertRoomTakesPosts(place.workspaceId, room);
    if (grantOf(room!) !== grantOf(admitted)) throw new SharedFileReadOnlyError(ROOM_CHANGED);
  }

  // Refuses a received share's write that its level or its Room doesn't
  // take, then fixes the session the write runs under. A session replaced
  // while the target resolves refuses.
  async function admit(
    place: ChatWritePlace,
    target: ChatRelayIdentityTarget,
    stamp?: string | null,
    lane?: ChatThreadLane,
  ): Promise<Admission> {
    const linkedRoom = await linkedRoomOf(place, target, lane);
    const inRoom = linkedRoom !== null;
    const joinedWorkspace = shareViewIsPresent(chatWorkspace(place.workspaceId, inRoom).shareView);
    // A path share posts on its files' threads only, and in its own Room.
    if (joinedWorkspace && !inRoom && "channelId" in target && !isMembership(place.workspaceId)) {
      writableWorkspace(place.workspaceId, false);
    }
    await warmCredentials();
    const generation = currentCredentialGeneration();
    const channelWireId = linkedRoom
      ? linkedRoom.channelWireId
      : joinedWorkspace || hasJoinedChannels(place.workspaceId)
        ? await lookUpWireId(place, target)
        : undefined;
    const targetPlace =
      joinedWorkspace && !inRoom ? await targetPlaceOf(place, target, channelWireId ?? null) : null;
    const at = await levelPlaceOf(place.workspaceId, targetPlace);
    const inReach = inRoom || (joinedWorkspace && takesPostsAt(place.workspaceId, at));
    const authorUserId = check(place, channelWireId, generation, inReach, stamp, inRoom);
    const credentials = currentCredentials();
    const actorCredentials =
      credentials === null
        ? null
        : {
            serverUrl: credentials.serverUrl,
            userId: credentials.userId,
          };
    return {
      target,
      channelWireId,
      inReach,
      linkedRoom,
      place: targetPlace,
      generation,
      stamp,
      authorUserId,
      actorCredentials,
      installationId: localInstallationId(),
    };
  }

  // The final check and the store call run in one synchronous block, so no
  // other continuation can change the grant or the session between them.
  // `write` must call the store before it awaits anything. A channel joined
  // since admission needs the lookup admission skipped, so that runs first.
  // `expected` holds the author the session must still resolve to: the
  // admitted one unless the caller names another.
  async function commit<Result>(
    place: ChatWritePlace,
    admission: Admission,
    write: () => Promise<Result>,
    expected: { authorUserId?: string } = admission,
    signal?: AbortSignal,
  ): Promise<Result> {
    if (admission.channelWireId === undefined && hasJoinedChannels(place.workspaceId)) {
      admission.channelWireId = await lookUpWireId(place, admission.target);
    }
    if (admission.linkedRoom) await assertLinkedRoomHolds(place, admission.linkedRoom);
    // Where the file sits now. Its level is read below, with the check.
    const at = admission.inReach ? await levelPlaceOf(place.workspaceId, admission.place) : null;
    const inReach =
      admission.linkedRoom !== null || (admission.inReach && takesPostsAt(place.workspaceId, at));
    if (
      check(
        place,
        admission.channelWireId,
        admission.generation,
        inReach,
        admission.stamp,
        admission.linkedRoom !== null,
      ) !== expected.authorUserId
    ) {
      throw new Error(SESSION_CHANGED);
    }
    signal?.throwIfAborted();
    if (admission.room) assertPrivateRoom(dependencies.roomHome(place.workspaceId), admission.room);
    const agent = admission.agentRoom;
    if (agent) {
      const standing = agent.room
        ? agentRoomStanding(dependencies.roomHome(place.workspaceId), agent.room)
        : "unchecked";
      if (standing !== "open") throw new Error(agentOutOfRoom(agent.name, standing));
    }
    return write();
  }

  async function actorFor(writer: ChatWriter) {
    if (writer.via === "automation") {
      return {
        author: { kind: "automation" as const, displayName: writer.name },
        authorOwnerDisplayName: localUserDisplayName(),
        automation: { automationId: writer.automationId, chainDepth: writer.depth },
      };
    }
    if (writer.via === "app")
      return { author: { kind: "human" as const, displayName: writer.name } };
    return await personActorFor(writer);
  }

  // People and agents; only they react.
  async function personActorFor(writer: PersonWriter) {
    return writer.via === "cli" && writer.actor === "agent"
      ? {
          author: {
            kind: "agent" as const,
            displayName:
              writer.agentName ??
              (writer.agentId ? await agentDisplayName(writer.agentId) : "Agent"),
          },
          authorOwnerDisplayName: localUserDisplayName(),
          ...(writer.agentId ? { authorAgentId: writer.agentId } : {}),
          ...(writer.reported ? { authorReported: writer.reported } : {}),
        }
      : { author: { kind: "human" as const, displayName: localUserDisplayName() } };
  }

  // The agent a reply answers: the author of the message it replies under,
  // or the agent that started the post or file chat it is in. A Group's
  // running conversation has no starter. An agent id is a settings id, so only a
  // message this device wrote, which alone keeps its actor key, names one of
  // this person's agents; another person's agent may share the id.
  async function answeredAgentIdOf(
    place: ChatWritePlace,
    threadId: string,
    parentMessageId: string | undefined,
  ): Promise<string | null> {
    const { workspaceId, store } = place;
    // A thread or parent this cannot read is the write's own refusal to make,
    // and a reply it cannot place wakes no one rather than the wrong agent.
    try {
      if (parentMessageId) {
        const parent = await store.getMessage({ workspaceId, messageId: parentMessageId });
        if (parent?.authorAgentId && parent.authorActorKey !== undefined)
          return parent.authorAgentId;
      }
      const { thread } = await store.getThread({ workspaceId, threadId });
      if (thread.lane === "chat") return null;
      const [opening] = (await store.listMessagesPage({ workspaceId, threadId, limit: 1 }))
        .messages;
      return opening?.authorAgentId && opening.authorActorKey !== undefined
        ? opening.authorAgentId
        : null;
    } catch {
      return null;
    }
  }

  // The thread a message is posted in, with its channel.
  async function postedIn(
    place: ChatWritePlace,
    target: ChatRelayIdentityTarget,
    input: { lane?: ChatThreadLane },
  ) {
    const { store, workspaceId } = place;
    return "threadId" in target
      ? await store.getThread({ workspaceId, threadId: target.threadId })
      : {
          channel: (await store.listChannels({ workspaceId })).find(
            (entry) => entry.id === target.channelId,
          ),
          thread: input,
        };
  }

  // The Room a message is posted in, or null when its thread isn't one.
  async function roomAt(
    place: ChatWritePlace,
    admission: Admission,
    target: ChatRelayIdentityTarget,
    input: { lane?: ChatThreadLane },
  ): Promise<Room | null> {
    admission.channelWireId ??= await lookUpWireId(place, target);
    return roomOf(
      roomChannel(await postedIn(place, target, input)),
      admission.channelWireId ?? null,
    );
  }

  // The Room an agent writes in, other than its own run's, with its shares
  // listed as for a Room post. Its commit checks the agent takes part there.
  // A Room dohc can't place is one the agent takes no part in.
  async function agentRoomAt(
    place: ChatWritePlace,
    admission: Admission,
    target: ChatRelayIdentityTarget,
    writer: ChatWriter,
    input: { lane?: ChatThreadLane; signal?: AbortSignal } = {},
  ): Promise<{ room: Room | undefined } | undefined> {
    if (writer.via !== "cli" || writer.actor !== "agent") return undefined;
    // A received canvas's Room goes by the channel its grant names.
    admission.channelWireId ??= await lookUpWireId(place, target);
    const room = await homeRoom(
      dependencies.roomHome(place.workspaceId),
      await postedIn(place, target, input),
      () => admission.channelWireId,
    );
    if (room === null || (room && writer.ownRoom?.wireId === room.wireId)) return undefined;
    // A received canvas's Room is shared by its nature: no listing of this
    // home's shares says otherwise.
    if (room && !admission.linkedRoom) await roomChecked(place.workspaceId, input.signal);
    return { room };
  }

  // Lists the home's shares for a Room post, within one budget. False when
  // the budget runs out or the listing can't tell. The send's own stop ends the post.
  async function roomChecked(workspaceId: string, stop?: AbortSignal): Promise<boolean> {
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(), ROOM_CHECK_BUDGET_MS);
    try {
      const signal = stop ? AbortSignal.any([stop, budget.signal]) : budget.signal;
      return (await dependencies.listRoomShares(workspaceId, signal))?.kind !== "unknown";
    } catch (error) {
      stop?.throwIfAborted();
      if (budget.signal.aborted) return false;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  // Admits the message and does its async work. The caller commits the row.
  async function prepareMessage(
    place: ChatWritePlace,
    target: ChatRelayIdentityTarget,
    input: ChatMessageInput & { parentMessageId?: string; title?: string; lane?: ChatThreadLane },
  ) {
    const body = normalizeChatMessageBody(input.body);
    // Before admission, whose identity checks refuse a signed-out write to
    // a joined Group: an automation waits for a session there instead.
    if (input.writer.via === "automation" && !input.writer.local) {
      await warmCredentials();
      const workspace = findWorkspace(place.workspaceId);
      const synced =
        (workspace?.remote ?? workspace?.pausedRemote) !== undefined ||
        (workspace?.sharedChannels?.length ?? 0) > 0;
      if (synced && currentCredentials() === null) throw new AutomationChatSessionWait();
    }
    const admission = await admit(place, target, input.sessionKey, input.lane);
    const agentRoom = await agentRoomAt(place, admission, target, input.writer, input);
    const { authorUserId } = admission;
    // A synced workspace's automation waits for a session: without one its
    // message would stay on this computer and reach nobody.
    if (
      input.writer.via === "automation" &&
      !input.writer.local &&
      authorUserId === undefined &&
      (findWorkspace(place.workspaceId)?.remote ??
        findWorkspace(place.workspaceId)?.pausedRemote) !== undefined
    ) {
      throw new AutomationChatSessionWait();
    }
    const targets = await input.checkTargets?.();
    const userText = bodyWithoutPresetChoices(body, targets?.presetChoices ?? []);
    await checkFileLinks(place, admission, [
      userText,
      ...(input.options ?? []),
      ...(input.optionDetails ?? []).filter((detail) => detail !== null),
      ...(input.title ? [input.title] : []),
    ]);
    const actor = await actorFor(input.writer);
    if (agentRoom) admission.agentRoom = { ...agentRoom, name: actor.author.displayName };
    const dmAgentId = input.writer.via === "renderer" ? await dmAgentIdOf(place, admission) : null;
    const answered = new Set<string>();
    let room: Room | null = null;
    if (input.writer.via === "renderer" && "threadId" in target) {
      const parentAgent = await answeredAgentIdOf(place, target.threadId, input.parentMessageId);
      if (parentAgent) answered.add(parentAgent);
      // Room poll answers sit beside their questions, so there is no parent
      // to identify the asking agent. As for replies, trust only local authors.
      if (targets?.openPollIds.length) {
        room = await roomAt(place, admission, target, input);
        if (room) {
          for (const messageId of targets.openPollIds) {
            const question = await place.store
              .getMessage({
                workspaceId: place.workspaceId,
                messageId,
              })
              .catch(() => null);
            if (
              question?.threadId === target.threadId &&
              question.author.kind === "agent" &&
              question.authorActorKey !== undefined &&
              question.authorAgentId &&
              question.deletedAtMs === undefined
            )
              answered.add(question.authorAgentId);
          }
        }
      }
    }
    // A post in someone else's Room wakes no agent: only its owner starts theirs.
    const wakeAgentIds = admission.linkedRoom
      ? []
      : input.writer.via === "renderer"
        ? await agentIdsToWake(userText, dmAgentId, [...answered])
        : input.writer.via === "app"
          ? [input.writer.agentId]
          : [];
    const attachments = await input.resolveAttachments();
    const writer = input.writer;
    let picked = dmAgentId;
    if (wakeAgentIds.length > 0 || (writer.via === "renderer" && writer.targetAgentId))
      room ??= await roomAt(place, admission, target, input);
    else room = null;
    const unchecked = room !== null && !(await roomChecked(place.workspaceId, input.signal));
    // In a Room that anyone else may read, or whose sharing couldn't be
    // checked, a post wakes no agent.
    if (
      room &&
      (unchecked || roomSharing(dependencies.roomHome(place.workspaceId), room) !== "private")
    )
      wakeAgentIds.length = 0;
    if (room && wakeAgentIds.length > 0) admission.room = room;
    if (writer.via === "renderer" && writer.targetAgentId) {
      if (!room) throw new Error("Choose an agent in a room.");
      if (!unchecked) {
        assertPrivateRoom(dependencies.roomHome(place.workspaceId), room);
        admission.room = room;
      }
      const agent = (await dependencies.readRoomAgents?.())?.find(
        ({ id }) => id === writer.targetAgentId,
      );
      if (!agent?.enabled || !agent.launch)
        throw new Error("Choose an enabled local agent in this room.");
      if (writer.modelTool && launchProfile(agent.launch)?.tool !== writer.modelTool)
        throw new Error("The agent changed tools. Choose a model for its current tool.");
      picked = agent.id;
      if (!unchecked && !wakeAgentIds.includes(agent.id)) wakeAgentIds.push(agent.id);
    }
    // Mentions and replies can wake other agents. Only the intended agent gets the model.
    if (input.rememberAgentModel) {
      if (!picked) throw new Error("Choose a model in an agent chat.");
      await input.rememberAgentModel(picked);
    }
    const authorActorKey = deriveChatActorKey({
      credentials: admission.actorCredentials,
      installationId: admission.installationId,
      workspaceId: place.workspaceId,
      writer: input.writer,
      displayName: actor.author.displayName,
    });
    return {
      admission,
      notice: unchecked ? ROOM_UNCHECKED : undefined,
      fields: {
        authorActorKey,
        ...actor,
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(authorUserId ? { authorUserId } : {}),
        ...(input.writer.via === "cli" || input.writer.via === "app"
          ? { origin: input.writer.via }
          : {}),
        ...(wakeAgentIds.length > 0 ? { wakeAgentIds } : {}),
        body,
        ...(input.needsDecision ? { needsDecision: true } : {}),
        ...(input.options && input.options.length > 0 ? { options: input.options } : {}),
        ...(input.optionDetails && input.optionDetails.length > 0
          ? { optionDetails: input.optionDetails }
          : {}),
        ...(input.work ? { work: input.work } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      },
    };
  }

  function afterWrite(
    workspaceId: string,
    target: ChatRelayIdentityTarget,
    message: boolean,
    writer?: ChatWriter,
    inRoom = false,
  ) {
    // Nothing on screen asked for an automation's message, so the windows hear of it.
    if (writer?.via === "automation" || writer?.via === "app") notifyRenderer(workspaceId);
    if (message) {
      signalChatWrite(workspaceId);
      // A message can mark a live bookmark projection pending, and a person's
      // message can call an agent.
      projectChatBookmarks(workspaceId);
      void scanChatDispatch(workspaceId).catch(
        logUnlessClosedCopy("[desktop] chat dispatch scan:"),
      );
    }
    if (shareViewIsPresent(findWorkspace(workspaceId)?.shareView)) {
      // A write in a received canvas's Room sends that Room's posts alone.
      // Otherwise a failed send stays queued in the view's store, and the
      // next pull of the view sends it again.
      // The engine sends nothing for a reaction or an answer while an older
      // post is unsent: only a new post or Try again sends that.
      void (
        inRoom
          ? message
            ? dependencies.sendRoomPosts?.(workspaceId, "send")
            : dependencies.sendRoomPosts?.(workspaceId, "unlessPostsWait")
          : pushShareViewChat(workspaceId)
      )?.catch(logUnlessClosedCopy("[desktop] joined workspace chat push:"));
      return;
    }
    queueCloudSync(workspaceId);
    // Naming the target puts its joined channel in this pass instead of
    // leaving it to the rotation.
    void syncSharedChannelsForChatTarget(workspaceId, target).catch(
      logUnlessClosedCopy("[desktop] shared channel sync:"),
    );
  }

  // A file chat has no author and belongs to no channel, so only the shared
  // view gate applies. It links the file's stable object id, never the path.
  // A joined workspace sends it to the owner, so it needs the account that
  // joined, as a post does. A person's comment starts it untitled.
  async function createFileThread(
    place: ChatWritePlace,
    input: {
      title?: string;
      linkedFile(): Promise<{ objectId: string; pathHint: string }>;
    },
  ) {
    const joinedWorkspace = shareViewIsPresent(chatWorkspace(place.workspaceId).shareView);
    if (joinedWorkspace) await warmCredentials();
    const generation = currentCredentialGeneration();
    const admitted = () =>
      joinedWorkspace
        ? check(place, undefined, generation, true)
        : writableWorkspace(place.workspaceId, false);
    admitted();
    const linkedFile = await input.linkedFile();
    const at = joinedWorkspace
      ? await levelPlaceOf(place.workspaceId, { objectId: linkedFile.objectId })
      : null;
    // A joined workspace comments on a file where its path takes Comment or
    // Edit. That, the recheck and the store call share one synchronous block.
    if (joinedWorkspace && !takesPostsAt(place.workspaceId, at)) {
      throw new SharedFileReadOnlyError("Only people who can comment post here.");
    }
    admitted();
    const thread = await place.store.createThread({
      workspaceId: place.workspaceId,
      title: input.title,
      linkedFile,
    });
    afterWrite(place.workspaceId, { threadId: thread.id }, false);
    return thread;
  }

  async function replayedMessage(
    place: ChatWritePlace,
    input: ChatMessageInput,
    target: ChatRelayIdentityTarget,
  ) {
    // Only an automation replays, so a person's refusal stands as it was.
    if (input.writer.via !== "automation" || !input.messageId || !input.idempotencyKey) return null;
    chatWorkspace(place.workspaceId);
    const sent = await place.store
      .getMessage({ workspaceId: place.workspaceId, messageId: input.messageId })
      .catch(() => null);
    if (
      !sent ||
      sent.author.kind !== "automation" ||
      sent.automation?.automationId !== input.writer.automationId ||
      sent.body !== normalizeChatMessageBody(input.body)
    )
      return null;
    const where =
      "channelId" in target
        ? (await place.store
            .findThreadChannelId({ workspaceId: place.workspaceId, threadId: sent.threadId })
            .catch(() => null)) === target.channelId
        : sent.threadId === target.threadId;
    return where ? sent : null;
  }

  type ReplyInput = ChatMessageInput & { threadId: string; parentMessageId?: string };

  const byAgent = (writer: ChatWriter) => writer.via === "cli" && writer.actor === "agent";

  // A post saved in a received canvas's Room waits for its send.
  function queuedInRoom(place: ChatWritePlace, admission: Admission, messageId: string) {
    if (admission.linkedRoom)
      dependencies.roomPostQueued?.(place.workspaceId, messageId, admission.linkedRoom);
  }

  async function commitReply(
    place: ChatWritePlace,
    { admission, fields }: Awaited<ReturnType<typeof prepareMessage>>,
    input: ReplyInput,
  ) {
    const message = await commit(
      place,
      admission,
      () =>
        place.store.sendMessage({
          workspaceId: place.workspaceId,
          threadId: input.threadId,
          ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
          ...fields,
        }),
      admission,
      input.signal,
    );
    queuedInRoom(place, admission, message.id);
    if (byAgent(input.writer))
      dependencies.agentPosted?.(place.workspaceId, input.threadId, message.id);
    return message;
  }

  async function sendMessage(place: ChatWritePlace, input: ReplyInput) {
    const target = { threadId: input.threadId };
    let message;
    let notice: string | undefined;
    let inRoom = false;
    try {
      const prepared = await prepareMessage(place, target, input);
      notice = prepared.notice;
      inRoom = prepared.admission.linkedRoom !== null;
      message = await commitReply(place, prepared, input);
    } catch (error) {
      const sent = await replayedMessage(place, input, target);
      if (!sent) throw error;
      message = sent;
    }
    input.onSaved?.({ message, ...(notice ? { notice } : {}) });
    afterWrite(place.workspaceId, target, true, input.writer, inRoom);
    return message;
  }

  async function startThread(
    place: ChatWritePlace,
    input: ChatMessageInput & {
      channelId: string;
      lane?: ChatThreadLane;
      title?: string;
      // The thread a new post starts; a Group's chat lane keeps its running one.
      threadId?: string;
      // Desktop's own thread in an agent DM; see LinkedChatStore.startChannelThread.
      ownThread?: true;
    },
  ) {
    const target = { channelId: input.channelId };
    let started;
    let notice: string | undefined;
    let inRoom = false;
    try {
      const { admission, fields, ...prepared } = await prepareMessage(place, target, input);
      notice = prepared.notice;
      inRoom = admission.linkedRoom !== null;
      started = await commit(
        place,
        admission,
        () =>
          place.store.startChannelThread({
            workspaceId: place.workspaceId,
            channelId: input.channelId,
            ...(input.lane ? { lane: input.lane } : {}),
            ...(input.title ? { title: input.title } : {}),
            ...(input.threadId ? { threadId: input.threadId } : {}),
            ...(input.ownThread ? { ownThread: true } : {}),
            ...fields,
          }),
        admission,
        input.signal,
      );
      queuedInRoom(place, admission, started.message.id);
      if (byAgent(input.writer))
        dependencies.agentPosted?.(place.workspaceId, started.thread.id, started.message.id);
    } catch (error) {
      const sent = await replayedMessage(place, input, target);
      if (!sent) throw error;
      // The post saved, so the caller hears so before the lookup of its thread, which can fail.
      input.onSaved?.({ message: sent });
      const thread = (
        await place.store.listChannelThreads({
          workspaceId: place.workspaceId,
          channelId: input.channelId,
          ...(input.lane ? { lane: input.lane } : {}),
        })
      ).find((entry) => entry.thread.id === sent.threadId)?.thread;
      if (!thread) throw error;
      afterWrite(place.workspaceId, target, true, input.writer);
      return { thread, message: sent };
    }
    input.onSaved?.({ message: started.message, ...(notice ? { notice } : {}) });
    afterWrite(place.workspaceId, target, true, input.writer, inRoom);
    return started;
  }

  // "toggle", the CLI's convenience, removes the writer's reaction when one
  // exists and adds it otherwise, under the same admission as the row. A
  // reaction made signed out lives under the local id; once signed in,
  // removing it removes that alias too.
  async function setReaction(
    place: ChatWritePlace,
    input: {
      writer: PersonWriter;
      threadId: string;
      messageId: string;
      emoji: string;
      state: "added" | "removed" | "toggle";
      idempotencyKey?: string;
    },
  ) {
    const { workspaceId, store } = place;
    const target = { threadId: input.threadId };
    const localAuthorId = localInstallationId();
    const aliased = (authorUserId: string | undefined): authorUserId is string =>
      authorUserId !== undefined && authorUserId !== localAuthorId;
    const admission = await admit(place, target);
    const agentRoom = await agentRoomAt(place, admission, target, input.writer);
    const { authorUserId } = admission;
    const actor = await personActorFor(input.writer);
    if (agentRoom) admission.agentRoom = { ...agentRoom, name: actor.author.displayName };
    const agentId = "authorAgentId" in actor ? actor.authorAgentId : undefined;
    const author = { ...actor.author, ...(agentId ? { agentId } : {}) };
    const existing =
      input.state === "toggle" || (input.state === "removed" && aliased(authorUserId))
        ? await store.listReactions({ workspaceId, threadId: input.threadId })
        : [];
    const reacted = (authorId: string | undefined) =>
      existing.some(
        (reaction) =>
          reaction.messageId === input.messageId &&
          reaction.emoji === input.emoji &&
          reaction.author.authorId === authorId &&
          reaction.author.kind === author.kind &&
          reaction.author.agentId === agentId,
      );
    const hasLocalAlias = reacted(localAuthorId);
    const hasCurrent = authorUserId !== undefined && reacted(authorUserId);
    const state =
      input.state !== "toggle" ? input.state : hasLocalAlias || hasCurrent ? "removed" : "added";
    // Each row commits on its own, including the second row of an alias
    // removal, and each author's cell has its own key.
    const write = (authorId: string, replicationAuthorId?: string, idempotencyKey?: string) =>
      commit(place, admission, () =>
        store.setReaction({
          workspaceId,
          threadId: input.threadId,
          messageId: input.messageId,
          emoji: input.emoji,
          author: { authorId, ...author },
          ...(replicationAuthorId ? { replicationAuthorId } : {}),
          state,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        }),
      );
    let reaction: Awaited<ReturnType<typeof write>>;
    if (state === "removed" && aliased(authorUserId) && hasLocalAlias) {
      reaction = await write(
        localAuthorId,
        undefined,
        input.idempotencyKey && `${input.idempotencyKey}:local`,
      );
      if (hasCurrent) reaction = await write(authorUserId, authorUserId, input.idempotencyKey);
    } else {
      reaction = await write(authorUserId ?? localAuthorId, authorUserId, input.idempotencyKey);
    }
    afterWrite(workspaceId, target, false, undefined, admission.linkedRoom !== null);
    return reaction;
  }

  // A reply that answers one or more questions or polls, under one admission.
  // The reply and its resolutions land between dispatch scans, so no agent
  // reads the reply while its questions still look open.
  async function runAnswer<Outcome>(
    place: ChatWritePlace,
    input: ReplyInput,
    use: (stages: AnswerStages) => Promise<Outcome>,
    savedOf: (outcome: Outcome) => ChatSavedNotice,
  ): Promise<Outcome> {
    const target = { threadId: input.threadId };
    const prepared = await prepareMessage(place, target, input);
    const answered = await betweenDispatchScans(place.workspaceId, async () => {
      const outcome = await use({
        reply: () => commitReply(place, prepared, input),
        resolve: (command) =>
          commit(place, prepared.admission, () =>
            place.store.resolveChatDecision({
              workspaceId: place.workspaceId,
              ...command,
            }),
          ),
      });
      input.onSaved?.({
        ...savedOf(outcome),
        ...(prepared.notice ? { notice: prepared.notice } : {}),
      });
      return outcome;
    });
    afterWrite(
      place.workspaceId,
      target,
      true,
      input.writer,
      prepared.admission.linkedRoom !== null,
    );
    // The window that sent the answer shows it. The others, and a list of open
    // questions, hear of it here.
    if (input.writer.via === "renderer") notifyRenderer(place.workspaceId);
    return answered;
  }

  function answer(
    place: ChatWritePlace,
    input: ReplyInput,
    use: (stages: AnswerStages) => Promise<AnswerOutcome>,
  ) {
    return runAnswer(place, input, use, (outcome) =>
      outcome.state === "failed"
        ? { message: outcome.message, failure: outcome.failure }
        : { message: outcome.message },
    );
  }

  function answerMany(
    place: ChatWritePlace,
    input: ReplyInput,
    use: (stages: AnswerStages) => Promise<BatchAnswerOutcome>,
  ) {
    return runAnswer(place, input, use, (outcome) => {
      const resolveFailures = outcome.results
        .filter((entry) => entry.state === "failed")
        .map(({ messageId, failure }) => ({ messageId, failure }));
      return resolveFailures.length > 0
        ? { message: outcome.message, resolveFailures }
        : { message: outcome.message };
    });
  }

  // Answers a question with a reply that already saved, when the answer
  // failed after the reply landed. It posts nothing. The reply must be in the
  // question's thread, written from a window rather than the CLI, and carry
  // the key this session gives the writer, which only a reply this device
  // wrote for them keeps.
  async function answerWith(
    place: ChatWritePlace,
    input: {
      writer: PersonWriter;
      threadId: string;
      questionId: string;
      replyId: string;
    },
    use: (stages: AnswerWithStages) => Promise<Answered>,
  ) {
    const { workspaceId, store } = place;
    const target = { threadId: input.threadId };
    const admission = await admit(place, target);
    const reply = await store.getMessage({ workspaceId, messageId: input.replyId });
    const { author } = await personActorFor(input.writer);
    const authorActorKey = deriveChatActorKey({
      credentials: admission.actorCredentials,
      installationId: admission.installationId,
      workspaceId,
      writer: input.writer,
      displayName: author.displayName,
    });
    if (
      reply.threadId !== input.threadId ||
      reply.id === input.questionId ||
      reply.origin !== undefined ||
      authorActorKey === null ||
      reply.authorActorKey !== authorActorKey ||
      reply.authorUserId !== admission.authorUserId
    ) {
      throw new Error("Only your own reply in this thread can answer its question.");
    }
    const outcome = await use({
      reply,
      resolve: (command) =>
        commit(place, admission, () => store.resolveChatDecision({ workspaceId, ...command })),
    });
    // A question another reply answered changed nothing here.
    if (outcome.state === "resolved") {
      afterWrite(workspaceId, target, false, undefined, admission.linkedRoom !== null);
      // No new message reaches the other views, so they hear of the answer here.
      notifyRenderer(workspaceId);
    }
    return outcome;
  }

  // The shared commands' host for one place and one person or their agent.
  // It gives no findMessage: the engine refuses a missing parent or message,
  // and this store hides none from the person.
  function host(place: ChatWritePlace, bound: ChatHostBinding): ChatWriteHost {
    const message = (
      command: ChatMessageContent & ChatMessageIds,
      checkTargets?: TargetCheck,
    ): ChatMessageInput => ({
      writer: bound.writer,
      body: command.body,
      needsDecision: command.needsDecision,
      options: command.options,
      optionDetails: command.optionDetails,
      work: bound.work,
      rememberAgentModel: bound.rememberAgentModel,
      resolveAttachments: bound.resolveAttachments ?? (async () => []),
      messageId: command.messageId,
      idempotencyKey: command.idempotencyKey,
      sessionKey: bound.sessionKey,
      onSaved: bound.onSaved,
      checkTargets,
    });
    return {
      workspaceId: place.workspaceId,
      store: place.store,
      start: (command) =>
        startThread(place, {
          ...message(command),
          channelId: command.channelId,
          lane: command.lane,
          title: command.title,
          threadId: command.threadId,
        }),
      reply: (command) =>
        sendMessage(place, {
          ...message(command),
          threadId: command.threadId,
          parentMessageId: command.parentMessageId,
        }),
      answer: (command, checkTargets, use) =>
        answer(
          place,
          {
            ...message(command, checkTargets),
            threadId: command.threadId,
            parentMessageId: command.parentMessageId,
          },
          use,
        ),
      answerMany: (command, checkTargets, use) =>
        answerMany(
          place,
          {
            ...message(command, checkTargets),
            threadId: command.threadId,
            parentMessageId: command.parentMessageId,
          },
          use,
        ),
      answerWith: (command, use) => answerWith(place, { writer: bound.writer, ...command }, use),
      react: (command) => setReaction(place, { writer: bound.writer, ...command }),
    };
  }

  // Throws unless a message to this thread would be admitted now: the checks
  // a write makes, without writing.
  async function assertMayPost(place: ChatWritePlace, threadId: string): Promise<void> {
    await admit(place, { threadId });
  }

  // Whether a comment on this file would be admitted now: the checks
  // `createFileThread` makes, without writing. A reply and a ✅ on the file's
  // comments take the same level. When the level takes comments and only the
  // account stops them, it says which, so the person knows what to do.
  async function mayComment(place: ChatWritePlace, objectId: string): Promise<CommentAdmission> {
    try {
      const shareView = chatWorkspace(place.workspaceId).shareView;
      if (!shareViewIsPresent(shareView)) return { canComment: true };
      await warmCredentials();
      const generation = currentCredentialGeneration();
      const at = await levelPlaceOf(place.workspaceId, { objectId });
      const inReach = takesPostsAt(place.workspaceId, at);
      try {
        check(place, undefined, generation, inReach);
        return { canComment: true };
      } catch (error) {
        if (!inReach) return { canComment: false };
        const credentials = currentCredentials();
        if (credentials === null) return { canComment: false, blockedBy: "signed-out" };
        if (!joinedByAccount(shareView, credentials)) {
          return { canComment: false, blockedBy: "another-account" };
        }
        throw error;
      }
    } catch {
      return { canComment: false };
    }
  }

  // Whether this agent wrote a message on this computer, signed in as now or
  // before any sign-in. An unnamed agent's message names no agent, so it is no
  // agent's own.
  async function agentWrote(
    workspaceId: string,
    message: Pick<ChatMessage, "authorAgentId" | "authorActorKey">,
    agentId: string,
  ): Promise<boolean> {
    if (message.authorAgentId !== agentId || message.authorActorKey === undefined) return false;
    await warmCredentials();
    const credentials = currentCredentials();
    return [null, credentials].some(
      (signedIn) =>
        deriveChatActorKey({
          credentials: signedIn,
          installationId: localInstallationId(),
          workspaceId,
          writer: { via: "cli", actor: "agent", agentId },
          displayName: "",
        }) === message.authorActorKey,
    );
  }

  return {
    createFileThread,
    sendMessage,
    startThread,
    setReaction,
    assertMayPost,
    mayComment,
    host,
    roomChecked,
    agentWrote,
  };
}

// Use captured admission credentials, including for a DM's opening message.
export function deriveChatActorKey(input: {
  credentials: Pick<CloudCredentials, "serverUrl" | "userId"> | null;
  installationId: string;
  workspaceId: string;
  writer: ChatWriter;
  displayName: string;
}): string | null {
  try {
    return serializeActorKey(
      deriveLocalActor({
        identity: {
          installationId: input.installationId,
          account:
            input.credentials === null
              ? null
              : {
                  issuer: createActorIssuer(input.credentials.serverUrl),
                  userId: input.credentials.userId,
                },
        },
        workspaceId: input.workspaceId,
        author:
          input.writer.via === "automation"
            ? { kind: "automation", automationId: input.writer.automationId }
            : input.writer.via === "cli" && input.writer.actor === "agent"
              ? // Only an agent you run and a run dohc dispatched name their agent.
                // Any other agent is the unnamed agent, whatever name it gives.
                { kind: "agent", claimedName: input.writer.agentId }
              : { kind: "human" },
        displayName: input.displayName,
        origin: input.writer.via,
      }).key,
    );
  } catch {
    // A damaged signed-in issuer supplies no installation evidence.
    return null;
  }
}

export type ChatWrites = ReturnType<typeof createChatWrites>;
