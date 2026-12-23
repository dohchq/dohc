import { createHash } from "node:crypto";
import { encodeStateAsUpdate } from "yjs";
import type { AgentNotice } from "../notices/agentNotices";
import { duplicateWorkspaceFile } from "../workspaces/workspaceDuplicate";
import {
  createOperationHistory,
  readWorkspaceHistoryOperation,
  undoWorkspaceHistoryOperation,
} from "../workspaces/workspaceHistoryOperations";
import { CanvasBuildRefusal, type CanvasBuildCheck } from "../workspaces/room";
import { CliCommandError } from "./socketAdmission";
import type { CliBrowser } from "./browser";
import { writeWorkspaceFilesAs } from "../workspaces/workspaceFileWrites";
import {
  addInboxItem,
  archiveInboxItem,
  moveInboxItem,
  type WorkspaceInboxHost,
} from "../workspaces/workspaceInbox";
import { createGroup } from "../workspaces/groupCreate";
import { createFolder } from "../workspaces/workspaceFiles";
import {
  prepareDeleteWorkspacePathAs,
  prepareMoveWorkspacePathAs,
  type PathChangeOptions,
} from "../workspaces/workspaceFileMoves";
import { realpath } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import {
  SECRET_READ_DENIED_REASON,
  classifyEngineFilePathForRead,
} from "@dohc/security-contract/engine-path-floor";
import type {
  OwnerAppPublicationRequest,
  OwnerAppPublicationResult,
} from "@dohc/cli/app-publication";
import type { CliFileWrite, CliResultByVerb } from "@dohc/cli/protocol";
import {
  CHATS_METHOD,
  WORKSPACE_METHOD,
  decodeWorkspaceResult,
  decodeChatsResult,
  type HistoryCursor,
  type VersionedLiveAdapter,
} from "@dohc/workspace-engine-client";
import type { EngineDaemonLifecycle, EngineWorkspace } from "@dohc/workspace-engine-client/daemon";
import {
  CLI_REQUEST_DEADLINE_MS,
  type CliAutomationsPort,
  type CliButtonsPort,
  type CliRegistryWorkspace,
  type CliRunMessageLink,
  type CliServerHandle,
  type CliServerOptions,
  type CliOpenedWorkspace,
  type CliWorkspaceContext,
  type DeclaredReaders,
  type startCliServer as startCliServerImplementation,
} from "./cliServer";
import { mapNamed } from "@dohc/workspace-contracts/operation-declaration";
import type { DeclaredReadHandlers } from "../ipc/declaredReads";
import type { RegistryEntry } from "../workspaces/registryStore";
import { agentHandle } from "../settings/userSettings";
import type { DesktopLinkedChatStore } from "../workspaces/liveLinkedChatStore";
import type { LiveAgentDispatchStoreHandle } from "../agents/liveAgentDispatchStore";
import type { AgentRunSlot } from "../agents/activeAgentRun";
import {
  createOverDeletedFileWords,
  requirePublishedWrite,
  type WorkspaceEngineCapture,
} from "../workspaces/workspaceEngineCapture";
import type { LocalDatasetAgent } from "../workspaces/localDatasetHost";
import type {
  PhysicalWorkspace,
  WorkspaceAuthorityOperation,
} from "../workspaces/workspaceAuthorityOwner";
import type { LocalPersonAuthor } from "../workspaces/desktopRecordEdits";
import { captureRefusal } from "../workspaces/engineCaptureGate";
import type { AgentRunUndoActions, UndoAgentRunInput } from "../ipc/agentRunUndoActions";
import type { VersionDoor, WorkspaceVersionActions } from "../ipc/workspaceVersionActions";
import { resolveEngineFileTargets } from "../workspaces/resolveEngineFiles";
import { isCanvasFolder } from "../canvasFolder";
import { shareViewWriteLevel, type ShareViewWriteScope } from "../workspaces/shareWriteGate";
import { personalAppsAllowed, shareViewIsPresent } from "../workspaces/shareViewMarker";
import { recordedShareSelector, unjournalablePathMessages } from "../workspaces/shareViewRecords";
import { atSyncedHead } from "../workspaces/phoneAppSender";
import type { CloudSyncSnapshot } from "../workspaces/relaySyncEngine";
import { syncFailureWords } from "../workspaces/syncFailureWords";
import type { JoinedGroupInput } from "../workspaces/joinedGroupCreate";
import type { ReceivedRecordDraft } from "../workspaces/receivedShareRecordCreation";
import type { CreateCollectionRecordPayload } from "../ipc/bridgeContract";
import type { CreationPartial } from "@dohc/cli/creation";
import { assertOriginalWorkspace } from "../ipc/ownerRelayShareHandler";
import { createDescribeWorkReferencesHandler } from "../ipc/workLinksIpc";
import type {
  OwnerLiveDocumentsResult,
  OwnerLiveQuarantine,
  SaveOwnerLiveRecoveryCopyResult,
  StopOwnerLiveDocumentResult,
  SyncStatusResult,
} from "../ipc/bridgeContract";
import type { MoveWidgets } from "@dohc/workspace-contracts/canvas";
import type { ResumeOwnerLiveDocumentResult } from "@dohc/workspace-contracts/live-note";
import type { OwnerLiveStopAgain } from "../ipc/relaySharesIpc";
import type {
  DisconnectRelayShareLinkAgentResult,
  ListRelayShareLinkAgentsResult,
  ShareLinkAgentDisconnectInput,
  ShareLinkAgentsInput,
} from "@dohc/workspace-contracts/share-link-agents";
import {
  runCollectionRecordCreation,
  setCollectionRecordFields,
  type CollectionRecordEditContext,
} from "@dohc/automation-executor/collection-record-edits";
import type { ChatRelayIdentityTarget } from "../workspaces/chatRelayIdentity";
import type { ChatWrites } from "../workspaces/chatWrites";
import type {
  LiveDocumentEditOrigin,
  LiveDocumentSessions,
} from "../workspaces/engineYDocSessionIpc";
import { createDrawing, editDrawing } from "../workspaces/drawingEdit";
import { UNFINISHED_DOWNLOAD } from "../workspaces/unfinishedDownloadWords";
import { readWorkspaceText } from "../workspaces/workspaceAssets";
import {
  historyExcludesSubtree,
  historyPathAdmission,
  historyMomentPathsAdmitted,
  readWorkspaceEnginePolicy,
} from "../workspaces/workspaceEnginePolicyFile";
import { versionConflictForIpc } from "../ipc/engineHistoryIpc";
import { workspaceVersionForIpc } from "../ipc/workspaceVersionsIpc";
import type { DocumentProjection } from "../workspaces/documentProjection";
import { FRONTMATTER_REFUSAL, startsWithFrontmatter } from "@dohc/ydoc-projection";
import { lossyNoteRefusal, unreadNoteRefusal } from "@dohc/ydoc-projection/lossy-markdown";
import {
  UNNAMED_AGENT_ID,
  VersionedTextStoreError,
  type MomentWriteAuthor,
  type ChatChannelSummary,
  type VersionedTextMomentSummary,
} from "@dohc/workspace-contracts/engine";

// The engine reads at most this many accounts for one agent you run.
const MAX_AGENT_REQUESTERS = 64;

// A member's refusal says why: the membership ended, another account is
// signed in, or the level here, with the command that lists levels and roles.
const needsEdit = (action: string, view: ShareViewWriteScope, access: string | null) =>
  view.ended
    ? `${action} isn't possible here. Your membership ended.`
    : view.writer === "other"
      ? `${action} isn't possible here. This computer is signed in to a different account than the one the owner invited.`
      : `${action} needs Edit. ${access === null ? "You have no access here." : `You can ${access} here.`} Run dohc members list to see what you can do.`;

// The accounts this computer's person posts as in a workspace, as its
// registry entry records them: the owner account sync started with, or the
// account that opened a received copy, and each joined channel's account. A
// post with no account is theirs only in a workspace they own.
export function workspaceRequesters(
  workspace: Pick<RegistryEntry, "remote" | "pausedRemote" | "shareView" | "sharedChannels">,
): { requesters: string[]; unattributedCounts: boolean } {
  const own = workspace.shareView
    ? workspace.shareView.recipientUserId
    : (workspace.remote ?? workspace.pausedRemote)?.ownerUserId;
  const accounts = [
    own,
    ...(workspace.sharedChannels ?? []).map((channel) => channel.recipientUserId),
  ];
  return {
    requesters: [
      ...new Set(accounts.filter((account): account is string => Boolean(account))),
    ].slice(0, MAX_AGENT_REQUESTERS),
    unattributedCounts: !workspace.shareView,
  };
}

export function agentWriteAuthor(origin: LiveDocumentEditOrigin): MomentWriteAuthor {
  const { depth = 0, onBehalfOf, agentRunId } = origin.attribution;
  if (onBehalfOf === undefined) throw new Error("The agent write has no local person identity.");
  return {
    kind: "agent",
    agentId: origin.actorOriginId ?? UNNAMED_AGENT_ID,
    ...(origin.agentName !== undefined ? { agentName: origin.agentName } : {}),
    onBehalfOf,
    ...(agentRunId !== undefined ? { agentRunId } : {}),
    ...(depth > 0 ? { depth } : {}),
  };
}

// A canvas build refusal is the command's answer to the agent.
function refusedToAgent(error: unknown): never {
  throw error instanceof CanvasBuildRefusal ? new CliCommandError(error.message) : error;
}

// With no editor open, the file holds the document's settled text.
async function settledMarkdown(rootPath: string, path: string): Promise<string> {
  const read = await readWorkspaceText(rootPath, path);
  if (read.truncated) throw new Error(`${path} is too large to open as a live document.`);
  return read.text;
}

function canvasShareId({ shareView }: Pick<RegistryEntry, "shareView">) {
  const paths = recordedShareSelector(shareView?.grantedSelector)?.paths;
  return paths?.length === 1 && isCanvasFolder(paths[0]) ? shareView?.shareId : undefined;
}

interface DesktopCliServerDependencies<State> {
  saveReceivedFile?(
    operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
    file: CliFileWrite,
  ): Promise<CliResultByVerb["fileWrite"]>;
  receivedFiles?(
    operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
  ): Promise<{ paths: string[]; access: string }>;
  privateAsk?: CliServerOptions["privateAsk"];
  // May an agent build on a Room's canvas, for the canvas verbs (room.ts).
  canvasBuildCheck?: CanvasBuildCheck;
  receivedCanvas?(
    operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
  ): Promise<CliResultByVerb["canvasRead"]>;
  moveReceivedWidgets?(
    operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
    moves: MoveWidgets,
  ): Promise<boolean>;
  // Canvas web pages a Room's agent may use (cli/browser.ts).
  browser?(): CliBrowser | undefined;
  // Whether a canvas widget's app is open; undefined before the windows can say.
  appOpen?(workspaceId: string, widgetId: string): boolean | undefined;
  reads: DeclaredReadHandlers<WorkspaceAuthorityOperation<RegistryEntry, State>, never>;
  heldChanges: import("../workspaces/workspaceHeldChanges").WorkspaceHeldChanges;
  stopWorkspaceSync?(
    operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
    author?: import("@dohc/workspace-contracts/change-author").ChangeAuthor,
  ): Promise<import("@dohc/cli/protocol").CliResultByVerb["stopSync"]>;
  shareCopy?(
    operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
    input: import("@dohc/workspace-contracts/share-copy").ShareCopyInput,
  ): Promise<import("@dohc/workspace-contracts/share-copy").ShareCopyResult>;
  /** The Share dialog's Agents list and Disconnect for one link (shareLinkAgentActions.ts). */
  shareLinkAgents?: {
    list(
      operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
      input: ShareLinkAgentsInput,
    ): Promise<ListRelayShareLinkAgentsResult>;
    disconnect(
      operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
      input: ShareLinkAgentDisconnectInput,
    ): Promise<DisconnectRelayShareLinkAgentResult>;
  };
  /** Share a canvas, and change or end a share (canvasShareActions.ts). */
  canvasShares?: ReturnType<
    typeof import("../ipc/canvasShareActions").createCanvasShareActions<RegistryEntry>
  >;
  /** The Members page's actions (workspaceMembersActions.ts). */
  workspaceMembers?(
    operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
    request: import("@dohc/cli/members").MembersRequest,
    options?: { beforeSend?(): void },
  ): Promise<import("@dohc/cli/members").MembersResult>;
  /** Workspace apps and Member apps (memberAppsActions.ts). */
  memberApps?: Pick<
    ReturnType<
      typeof import("../ipc/memberAppsActions").createMemberAppsActions<
        RegistryEntry,
        WorkspaceAuthorityOperation<RegistryEntry, State>,
        unknown
      >
    >,
    "share" | "fork" | "promote" | "withdraw" | "sharing"
  >;
  /** Catches a live page, or a folder holding one, up with the server before an agent moves it. */
  recordShareMove?: PathChangeOptions["recordShareMove"];
  beforeMove?(workspaceId: string, storedSpelling: () => Promise<string>): Promise<void>;
  /** The desktop engine's refused live edits, and its Save recovery copy, Try again and Stop again for them. */
  ownerLiveRecovery?: {
    keptEdits(workspaceId: string): readonly OwnerLiveQuarantine[];
    pendingShare(workspaceId: string): readonly string[];
    pendingShareWhileOpen(workspaceId: string): readonly string[];
    /** With an incident, saves exactly that row's kept edits. */
    save(
      workspace: RegistryEntry,
      path: string,
      incident?: string,
    ): Promise<SaveOwnerLiveRecoveryCopyResult>;
    retry(workspace: RegistryEntry, objectId: string, incident: string): Promise<void>;
    /** The window's Stop of that row's document only, run while no editor holds the document where it is now. */
    stopAgain(
      operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
      kept: { path: string } & OwnerLiveStopAgain,
    ): Promise<StopOwnerLiveDocumentResult>;
  };
  /**
   * The Live documents dialog's list, Stop and Resume (createOwnerLiveDocumentActions), under the window's admission.
   * A Stop or Resume names its author, whom the CLI server knows: never the caller's claim.
   */
  ownerLiveDocuments?: {
    list(
      operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
      input: { retiredAfter?: string },
    ): Promise<OwnerLiveDocumentsResult>;
    stop(
      operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
      input: {
        path: string;
        objectId?: string;
        author: import("@dohc/workspace-contracts/change-author").ChangeAuthor;
      },
    ): Promise<StopOwnerLiveDocumentResult>;
    resume(
      operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
      input: {
        path: string;
        author: import("@dohc/workspace-contracts/change-author").ChangeAuthor;
      },
    ): Promise<ResumeOwnerLiveDocumentResult>;
  };
  access?(workspaceId: string): NonNullable<CliWorkspaceContext["access"]>;
  recordSuccess?: CliServerOptions["recordSuccess"];
  onToolInvoked?: CliServerOptions["onToolInvoked"];
  serverAccount?: CliServerOptions["serverAccount"];
  endedCopies?: CliServerOptions["endedCopies"];
  // Collections, app responses and app publication run in the operation the
  // call was admitted to.
  dataset?(
    operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
    request: import("@dohc/cli/dataset").CliDatasetRequest,
    agent: LocalDatasetAgent | null,
  ): Promise<import("@dohc/cli/dataset").DatasetResult>;
  // `author` is the agent a removal is, or undefined for the person.
  ownerAppResponses?(
    operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
    request: import("@dohc/cli/app-responses").OwnerAppResponsesRequest,
    author: MomentWriteAuthor | undefined,
  ): Promise<import("@dohc/cli/app-responses").OwnerAppResponsesResult>;
  ownerAppPublication?(
    operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
    request: OwnerAppPublicationRequest,
    agent: import("@dohc/security-contract/approval-provenance").ApprovalAgent | null,
    room?: import("./canvas").RoomBuild | { room: true },
  ): Promise<OwnerAppPublicationResult>;
  /** The executor calls the Automations panel makes, for one workspace. */
  automations(workspace: RegistryEntry): CliAutomationsPort;
  /** A window's press path, for one workspace. */
  buttons(workspace: RegistryEntry): CliButtonsPort;
  /** Shared Inbox host for one physical workspace operation. */
  inboxHostFor?(operation: WorkspaceAuthorityOperation<RegistryEntry, State>): WorkspaceInboxHost;
  findWorkspace(workspaceId: string): RegistryEntry | null;
  /** The agent you run with this id in this computer's settings, or null. */
  agentYouRun(agentId: string): Promise<{ name: string } | null>;
  // The SHA-256s of the secrets this agent you run proves itself with.
  agentSecretHashes: CliServerOptions["agentSecretHashes"];
  agentWaiting?: CliServerOptions["agentWaiting"];
  listWorkspaces(): RegistryEntry[];
  openWorkspaceActivity(workspace: RegistryEntry): Promise<unknown>;
  activity: {
    engineCaptureFor(
      workspaceId: string,
    ): Pick<
      WorkspaceEngineCapture,
      | "fileObjectIdForPath"
      | "filePathForObjectId"
      | "listMoments"
      | "readMoment"
      | "heldNoteChange"
      | "listKeptCopies"
      | "saveKeptCopy"
      | "keepOutsideChange"
      | "restoreProtectedCopy"
      | "discardProtectedCopy"
      | "listRetainedCopies"
      | "deleteRetainedCopies"
      | "listVersions"
      | "compareVersions"
      | "listOpenConflictsPage"
      | "writeAuthoredFile"
      | "changePathsAs"
    > | null;
    queueCloudSync(workspaceId: string): void;
    agentRunSlot(workspaceId: string): AgentRunSlot;
    ownRoomMessage: NonNullable<CliServerOptions["ownRoomMessage"]>;
    roomHome: NonNullable<CliServerOptions["roomHome"]>;
    relistRoom: NonNullable<CliServerOptions["relistRoom"]>;
    waitRoom: NonNullable<CliServerOptions["waitRoom"]>;
    agentRunWorkspace(runId: string): string | undefined;
    agentRunBySecret(runSecret: string): AgentRunSlot;
    getStatus(
      workspaceId: string,
    ): Pick<
      SyncStatusResult,
      | "state"
      | "pendingChangeCount"
      | "lastSyncedAtMs"
      | "conflictCount"
      | "collectionsWaitingForSync"
      | "updateRequired"
      | "syncPause"
      | "syncFailure"
    >;
    syncSnapshot(workspaceId: string): CloudSyncSnapshot | null;
  };
  linkedChatStoreFor(workspace: RegistryEntry): DesktopLinkedChatStore;
  // Whose account a person's CLI read of a thread journals under, resolved
  // by main from the registry and the signed-in account.
  accountReadOwner(
    workspace: RegistryEntry,
    store: DesktopLinkedChatStore,
    threadId: string,
  ): Promise<string | undefined>;
  currentDaemon(): Pick<EngineDaemonLifecycle, "requestWorkspace"> | null;
  agentDispatchStoreHandleFor(
    workspace: RegistryEntry,
  ): Pick<LiveAgentDispatchStoreHandle, "store">;
  // A share view's scope, or null for a workspace this computer owns. A
  // membership is a view of a whole workspace: a joined workspace.
  sharedViewOf(workspaceId: string): ShareViewWriteScope | null;
  memberRoleOf(workspaceId: string): "admin" | "member" | undefined;
  // A share view's History: what its share imported, from its own store.
  sharedViewHistory(
    workspace: PhysicalWorkspace<RegistryEntry>,
  ): Pick<WorkspaceEngineCapture, "listMoments" | "readMoment">;
  // An agent's new page in a joined workspace. The relay decides each one;
  // the role and folders only give a refusal its reason first.
  // New group in a joined workspace, through the relay (joinedGroupCreate).
  createJoinedGroup(
    workspace: RegistryEntry,
    store: DesktopLinkedChatStore,
    input: JoinedGroupInput,
    assertCurrent: () => void,
  ): Promise<ChatChannelSummary>;
  // The owner's new Group with a level: the relay creates it with its rule.
  createOwnedGroupWithLevel(
    workspace: RegistryEntry,
    store: DesktopLinkedChatStore,
    input: JoinedGroupInput,
    assertCurrent: () => void,
  ): Promise<ChatChannelSummary>;
  joinedPages: {
    // The role the relay last named, or undefined before it has.
    role(workspaceId: string): "admin" | "member" | undefined;
    folderHoldsFile(workspaceId: string, folder: string): Promise<boolean>;
    // The Explorer's New page in a share view. Returns the created path.
    create(workspace: RegistryEntry, path: string, markdown: string): Promise<string>;
  };
  // A joined workspace's Collection records, as its Collection page changes
  // them: New record through the share, and record text from the view.
  joinedRecords: {
    create(
      operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
      input: CreateCollectionRecordPayload,
    ): Promise<ReceivedRecordDraft | CreationPartial>;
    readText(workspaceId: string, path: string): Promise<{ text: string; truncated: boolean }>;
  };
  // A shared view's projection status, or undefined for any other workspace.
  shareProjection(workspace: RegistryEntry): Promise<SyncStatusResult["shareProjection"]>;
  withPhysicalWorkspaceOperation<Result>(
    workspaceId: string,
    work: (
      operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
    ) => Result | Promise<Result>,
  ): Promise<Result>;
  collectionEditContextFor(
    operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
    person: LocalPersonAuthor,
    signal: AbortSignal,
  ): Promise<CollectionRecordEditContext>;
  /** This computer's person, read when a write is requested. */
  localPerson(): Promise<LocalPersonAuthor>;
  /** History's undo of an agent's run, shared with the window. */
  agentRunUndo: Pick<AgentRunUndoActions<never>, "undo">;
  /** The version changes, shared with the window. */
  workspaceVersions: WorkspaceVersionActions;
  withEngineAdapter<Result>(
    workspace: EngineWorkspace,
    work: (adapter: VersionedLiveAdapter) => Promise<Result>,
  ): Promise<Result | null>;
  collectionsWaitingIfOpen?(workspace: RegistryEntry): Promise<boolean | null>;
  liveDocuments: LiveDocumentSessions;
  // The OS trash, and the editor sessions to tell when an agent deletes their file.
  trashItem(absolutePath: string): Promise<void>;
  markDeletedUnderPath(attachmentId: symbol, path: string): void;
  documentProjection: DocumentProjection;
  chatWrites: ChatWrites;
  startCliServer: typeof startCliServerImplementation;
  stateDir(): string;
  localUserDisplayName(): string;
  localPersonId(): string;
  notifyRenderer(input: { workspaceId: string; chatChanged?: true; paths?: string[] }): void;
  // The signed-in person's Notices rows that open in one workspace.
  notices(workspaceId: string): Promise<AgentNotice[]>;
  agentCommented?: CliServerOptions["agentCommented"];
  /** Whether an agent run is active in any workspace (main.ts). */
  anyAgentRun(): boolean;
  /** Whether a Room run or an automation-chained run is active in any workspace (main.ts). */
  anyRoomOrAutomationRun(): boolean;
  /** Whether your agent is answering a private question (main.ts). */
  anyPrivateQuestion(): boolean;
  /** Whether a Room's run is active in any workspace (main.ts). */
  anyRoomRun(): boolean;
  /** Settings' automation host and incoming webhooks, without a workspace lease (main.ts). */
  agentSetup?: CliServerOptions["agentSetup"];
  updates?: CliServerOptions["updates"];
  syncSharedChannelsForChatTarget(
    workspaceId: string,
    target?: ChatRelayIdentityTarget,
  ): Promise<unknown>;
  chatDispatchService: { scanWorkspace(workspaceId: string): Promise<unknown> } & NonNullable<
    CliServerOptions["chatRuns"]
  >;
  rememberPendingCliRunMessageLink(link: CliRunMessageLink, pending: boolean): void;
}

/**
 * An unfinished download may lack files, so an agent working there would take
 * them for missing. A joined copy the engine closed for its access refuses
 * every request, so the CLI says why instead of passing on the engine's
 * refusal code.
 */
function refuseUnreadyWorkspace(workspace: RegistryEntry): void {
  if (workspace.joinBootstrapPending) {
    throw new Error(`${UNFINISHED_DOWNLOAD} Run this again once the home opens.`);
  }
  const rebuild = workspace.shareView?.rebuild;
  if (!rebuild) return;
  if (workspace.shareView?.ended === true || rebuild.stopped?.reason === "ended") {
    throw new Error(
      "Your membership ended. This copy stays on this computer. Ask the owner to invite you again to keep working in it.",
    );
  }
  // A stopped update reopens only once someone chooses Try again.
  throw new Error(
    rebuild.stopped?.reason === "failed"
      ? "dohc stopped updating your access to this workspace. Open it in dohc, then choose Try again."
      : "dohc is updating your access to this workspace. Run this again once it opens in dohc.",
  );
}

export function createDesktopCliServer<State>(dependencies: DesktopCliServerDependencies<State>) {
  const {
    findWorkspace,
    listWorkspaces,
    openWorkspaceActivity,
    activity,
    linkedChatStoreFor,
    currentDaemon,
    agentDispatchStoreHandleFor,
    sharedViewOf,
    memberRoleOf,
    shareProjection,
    withPhysicalWorkspaceOperation,
    collectionEditContextFor,
    localPerson,
    withEngineAdapter,
    liveDocuments,
    documentProjection,
    chatWrites,
    startCliServer,
    stateDir,
    localUserDisplayName,
    localPersonId,
    notifyRenderer,
    syncSharedChannelsForChatTarget,
    chatDispatchService,
    rememberPendingCliRunMessageLink,
  } = dependencies;

  // A lossy note's file text, or null for any other file. The check runs in
  // the projection worker, which remembers it by the text's SHA-256. A file
  // that isn't there has nothing on disk to rewrite; the edit's own check
  // covers its session. Any other failed or partial read refuses.
  async function lossyNoteText(rootPath: string, path: string): Promise<string | null> {
    let read: Awaited<ReturnType<typeof readWorkspaceText>>;
    try {
      read = await readWorkspaceText(rootPath, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
      throw new Error(unreadNoteRefusal(path), { cause: error });
    }
    if (read.truncated) throw new Error(unreadNoteRefusal(path));
    const digest = createHash("sha256").update(read.text).digest("hex");
    return (await documentProjection.run({ kind: "lossy", markdown: read.text, digest }))
      ? read.text
      : null;
  }

  // Agent-facing `dohc chat`: the socket authenticates locally, then MAIN
  // resolves the registry workspace, and chat writes go through the same
  // chatWrites module renderer sends use. The client can claim only the
  // behavior-bearing human/agent kind; it never supplies the user id or
  // display identity.
  async function openCliWorkspace(
    requested: CliRegistryWorkspace,
    ask?: import("../agents/privateAsk").AskCaller,
  ): Promise<CliOpenedWorkspace> {
    const workspace = findWorkspace(requested.workspaceId);
    if (!workspace || resolve(workspace.rootPath) !== resolve(requested.rootPath)) {
      throw new Error("dohc: not inside a dohc workspace");
    }
    refuseUnreadyWorkspace(workspace);
    await openWorkspaceActivity(workspace);
    // A share view has no capture. Its files resolve through the view's own
    // engine session, and its History is what its share imported.
    const shareView = sharedViewOf(workspace.workspaceId) !== null;
    const capture = shareView ? null : activity.engineCaptureFor(workspace.workspaceId);
    if (!capture && !shareView) {
      throw new Error(captureRefusal("Chats"));
    }
    const resolveViewFile = async (target: { path: string } | { objectId: string }) => {
      const [found] =
        (await withEngineAdapter(
          workspace,
          async (adapter) =>
            await resolveEngineFileTargets(adapter, workspace.workspaceId, [target]),
        )) ?? [];
      return found?.status === "found" ? found : null;
    };
    const store = linkedChatStoreFor(workspace);
    const daemon = currentDaemon();
    if (!daemon) throw new Error("The workspace engine is not running.");
    // The CLI's collection writes ride the desktop's one collection write
    // seam, resolved per write under the physical workspace's authority, so a
    // retired-and-reattached workspace refuses instead of falling through to
    // its successor. A write ends with the CLI request that asked for it. Its
    // person is read when the request arrives, before it waits for the workspace.
    const cliCollectionEdit = async <T>(
      work: (context: CollectionRecordEditContext) => Promise<T>,
    ): Promise<T> => {
      const person = await localPerson();
      return await withPhysicalWorkspaceOperation(
        workspace.workspaceId,
        async (operation) =>
          await work(
            await collectionEditContextFor(
              operation,
              person,
              AbortSignal.any([operation.signal, AbortSignal.timeout(CLI_REQUEST_DEADLINE_MS)]),
            ),
          ),
      );
    };
    // A joined workspace's record changes through its live session on the
    // server, the one a member's cell edit opens, and is done once the server
    // holds it. Its text is read from the view.
    const joinedRecordContext = (): CollectionRecordEditContext => ({
      openRecord: async (path) => {
        const provider = await liveDocuments.openSharedDocument(workspace.workspaceId, path);
        return {
          applyDecidedLocalUpdate: (decide, onArmed, options) =>
            provider.applyDecidedLocalUpdate(decide, onArmed, options),
          settleNow: async () => {
            if (!provider.savedToHost) throw new Error(`${path} cannot take an edit from here.`);
            await provider.savedToHost();
          },
          close: async () => {
            await provider.close();
          },
        };
      },
      createFile: async () => {
        throw new Error("A joined workspace adds records through the share.");
      },
      readText: (path) => dependencies.joinedRecords.readText(workspace.workspaceId, path),
      withAdapter: async () => null,
      onRecordsChanged: () => () => undefined,
      signal: AbortSignal.timeout(CLI_REQUEST_DEADLINE_MS),
    });
    const publicationAttachment = await withPhysicalWorkspaceOperation(
      workspace.workspaceId,
      (operation) => {
        if (resolve(operation.workspace.rootPath) !== resolve(workspace.rootPath))
          throw new Error("This workspace changed while this ran. Try again.");
        return operation.signal;
      },
    );
    // Each step of an agent's call runs in a workspace operation on the
    // attachment the call was admitted to. A workspace closed and opened again
    // since then refuses the step.
    const withAttachment = <Result>(
      work: (
        operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
      ) => Result | Promise<Result>,
    ) =>
      withPhysicalWorkspaceOperation(workspace.workspaceId, (operation) => {
        if (operation.signal !== publicationAttachment || publicationAttachment.aborted)
          throw new Error("This workspace changed while this ran. Try again.");
        if (ask) {
          ask.assertCurrent();
          return work({
            ...operation,
            signal: AbortSignal.any([operation.signal, ask.signal]),
            assertCurrent() {
              operation.assertCurrent();
              ask.assertCurrent();
            },
          });
        }
        return work(operation);
      });
    const attached =
      <Input, Result>(
        action: (
          operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
          input: Input,
        ) => Promise<Result>,
      ) =>
      (input: Input) =>
        withAttachment((operation) => action(operation, input));
    const shareId = canvasShareId(workspace);
    if (shareId !== requested.canvasShareId) throw new Error("Reopen this shared canvas.");
    const receivedFiles = () =>
      withAttachment(async (operation) => {
        if (!dependencies.receivedFiles || canvasShareId(operation.workspace) !== shareId)
          throw new Error("Reopen this shared canvas.");
        return dependencies.receivedFiles(operation);
      });
    const versions = dependencies.workspaceVersions;
    // A version change as an agent asks for it, on this workspace while it stays attached.
    const asAgent = <Input, Result>(
      change: (
        operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
        input: Input,
        door: VersionDoor,
      ) => Promise<Result>,
    ) => attached((operation, input: Input) => change(operation, input, "agent"));
    const writeNewFile = (
      path: string,
      text: string,
      origin: LiveDocumentEditOrigin,
      noun: "documents" | "drawings",
    ) =>
      withPhysicalWorkspaceOperation(workspace.workspaceId, async (operation) => {
        operation.assertCurrent();
        if (sharedViewOf(workspace.workspaceId)) {
          throw new Error(`A shared view cannot create ${noun}.`);
        }
        const current = activity.engineCaptureFor(workspace.workspaceId);
        if (!current)
          throw new Error(
            `dohc could not start the engine for this workspace, so it cannot create ${noun}. Restart dohc to try again.`,
          );
        const absolute = join(operation.workspace.rootPath, path);
        try {
          requirePublishedWrite(
            path,
            await current.writeAuthoredFile(absolute, text, agentWriteAuthor(origin), {
              createOnly: true,
              beforeWrite: async (resolved) => {
                const root = await realpath(operation.workspace.rootPath);
                const real = relative(root, resolved).split(sep).join("/");
                if (classifyEngineFilePathForRead(real, process.platform).kind === "secret")
                  throw new Error(SECRET_READ_DENIED_REASON);
              },
            }),
          );
        } catch (error) {
          if (error instanceof VersionedTextStoreError && error.code === "target-path-exists") {
            throw new Error(
              (await createOverDeletedFileWords(absolute, path)) ??
                `${path} already exists. Edit it instead.`,
              { cause: error },
            );
          }
          throw error;
        }
      });
    // A move or delete holds the workspace operation fileWrite holds.
    const withPathChange = async <Result>(
      requestId: string,
      work: (
        operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
        options: PathChangeOptions,
      ) => Promise<() => Promise<Result>>,
    ) => {
      const finish = await withAttachment(async (operation) => {
        if (sharedViewOf(workspace.workspaceId))
          throw new Error("This workspace is read-only. Write in the owning workspace.");
        const current = activity.engineCaptureFor(workspace.workspaceId);
        if (!current)
          throw new Error(
            "dohc could not start the engine for this workspace. Restart dohc to try again.",
          );
        const attachmentId = operation.workspace.attachmentId;
        return work(operation, {
          capture: current,
          requestId,
          trashItem: dependencies.trashItem,
          ...(dependencies.beforeMove
            ? {
                beforeMove: (storedSpelling: () => Promise<string>) =>
                  dependencies.beforeMove!(workspace.workspaceId, storedSpelling),
              }
            : {}),
          recordShareMove: dependencies.recordShareMove,
          linkRewrites: {
            workspaceId: workspace.workspaceId,
            signal: operation.signal,
            history: {
              rewriteHistoryLinks: (input) => operationHistory.rewriteHistoryLinks!(input),
            },
          },
          markDeleted: (path) => dependencies.markDeletedUnderPath(attachmentId, path),
        });
      });
      return finish();
    };
    // Save recovery copy, Try again and Stop again, and Live documents' list,
    // Stop and Resume, under the admission the window's IPC uses: this
    // attachment and the original workspace. Kept edits come from main's own
    // record, found by path. The caller names nothing else.
    const ownerLiveRecovery = dependencies.ownerLiveRecovery;
    const ownerLiveDocuments = dependencies.ownerLiveDocuments;
    const withOwnerLiveRecovery = <Result>(
      work: (operation: WorkspaceAuthorityOperation<RegistryEntry, State>) => Promise<Result>,
    ) =>
      withAttachment(async (operation) => {
        assertOriginalWorkspace(operation.workspace);
        const result = await work(operation);
        operation.assertCurrent();
        return result;
      });
    const keptEditsAt = (workspaceId: string, path: string, incident: string) => {
      const kept = ownerLiveRecovery
        ?.keptEdits(workspaceId)
        .find((row) => row.path === path && row.incident === incident);
      if (!kept)
        throw new Error(`dohc has no kept edits for ${path}. List kept edits again to check it.`);
      return kept;
    };
    const operationHistory = createOperationHistory((work) => withEngineAdapter(workspace, work));
    return {
      signal: publicationAttachment,
      workspaceId: workspace.workspaceId,
      historyOperation: (input) =>
        withAttachment((operation) =>
          readWorkspaceHistoryOperation(operation, input, operationHistory, { agent: true }),
        ),
      historyUndo: (input, origin) =>
        withAttachment((operation) =>
          undoWorkspaceHistoryOperation(operation, input, agentWriteAuthor(origin), {
            history: operationHistory,
            agent: true,
          }),
        ),
      ...(dependencies.stopWorkspaceSync
        ? {
            stopSync: (author) =>
              withAttachment((operation) => dependencies.stopWorkspaceSync!(operation, author)),
          }
        : {}),
      ...(dependencies.shareCopy
        ? {
            shareCopy: (input: import("@dohc/workspace-contracts/share-copy").ShareCopyInput) =>
              withAttachment((operation) => dependencies.shareCopy!(operation, input)),
          }
        : {}),
      ...(dependencies.shareLinkAgents
        ? {
            shareLinkAgents: {
              list: (input: ShareLinkAgentsInput) =>
                withAttachment((operation) => dependencies.shareLinkAgents!.list(operation, input)),
              disconnect: (input: ShareLinkAgentDisconnectInput) =>
                withAttachment((operation) =>
                  dependencies.shareLinkAgents!.disconnect(operation, input),
                ),
            },
          }
        : {}),
      ...(dependencies.canvasShares
        ? {
            canvasShares: {
              create: attached(dependencies.canvasShares.create),
              setLevel: attached(dependencies.canvasShares.setLevel),
              end: attached(dependencies.canvasShares.end),
            },
          }
        : {}),
      ...(dependencies.workspaceMembers
        ? {
            members: (
              request: import("@dohc/cli/members").AgentMembersRequest,
              options?: { beforeSend?(): void },
            ) =>
              withAttachment((operation) =>
                dependencies.workspaceMembers!(operation, request, options),
              ),
          }
        : {}),
      ...(dependencies.memberApps
        ? {
            memberApps: {
              share: attached(dependencies.memberApps.share),
              fork: attached(dependencies.memberApps.fork),
              promote: attached(dependencies.memberApps.promote),
              withdraw: attached(dependencies.memberApps.withdraw),
              sharing: attached(dependencies.memberApps.sharing),
            },
          }
        : {}),
      ...(dependencies.access ? { access: dependencies.access(workspace.workspaceId) } : {}),
      ...(dependencies.dataset
        ? {
            dataset: (
              request: import("@dohc/cli/dataset").CliDatasetRequest,
              agent: LocalDatasetAgent | null,
            ) =>
              withAttachment(async (operation) => {
                if (request.workspaceId !== workspace.workspaceId)
                  throw new Error("This workspace changed while this ran. Try again.");
                if (request.action === "prepareRecovery" && !request.sourcePath)
                  throw new Error("Collection recovery requires an explicit sourcePath.");
                const result = await dependencies.dataset!(operation, request, agent);
                if (!ask || result.kind !== "description") return result;
                ask.assertCurrent();
                return { kind: result.kind, dataset: ask.project(result.dataset) };
              }),
          }
        : {}),
      ...(dependencies.ownerAppResponses
        ? {
            ownerAppResponses: (
              request: import("@dohc/cli/app-responses").OwnerAppResponsesRequest,
              origin: LiveDocumentEditOrigin | null,
            ) =>
              withAttachment((operation) => {
                if (request.workspaceId !== workspace.workspaceId)
                  throw new Error("This workspace changed while this ran. Try again.");
                return dependencies.ownerAppResponses!(
                  operation,
                  request,
                  origin ? agentWriteAuthor(origin) : undefined,
                );
              }),
          }
        : {}),
      ...(dependencies.ownerAppPublication
        ? {
            appPublication: (
              request: OwnerAppPublicationRequest,
              agent:
                | import("@dohc/security-contract/approval-provenance").ApprovalAgent
                | null = null,
              room?: import("./canvas").RoomBuild | { room: true },
            ) =>
              withAttachment((operation) => {
                if (request.workspaceId !== workspace.workspaceId)
                  throw new Error("This workspace changed while this ran. Try again.");
                return dependencies.ownerAppPublication!(operation, request, agent, room);
              }),
          }
        : {}),
      rootPath: workspace.rootPath,
      automations: dependencies.automations(workspace),
      buttons: dependencies.buttons(workspace),
      store,
      accountReadOwner: (threadId) => dependencies.accountReadOwner(workspace, store, threadId),
      dispatchStore: agentDispatchStoreHandleFor(workspace).store,
      readOnly: Boolean(sharedViewOf(workspace.workspaceId)),
      joined: sharedViewOf(workspace.workspaceId)?.membership === true,
      personalApps: personalAppsAllowed(workspace.shareView),
      requesters: workspaceRequesters(workspace),
      admin: () => memberRoleOf(workspace.workspaceId) === "admin",
      ...(shareId ? { canvasShareId: shareId, receivedFiles } : {}),
      ...(shareId && dependencies.saveReceivedFile
        ? {
            saveReceivedFile: attached(async (operation, file: CliFileWrite) => {
              if (canvasShareId(operation.workspace) !== shareId)
                throw new Error("Reopen this shared canvas.");
              return dependencies.saveReceivedFile!(operation, file);
            }),
          }
        : {}),
      ...(shareView && dependencies.receivedCanvas
        ? { receivedCanvas: () => withAttachment(dependencies.receivedCanvas!) }
        : {}),
      ...(shareId && dependencies.moveReceivedWidgets
        ? {
            moveReceivedWidgets: attached(async (operation, moves: MoveWidgets) => {
              if (canvasShareId(operation.workspace) !== shareId)
                throw new Error("Reopen this shared canvas.");
              return dependencies.moveReceivedWidgets!(operation, moves);
            }),
          }
        : {}),
      canvasLink: (reference) =>
        withAttachment(async (operation) => {
          assertOriginalWorkspace(operation.workspace);
          const { links } = await describeCanvasLinks(
            { workspaceId: workspace.workspaceId, references: [reference] },
            { operation, agent: "placement" },
          );
          return links[0];
        }),
      makeWorkReference: async (target) => {
        const made = await withEngineAdapter(workspace, (adapter) =>
          adapter.makeWorkReference({
            workspaceId: workspace.workspaceId,
            target,
            signal: publicationAttachment,
          }),
        );
        if (made === null) throw new Error("The workspace engine is not running.");
        return made.reference;
      },
      createGroup: (input) =>
        withAttachment(async (operation) => {
          if (sharedViewOf(workspace.workspaceId)?.membership === true) {
            return await dependencies.createJoinedGroup(operation.workspace, store, input, () =>
              operation.assertCurrent(),
            );
          }
          if (sharedViewOf(workspace.workspaceId))
            throw new Error("This workspace is read-only. Write in the owning workspace.");
          if (input.level !== undefined)
            return await dependencies.createOwnedGroupWithLevel(
              operation.workspace,
              store,
              input,
              () => operation.assertCurrent(),
            );
          return await createGroup(
            store,
            async (folderPath) => {
              await createFolder(operation.workspace.rootPath, folderPath);
            },
            { workspaceId: workspace.workspaceId, ...input },
          );
        }),
      fileObjectIdForPath: async (path) =>
        capture
          ? await capture.fileObjectIdForPath(path)
          : ((await resolveViewFile({ path }))?.objectId ?? null),
      daemonReads: {
        async queryChatMessagesGranular(input: { query: string; limit: number }) {
          return decodeWorkspaceResult(
            WORKSPACE_METHOD.searchQueryChatMessagesGranular,
            await daemon.requestWorkspace(
              workspace.rootPath,
              workspace.workspaceId,
              WORKSPACE_METHOD.searchQueryChatMessagesGranular,
              input,
            ),
          );
        },
        async listUnreadFileThreads(input: { pageLimit: number; afterThreadId?: string }) {
          return decodeChatsResult(
            CHATS_METHOD.readStateListUnreadFileThreads,
            await daemon.requestWorkspace(
              workspace.rootPath,
              workspace.workspaceId,
              CHATS_METHOD.readStateListUnreadFileThreads,
              input,
            ),
          );
        },
      },
      // Engine-backed collection reads and writes for the CLI/MCP verbs.
      // withEngineAdapter derives the attachment (and share-view session mode)
      // from the registered workspace itself — the renderer collection routes'
      // authority, reached from main's side. The CLI resolved this workspace
      // by cwd above, so it already holds the registered entry. Writes go
      // through the desktop's one collection write seam.
      collections: {
        writes: {
          setFields: async (input) => {
            const view = sharedViewOf(workspace.workspaceId);
            if (view?.membership !== true)
              return await cliCollectionEdit((context) =>
                setCollectionRecordFields(context, input),
              );
            const level = shareViewWriteLevel(view, { path: input.recordPath });
            if (level !== "edit")
              throw new Error(needsEdit("Changing a Collection record", view, level));
            return await setCollectionRecordFields(joinedRecordContext(), input);
          },
          createRecord: async (input) => {
            const view = sharedViewOf(workspace.workspaceId);
            if (view?.membership !== true)
              return await runCollectionRecordCreation(cliCollectionEdit, input);
            const level = shareViewWriteLevel(view, { folder: input.collectionPath });
            if (level !== "edit")
              throw new Error(needsEdit("Adding a Collection record", view, level));
            const created = await withPhysicalWorkspaceOperation(
              workspace.workspaceId,
              async (operation) => {
                operation.assertCurrent();
                return await dependencies.joinedRecords.create(operation, {
                  workspaceId: workspace.workspaceId,
                  collectionPath: input.collectionPath,
                  name: input.name,
                  ...(input.recordId ? { recordId: input.recordId } : {}),
                });
              },
            );
            if ("kind" in created) return created;
            if (created.delivery === "refused")
              throw new Error(created.reason ?? "The sync relay did not accept this record.");
            if (Object.keys(input.fields ?? {}).length === 0)
              return { path: created.path, recordId: created.recordId };
            try {
              const { kept } = await setCollectionRecordFields(joinedRecordContext(), {
                recordPath: created.path,
                fields: input.fields!,
                author: input.author,
              });
              return { path: created.path, recordId: created.recordId, kept };
            } catch (error) {
              // The record exists. Sent again with its id, the create finds it and sets what still differs.
              return {
                kind: "partial" as const,
                created: [created.path],
                failedStage: "fields" as const,
                reason: error instanceof Error ? error.message : String(error),
                retry: {
                  mode: "resume" as const,
                  recordId: created.recordId,
                  instruction:
                    "Try again with the same record ID and fields once the record reaches the server.",
                },
              };
            }
          },
        },
        query: async (params) => {
          const result = await withEngineAdapter(
            workspace,
            async (adapter) => await adapter.queryCollectionRecords(params),
          );
          if (!result) throw new Error("The workspace engine is not running.");
          return result;
        },
        getRecord: async (params) => {
          const result = await withEngineAdapter(
            workspace,
            async (adapter) =>
              await adapter.getCollectionRecord({
                collectionPath: params.collectionPath,
                recordId: params.recordId,
                historyLimit: params.historyLimit,
                ...(params.beforeHistoryId !== undefined
                  ? { beforeHistoryId: params.beforeHistoryId }
                  : {}),
              }),
          );
          if (!result) throw new Error("The workspace engine is not running.");
          return result;
        },
      },
      checkRoom: (room) =>
        withAttachment(async (operation) => {
          if (!dependencies.canvasBuildCheck)
            throw new CliCommandError("Open the owning home on Main and ask again.");
          const mayBuild = await dependencies
            .canvasBuildCheck(operation.workspace, room)
            .catch(refusedToAgent);
          return () => {
            publicationAttachment.throwIfAborted();
            try {
              mayBuild();
            } catch (error) {
              refusedToAgent(error);
            }
          };
        }),
      writeFiles: (files, origin, requestId, guard) =>
        withAttachment(async (operation) => {
          if (sharedViewOf(workspace.workspaceId))
            throw new Error("This workspace is read-only. Write in the owning workspace.");
          const current = activity.engineCaptureFor(workspace.workspaceId);
          if (!current)
            throw new Error(
              "dohc could not start the engine for this workspace. Restart dohc to try again.",
            );
          return writeWorkspaceFilesAs(operation, files, agentWriteAuthor(origin), {
            ...guard,
            capture: current,
            requestId,
          });
        }),
      duplicateFile: (path, origin, requestId) =>
        withPathChange(requestId, async (operation, options) => {
          const copied = await duplicateWorkspaceFile(
            operation,
            path,
            agentWriteAuthor(origin),
            options.capture,
          );
          return async () => ({ ok: true as const, ...copied });
        }),
      movePath: (input, origin, requestId) =>
        withPathChange(requestId, (operation, options) =>
          prepareMoveWorkspacePathAs(operation, input, agentWriteAuthor(origin), options),
        ),
      deletePath: async (path, origin, requestId, confirmNotVersioned) => {
        const result = await withPathChange(requestId, (operation, options) =>
          prepareDeleteWorkspacePathAs(
            operation,
            path,
            agentWriteAuthor(origin),
            options,
            confirmNotVersioned,
          ),
        );
        return result;
      },
      // Document reads and edits go through the desktop's live document
      // sessions, the ones its editor holds, so an agent's edit merges into
      // an open editor instead of racing it on disk.
      heldChange: (path) => dependencies.heldChanges.change(workspace, path),
      documents: {
        read: async (path) => {
          const live = await liveDocuments.readDocument({
            workspaceId: workspace.workspaceId,
            path,
          });
          if (shareId && path !== live.path) throw new Error("Reopen this shared page.");
          ask?.assertCurrent();
          if (ask && live.path !== path) throw Error("This page moved. Select it again.");
          // A lossy note reads as its file, not as the editor's canonical
          // Markdown, which leaves out the parts dohc can't show.
          const file = await lossyNoteText(workspace.rootPath, live.path);
          if (file !== null) return { path: live.path, markdown: file };
          // The recipient's file can lag an acknowledged edit until the next pull.
          if (shareId && workspace.shareView?.grantedSelector.access === "edit") {
            const session = await liveDocuments
              .openSharedDocument(workspace.workspaceId, path)
              .catch(async (error) => {
                if (!(await receivedFiles()).paths.includes(path)) throw error;
                return null;
              });
            if (session) {
              try {
                live.state = encodeStateAsUpdate(session.doc);
              } finally {
                await session.close();
              }
            }
          }
          // An old-format note reads as its file, which the engine rebuilds it from when it opens.
          const markdown =
            (live.state
              ? await documentProjection.run({ kind: "read", state: live.state })
              : null) ??
            (await documentProjection.run({
              kind: "read-settled",
              markdown: await settledMarkdown(workspace.rootPath, live.path),
            }));
          if (shareId && !live.state)
            return { path, markdown, warning: "This copy may be out of date. Refresh the share." };
          return { path: live.path, markdown };
        },
        edit: async ({ path, edit, origin, allowLossySourceSha256 }) => {
          // A joined workspace's page changes through its live session on the
          // server, as its editor does, and the server decides again.
          const view = sharedViewOf(workspace.workspaceId);
          if (view?.membership === true && shareViewWriteLevel(view, "somewhere") !== "edit") {
            throw new Error(
              needsEdit("Editing a page", view, shareViewWriteLevel(view, "somewhere")),
            );
          }
          return await liveDocuments.editDocument({
            ...(allowLossySourceSha256 ? { allowLossySourceSha256 } : {}),
            workspaceId: workspace.workspaceId,
            path,
            origin,
            assertEditable: async (resolved) => {
              if (shareId) {
                const files = await receivedFiles();
                if (resolved !== path || files.access !== "edit" || !files.paths.includes(resolved))
                  throw new Error("Check your Edit access to this shared page.");
              }
              ask?.assertCurrent();
              if (ask && resolved !== path) throw Error("This page moved. Select it again.");
              // An existing page takes the level at its current path.
              if (view?.membership === true) {
                const level = shareViewWriteLevel(view, { path: resolved });
                if (level !== "edit") throw new Error(needsEdit("Editing a page", view, level));
              }
              const source = await lossyNoteText(workspace.rootPath, resolved);
              ask?.assertCurrent();
              if (
                source !== null &&
                createHash("sha256").update(source).digest("hex") !== allowLossySourceSha256
              ) {
                throw new Error(lossyNoteRefusal(resolved));
              }
            },
            change: (state, { keepBlocks, headSha256 }) =>
              documentProjection.run({
                kind: "edit",
                state,
                edit,
                keepBlocks,
                headSha256,
                ...(allowLossySourceSha256 ? {} : { refuseLossy: path }),
              }),
          });
        },
        create: async ({ path, markdown, origin }) => {
          // Frontmatter would land as body blocks, so it is refused before
          // anything exists.
          if (startsWithFrontmatter(markdown)) throw new Error(FRONTMATTER_REFUSAL);
          const view = sharedViewOf(workspace.workspaceId);
          if (view?.membership === true) {
            const level = shareViewWriteLevel(view, { path });
            if (level !== "edit") throw new Error(needsEdit("Adding a page", view, level));
            const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
            if (
              folder !== "" &&
              dependencies.joinedPages.role(workspace.workspaceId) !== "admin" &&
              !(await dependencies.joinedPages.folderHoldsFile(workspace.workspaceId, folder))
            ) {
              throw new Error(
                "Only admins add a page in a new folder. Put it in a folder that has a page.",
              );
            }
            return {
              path: await withPhysicalWorkspaceOperation(
                workspace.workspaceId,
                async (operation) => {
                  operation.assertCurrent();
                  return await dependencies.joinedPages.create(operation.workspace, path, markdown);
                },
              ),
            };
          }
          await writeNewFile(path, "", origin, "documents");
          try {
            await liveDocuments.editDocument({
              workspaceId: workspace.workspaceId,
              path,
              origin,
              // This verb wrote the file empty just above.
              assertEditable: async () => undefined,
              change: (state, { keepBlocks }) =>
                documentProjection.run({ kind: "create", state, markdown, keepBlocks }),
            });
          } catch (error) {
            const cause = error instanceof Error ? error.message : String(error);
            throw new Error(
              `dohc created ${path}, but could not write its text (${cause}). Edit the document to add it.`,
              { cause: error },
            );
          }
          return { path };
        },
      },
      drawings: {
        create: ({ path, elements, origin }) =>
          createDrawing(
            liveDocuments,
            { workspaceId: workspace.workspaceId, path, elements, origin },
            (text) => writeNewFile(path, text, origin, "drawings"),
          ),
        edit: ({ path, edit, origin }) =>
          editDrawing(liveDocuments, { workspaceId: workspace.workspaceId, path, edit, origin }),
      },
      ...(capture === null
        ? {}
        : {
            versions: {
              list: async (includeArchived) => {
                const snapshot = await capture.listVersions(
                  includeArchived ? { includeArchived: true } : undefined,
                );
                return {
                  versions: snapshot.versions.map((version) => workspaceVersionForIpc(version)),
                  activeVersionId: snapshot.activeVersionId,
                };
              },
              compare: async (versionId, afterPath) => {
                // Unreadable rules hide every file, as the desktop's History does.
                const policy = await readWorkspaceEnginePolicy(workspace.rootPath);
                if (policy.errors.length)
                  return { status: "policy-unreadable", unreadable: policy.unreadable };
                const admitted = historyPathAdmission(policy);
                // A page continues after its last path, which can be a hidden
                // file. Continue after the last shown file instead, and read
                // past pages that show none.
                let after = afterPath;
                for (;;) {
                  const page = await capture.compareVersions(
                    versionId,
                    after === undefined ? {} : { afterPath: after },
                  );
                  const files = page.files
                    .filter((file) => !file.protected && admitted(file.path))
                    .map(({ protected: _protected, ...file }) => file);
                  if (page.nextAfterPath === null) return { files, nextAfterPath: null };
                  if (files.length > 0)
                    return { files, nextAfterPath: files[files.length - 1]!.path };
                  after = page.nextAfterPath;
                }
              },
              conflicts: async (afterConflictId, pair) => {
                const policy = await readWorkspaceEnginePolicy(workspace.rootPath);
                if (policy.errors.length)
                  return { status: "policy-unreadable", unreadable: policy.unreadable };
                const page = await capture.listOpenConflictsPage(afterConflictId, pair);
                const admitted = historyPathAdmission(policy);
                // After a rename, a side can sit at another path than its conflict.
                const shown = (conflict: (typeof page.conflicts)[number]) =>
                  [
                    conflict.path,
                    conflict.base.path,
                    conflict.current.path,
                    conflict.incoming.path,
                  ].every((path) => admitted(path));
                const forAgents = (conflict: (typeof page.conflicts)[number]) => {
                  const { waitingVersion, ...listed } = versionConflictForIpc(conflict);
                  if (waitingVersion === null) return listed;
                  // The conflict's own path, which a waiting move does not change.
                  const message = `A newer version of ${conflict.path} from another computer is waiting. It comes in after this conflict is resolved.`;
                  const { code, objectId, originId, originSeq } = waitingVersion;
                  return { ...listed, waiting: { code, message, objectId, originId, originSeq } };
                };
                return {
                  conflicts: page.conflicts.filter(shown).map(forAgents),
                  nextAfterConflictId: page.nextAfterConflictId,
                };
              },
              create: async (name) => {
                const snapshot = await asAgent(versions.create)({ name });
                const created = snapshot.versions.find(
                  (version) => version.id === snapshot.activeVersionId,
                )!;
                return { id: created.id, name: created.name };
              },
              switch: (versionId) => asAgent(versions.switch)({ versionId }),
              merge: async (versionId) => {
                const { mergedFileCount, unchangedFileCount, conflictCount } = await asAgent(
                  versions.merge,
                )({ versionId });
                return { mergedFileCount, unchangedFileCount, conflictCount };
              },
              update: async (versionId) => {
                const {
                  mergedFileCount,
                  unchangedFileCount,
                  conflictCount,
                  skippedProtectedPaths,
                } = await asAgent(versions.update)({ versionId });
                return {
                  mergedFileCount,
                  unchangedFileCount,
                  conflictCount,
                  skippedProtectedFileCount: skippedProtectedPaths.length,
                };
              },
              archive: (versionId, archived) => asAgent(versions.archive)({ versionId, archived }),
              resolve: async (conflictId, resolution) => {
                await asAgent(versions.resolve)({
                  conflictId,
                  resolution:
                    resolution.keep === "combined"
                      ? { kind: "apply-merged", text: resolution.text }
                      : resolution.keep === "current"
                        ? { kind: "keep-current" }
                        : { kind: "apply-incoming" },
                });
              },
            },
            keptCopies: {
              list: () => capture.listKeptCopies(),
              save: (id: number) => capture.saveKeptCopy(id),
              restoreProtected: async (id, restoredBy) => {
                const restored = await capture.restoreProtectedCopy(id, restoredBy);
                activity.queueCloudSync(workspace.workspaceId);
                notifyRenderer({ workspaceId: workspace.workspaceId });
                return restored;
              },
              discardProtected: (id) => capture.discardProtectedCopy(id),
              keepOutsideChange: async (path) => {
                const kept = await capture.keepOutsideChange(path);
                if (kept) notifyRenderer({ workspaceId: workspace.workspaceId });
                return kept;
              },
            },
            agentRunUndo: (agentRunId, planToken, origin, kind) =>
              attached((operation, input: UndoAgentRunInput) =>
                dependencies.agentRunUndo.undo(operation, input, {
                  door: "agent",
                  author: agentWriteAuthor(origin),
                }),
              )({ agentRunId, planToken, ...(kind ? { kind } : {}) }),
            heldNoteChange: (input) => capture.heldNoteChange(input),
            ...(dependencies.inboxHostFor
              ? {
                  inbox: {
                    add: (input, source, origin) =>
                      withPhysicalWorkspaceOperation(workspace.workspaceId, async (operation) => {
                        const person = await dependencies.localPerson();
                        const author = origin ? agentWriteAuthor(origin) : person;
                        return addInboxItem(
                          operation,
                          input,
                          author,
                          source,
                          dependencies.inboxHostFor!(operation),
                        );
                      }),
                    archive: (input, origin) =>
                      withPhysicalWorkspaceOperation(workspace.workspaceId, async (operation) => {
                        const person = await dependencies.localPerson();
                        const author = origin ? agentWriteAuthor(origin) : person;
                        return archiveInboxItem(
                          operation,
                          input,
                          author,
                          person,
                          dependencies.inboxHostFor!(operation),
                        );
                      }),
                    move: (input, origin) =>
                      withPhysicalWorkspaceOperation(workspace.workspaceId, async (operation) => {
                        const person = await dependencies.localPerson();
                        const author = origin ? agentWriteAuthor(origin) : person;
                        return moveInboxItem(
                          operation,
                          input,
                          author,
                          dependencies.inboxHostFor!(operation),
                        );
                      }),
                  },
                }
              : {}),
            retainedCopies: {
              list: () => capture.listRetainedCopies(),
              delete: (copies) => capture.deleteRetainedCopies(copies),
            },
            ...(ownerLiveRecovery
              ? {
                  keptEdits: {
                    list: () =>
                      withOwnerLiveRecovery(async (operation) =>
                        ownerLiveRecovery
                          .keptEdits(operation.workspace.workspaceId)
                          .map(
                            ({
                              path,
                              reason,
                              storedOn,
                              incident,
                              recovery,
                              earlier,
                              saveOnly,
                            }) => ({
                              path,
                              reason,
                              storedOn,
                              incident,
                              recovery,
                              ...(earlier ? { earlier } : {}),
                              ...(saveOnly ? { saveOnly } : {}),
                            }),
                          ),
                      ),
                    pendingShare: () =>
                      withOwnerLiveRecovery(async (operation) =>
                        ownerLiveRecovery.pendingShare(operation.workspace.workspaceId),
                      ),
                    pendingShareWhileOpen: () =>
                      withOwnerLiveRecovery(async (operation) =>
                        ownerLiveRecovery.pendingShareWhileOpen(operation.workspace.workspaceId),
                      ),
                    saveRecoveryCopy: (path: string, incident?: string) =>
                      withOwnerLiveRecovery((operation) =>
                        ownerLiveRecovery.save(operation.workspace, path, incident),
                      ),
                    retry: (path: string, incident: string) =>
                      withOwnerLiveRecovery(async (operation) => {
                        const kept = keptEditsAt(operation.workspace.workspaceId, path, incident);
                        if (kept.saveOnly && kept.recovery !== "unreadable")
                          throw new Error(
                            "These edits were kept after a restore and cannot be sent again. Save a recovery copy using this path and incident.",
                          );
                        await ownerLiveRecovery.retry(operation.workspace, kept.objectId, incident);
                      }),
                    // Only a Stop that kept the edits runs again; any other Stop belongs to Live documents.
                    stopAgain: (path: string, incident: string) =>
                      withOwnerLiveRecovery(async (operation) => {
                        const kept = keptEditsAt(operation.workspace.workspaceId, path, incident);
                        if (kept.recovery !== "not-written" && kept.recovery !== "stopping") {
                          throw new Error(
                            `No Stop of ${path} is waiting to run again. List kept edits again to check it.`,
                          );
                        }
                        return await ownerLiveRecovery.stopAgain(operation, {
                          path,
                          objectId: kept.objectId,
                          recovery: kept.recovery,
                        });
                      }),
                  },
                }
              : {}),
            ...(ownerLiveDocuments
              ? {
                  liveDocuments: {
                    list: (cursor?: string) =>
                      withOwnerLiveRecovery((operation) =>
                        ownerLiveDocuments.list(
                          operation,
                          cursor === undefined ? {} : { retiredAfter: cursor },
                        ),
                      ),
                    stop: (
                      path: string,
                      author: import("@dohc/workspace-contracts/change-author").ChangeAuthor,
                      objectId?: string,
                    ) =>
                      withOwnerLiveRecovery((operation) =>
                        ownerLiveDocuments.stop(operation, {
                          path,
                          author,
                          ...(objectId === undefined ? {} : { objectId }),
                        }),
                      ),
                    resume: (
                      path: string,
                      author: import("@dohc/workspace-contracts/change-author").ChangeAuthor,
                    ) =>
                      withOwnerLiveRecovery((operation) =>
                        ownerLiveDocuments.resume(operation, { path, author }),
                      ),
                  },
                }
              : {}),
          }),
      filePathForObjectId: async (objectId) =>
        capture
          ? await capture.filePathForObjectId(objectId)
          : ((await resolveViewFile({ objectId }))?.path ?? null),
      listMoments: async ({ limit, objectId, pathPrefix }) => {
        // Unreadable rules hide every change, as the desktop's History does.
        // A share view's store holds only what its share imported, so it reads no rules.
        const policy = capture ? await readWorkspaceEnginePolicy(workspace.rootPath) : null;
        if (policy?.errors.length)
          return { status: "policy-unreadable", unreadable: policy.unreadable };
        if (policy && pathPrefix !== undefined && historyExcludesSubtree(policy, pathPrefix)) {
          return [];
        }
        const admitted = policy ? historyPathAdmission(policy) : () => true;
        const pageLimit = Math.min(50, Math.max(1, limit));
        const maxPages = Math.min(40, Math.ceil(2_000 / pageLimit));
        const collected: VersionedTextMomentSummary[] = [];
        let cursor: HistoryCursor | undefined;
        for (let pageIndex = 0; pageIndex < maxPages && collected.length < limit; pageIndex += 1) {
          const input = {
            limit: pageLimit,
            ...(objectId ? { objectId } : {}),
            ...(pathPrefix ? { pathPrefix } : {}),
            ...(cursor ? { cursor } : {}),
          };
          const page = capture
            ? await capture.listMoments(input)
            : await withPhysicalWorkspaceOperation(workspace.workspaceId, (operation) =>
                dependencies.sharedViewHistory(operation.workspace).listMoments(input),
              );
          for (const moment of page.moments) {
            if (
              moment.protected ||
              !moment.objectId ||
              !admitted(moment.path) ||
              (moment.beforePath !== undefined && !admitted(moment.beforePath))
            ) {
              continue;
            }
            collected.push({
              id: moment.id,
              workspaceId: workspace.workspaceId,
              versionId: moment.versionId,
              objectId: moment.objectId,
              path: moment.path,
              ...(moment.beforePath !== undefined ? { beforePath: moment.beforePath } : {}),
              recordedAtMs: moment.recordedAtMs,
              operation: moment.operation,
              ...(moment.contentKind ? { contentKind: moment.contentKind } : {}),
              ...(moment.byteLength !== undefined ? { byteLength: moment.byteLength } : {}),
              metadata: moment.metadata,
              ...(moment.authors ? { authors: moment.authors } : {}),
              momentOrder: moment.momentOrder,
            });
            if (collected.length >= limit) break;
          }
          if (page.nextCursor === null) break;
          cursor = page.nextCursor;
        }
        return collected;
      },
      readMoment: async (momentId) => {
        if (!capture) {
          const detail = await withPhysicalWorkspaceOperation(workspace.workspaceId, (operation) =>
            dependencies.sharedViewHistory(operation.workspace).readMoment(momentId),
          );
          return detail && !detail.protected ? detail.moment : null;
        }
        // Unreadable rules hide every change, as the desktop's History does,
        // so the answer says nothing about this change.
        const policy = await readWorkspaceEnginePolicy(workspace.rootPath);
        if (policy.errors.length)
          return { status: "policy-unreadable", unreadable: policy.unreadable };
        const detail = await capture.readMoment(momentId);
        if (!detail || detail.protected) return null;
        const { moment } = detail;
        // History reads come from the active version, as the list does.
        if (moment.versionId !== (await capture.listVersions()).activeVersionId) return null;
        return historyMomentPathsAdmitted(historyPathAdmission(policy), moment)
          ? moment
          : { status: "untracked" };
      },
    };
  }

  const describeCanvasLinks = createDescribeWorkReferencesHandler<
    RegistryEntry,
    WorkspaceAuthorityOperation<RegistryEntry, State>
  >({ withEngineAdapter });

  const readLinks = <T>(
    requested: CliRegistryWorkspace,
    run: (operation: WorkspaceAuthorityOperation<RegistryEntry, State>) => Promise<T>,
  ) =>
    withPhysicalWorkspaceOperation(requested.workspaceId, (operation) => {
      if (resolve(operation.workspace.rootPath) !== resolve(requested.rootPath))
        throw new Error("The workspace attachment changed.");
      refuseUnreadyWorkspace(operation.workspace);
      return run(operation);
    });

  async function readWorkspaceStatus(
    requested: CliRegistryWorkspace,
    scope: { mountedShare: boolean },
  ): Promise<CliResultByVerb["workspaceStatus"]> {
    const workspace = findWorkspace(requested.workspaceId);
    if (!workspace || resolve(workspace.rootPath) !== resolve(requested.rootPath)) {
      return { ok: false, reason: "dohc: not inside a dohc workspace" };
    }
    const view = sharedViewOf(workspace.workspaceId);
    const isShared =
      scope.mountedShare ||
      shareViewIsPresent(workspace.shareView) ||
      requested.readOnly ||
      view !== null;
    const role = isShared
      ? !scope.mountedShare && view?.membership === true
        ? ("joined" as const)
        : ("shared-view" as const)
      : ("owner" as const);
    if (role !== "owner") {
      let heldFiles: Extract<CliResultByVerb["workspaceStatus"], { ok: true }>["heldFiles"];
      if (!scope.mountedShare) {
        try {
          const projection = await shareProjection(workspace);
          if (projection && projection.state === "pending" && projection.heldPathCount > 0) {
            heldFiles = {
              count: projection.heldPathCount,
              files: projection.heldPaths,
              message: unjournalablePathMessages(projection.heldPaths).join(" "),
            };
          }
        } catch {
          heldFiles = undefined;
        }
      }
      return {
        ok: true,
        workspaceId: workspace.workspaceId,
        role,
        synced: false,
        scope: "local",
        ...(heldFiles ? { heldFiles } : {}),
      };
    }
    const synced = !workspace.pausedRemote && Boolean(workspace.remote);
    const serverUrl = workspace.remote?.serverUrl ?? workspace.pausedRemote?.serverUrl;
    const status = activity.getStatus(workspace.workspaceId);
    const snapshot = activity.syncSnapshot(workspace.workspaceId);
    let collectionsWaiting: boolean | undefined =
      status.collectionsWaitingForSync !== undefined ? true : undefined;
    if (collectionsWaiting === undefined && dependencies.collectionsWaitingIfOpen) {
      try {
        const waiting = await dependencies.collectionsWaitingIfOpen(workspace);
        if (waiting !== null) collectionsWaiting = waiting;
      } catch {
        collectionsWaiting = undefined;
      }
    }
    let sync: Extract<CliResultByVerb["workspaceStatus"], { ok: true }>["sync"];
    if (synced) {
      const blocked =
        status.state === "not-connected" ||
        status.state === "account-unconfirmed" ||
        status.state === "sign-in-expired" ||
        status.state === "update-required";
      const conflictCount = status.conflictCount ?? 0;
      sync =
        !blocked && snapshot === null
          ? {
              state: "not-running",
              pendingChangeCount: 0,
              lastSyncedAtMs: null,
              conflictCount,
              caughtUp: false,
            }
          : {
              state: status.state,
              pendingChangeCount: status.pendingChangeCount,
              lastSyncedAtMs: status.lastSyncedAtMs,
              conflictCount,
              caughtUp:
                !blocked &&
                status.state === "synced" &&
                snapshot !== null &&
                !snapshot.syncing &&
                atSyncedHead(snapshot, status),
              ...(status.updateRequired ? { updateRequired: status.updateRequired } : {}),
            };
    }
    const syncFailure = status.syncFailure
      ? { ...syncFailureWords(status.syncFailure), detail: status.syncFailure.detail }
      : undefined;
    return {
      ok: true,
      workspaceId: workspace.workspaceId,
      role: "owner",
      synced,
      scope: synced ? "cloud" : "local",
      ...(serverUrl ? { serverUrl } : {}),
      ...(status.syncPause ? { syncPause: status.syncPause } : {}),
      ...(sync ? { sync } : {}),
      ...(syncFailure ? { syncFailure } : {}),
      ...(collectionsWaiting !== undefined ? { collectionsWaiting } : {}),
    };
  }

  async function startDesktopCliServer(): Promise<CliServerHandle> {
    return startCliServer({
      privateAsk: dependencies.privateAsk,
      recordSuccess: dependencies.recordSuccess,
      onToolInvoked: dependencies.onToolInvoked,
      serverAccount: dependencies.serverAccount,
      endedCopies: dependencies.endedCopies,
      stateDir: stateDir(),
      listWorkspaces: () =>
        listWorkspaces().map(({ workspaceId, rootPath, shareView }) => ({
          workspaceId,
          rootPath,
          canvasShareId: canvasShareId({ shareView }),
          readOnly: Boolean(sharedViewOf(workspaceId)),
          joined: sharedViewOf(workspaceId)?.membership === true,
        })),
      openWorkspace: openCliWorkspace,
      readWorkspaceStatus,
      notices: dependencies.notices,
      ...(dependencies.agentCommented ? { agentCommented: dependencies.agentCommented } : {}),
      anyAgentRun: dependencies.anyAgentRun,
      anyRoomOrAutomationRun: dependencies.anyRoomOrAutomationRun,
      anyPrivateQuestion: dependencies.anyPrivateQuestion,
      anyRoomRun: dependencies.anyRoomRun,
      ...(dependencies.agentSetup ? { agentSetup: dependencies.agentSetup } : {}),
      ...(dependencies.updates ? { updates: dependencies.updates } : {}),
      // Each declared read runs in the workspace the request resolved to.
      reads: mapNamed(
        dependencies.reads,
        (_read, verb) => (workspace: CliRegistryWorkspace, input: object) =>
          readLinks(workspace, (operation) =>
            (
              dependencies.reads[verb] as (
                operation: WorkspaceAuthorityOperation<RegistryEntry, State>,
                input: object,
                door: { door: "agent" },
              ) => Promise<unknown>
            )(operation, input, { door: "agent" }),
          ),
      ) as DeclaredReaders<CliRegistryWorkspace>,
      chatWrites,
      chatRuns: chatDispatchService,
      localUserDisplayName,
      localPersonId,
      agentRunSlot: (workspaceId) => activity.agentRunSlot(workspaceId),
      ownRoomMessage: (workspaceId) => activity.ownRoomMessage(workspaceId),
      roomHome: (workspaceId) => activity.roomHome(workspaceId),
      relistRoom: (workspaceId) => activity.relistRoom(workspaceId),
      waitRoom: (workspaceId) => activity.waitRoom(workspaceId),
      ...(dependencies.browser ? { browser: dependencies.browser } : {}),
      ...(dependencies.appOpen ? { appOpen: dependencies.appOpen } : {}),
      agentRunWorkspace: (runId) => activity.agentRunWorkspace(runId),
      agentRunBySecret: (runSecret) => activity.agentRunBySecret(runSecret),
      connectedAgent: async (workspaceId, agentId) => {
        const agent = await dependencies.agentYouRun(agentId);
        const workspace = findWorkspace(workspaceId);
        return agent && workspace
          ? {
              agentId,
              name: agent.name,
              handle: agentHandle(agent.name),
              ...workspaceRequesters(workspace),
            }
          : null;
      },
      agentSecretHashes: dependencies.agentSecretHashes,
      agentWaiting: dependencies.agentWaiting,
      // The renderer did not make this change, so its windows hear about it
      // here. Some CLI writes, such as provisioning General, skip chatWrites,
      // so this queues cloud sync too. The sync engine debounces a second
      // queue after a chatWrites write into one pass.
      onWrite: (workspace, change) => {
        notifyRenderer({
          workspaceId: workspace.workspaceId,
          chatChanged: true,
          ...(change === "chat"
            ? { paths: [] }
            : typeof change === "object"
              ? { paths: [change.path] }
              : {}),
        });
        activity.queueCloudSync(workspace.workspaceId);
      },
      // No renderer poll runs the sync pass on the CLI's or MCP's behalf:
      // Await (bounded — see cliServer.ts's CHAT_READ_SYNC_BUDGET_MS) the same
      // pass a renderer read names a target for, so the read's own channel is
      // covered past the pass's row bound. Never throws — offline, it returns
      // fast and the local rows answer.
      onRead: async (workspace, target) => {
        await syncSharedChannelsForChatTarget(workspace.workspaceId, target);
      },
      onRunMessageLinkPending: (link) => {
        rememberPendingCliRunMessageLink(link, true);
      },
      onRunMessageLinkSettled: (link) => {
        rememberPendingCliRunMessageLink(link, false);
        void chatDispatchService.scanWorkspace(link.workspaceId).catch((error) => {
          console.error("[desktop] CLI provenance recovery scan:", error);
        });
      },
      onRunMessageLinkAbandoned: (link) => {
        rememberPendingCliRunMessageLink(link, false);
      },
      onError: (error) => {
        console.error("[desktop] CLI server:", error);
      },
      onDebug: (message) => {
        console.debug(`[desktop] CLI server: ${message}`);
      },
    });
  }

  return { openCliWorkspace, startDesktopCliServer };
}
