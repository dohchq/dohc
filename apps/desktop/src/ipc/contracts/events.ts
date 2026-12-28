import { UpdateStateEvent } from "@dohc/workspace-contracts/desktop-update";
import { z } from "zod";
import { EditorDraftsAskedEvent } from "../canvasFileMoveOperations";
import type { WindowEventTable } from "../windowEventTable";
import { CloudSessionChangedEvent, HomeDownloadProgressEvent } from "./accounts";
import { AgentsListeningEvent, PersonalAgentsEvent } from "./agents";
import { AgentThreadLinesEvent, WaitingAgentQuestions } from "./agentThreads";
import { CaptureHoldsEvent } from "./capture";
import {
  CollectionCopiesLeftChangedEvent,
  CrashReportChangedEvent,
  SignInNotEndedEvent,
  UsageRecordStoppedEvent,
} from "./diagnostics";
import { LiveDraftRecoveryChangedEvent } from "./drafts";
import { PATH_STRING, WORKSPACE_ID, WorkspaceIdPayload } from "./fields";
import { ChatDispatchNoticesEvent, ChatDispatchPausedEvent, NoticesChangedEvent } from "./notices";
import { ScheduleHostChangedEvent } from "./schedules";
import { SharedViewPullProgressEvent } from "./sharedViews";
import {
  CollectionCopyChangedEvent,
  CollectionRecordsChangedEvent,
  CollectionRulesChangedEvent,
} from "./collections";

const AgentRunFinishedEvent = z.strictObject({
  workspaceId: z.string().min(1),
  channelId: z.string().min(1),
});

// Main's pushes to windows. Each is a poke unless its payload says otherwise:
// the subscriber reads again, guarded by its own workspace.
export const windowEvents = {
  // The notices listNotices returns changed.
  noticesChanged: {
    channel: "desktop:notices-changed",
    payload: NoticesChangedEvent,
    audience: "every-window",
  },
  cloudSessionChanged: {
    channel: "desktop:cloud-session-changed",
    payload: CloudSessionChangedEvent,
    audience: "every-window",
  },
  updateState: {
    channel: "desktop:update-state",
    payload: UpdateStateEvent,
    audience: "every-window",
  },
  // Every window hears it: a shared view's window listens before it shows the
  // incoming workspace.
  sharedViewPullProgress: {
    channel: "desktop:shared-view-pull-progress",
    payload: SharedViewPullProgressEvent,
    audience: "every-window",
  },
  // Every window hears it: the joined home is not open anywhere yet.
  homeDownloadProgress: {
    channel: "desktop:home-download-progress",
    payload: HomeDownloadProgressEvent,
    audience: "every-window",
  },
  // Which computer runs a workspace's schedules changed, as when a handover
  // finished in the background. The payload is the workspace id.
  scheduleHostChanged: {
    channel: "desktop:schedule-host-changed",
    payload: ScheduleHostChangedEvent,
    audience: "every-window",
  },
  // A timed save stopped counting, because the usage record changed outside
  // dohc. readUsageRecord reads the file again.
  usageRecordStopped: {
    channel: "desktop:usage-record-stopped",
    payload: UsageRecordStoppedEvent,
    audience: "every-window",
  },
  signInNotEnded: {
    channel: "desktop:sign-in-not-ended",
    payload: SignInNotEndedEvent,
    audience: "every-window",
  },
  crashReportChanged: {
    channel: "desktop:crash-report-changed",
    payload: CrashReportChangedEvent,
    audience: "every-window",
  },
  // The offline copies an account change left changed.
  collectionCopiesLeftChanged: {
    channel: "desktop:collection-copies-left-changed",
    payload: CollectionCopiesLeftChangedEvent,
    audience: "every-window",
  },
  // Main's cached personal agents changed: a read, a change, or another account.
  personalAgents: {
    channel: "desktop:personal-agents",
    payload: PersonalAgentsEvent,
    audience: "every-window",
  },
  // Agent dispatch was paused or resumed on this computer, from any window or the tray.
  chatDispatchPaused: {
    channel: "desktop:chat-dispatch-paused",
    payload: ChatDispatchPausedEvent,
    audience: "every-window",
  },
  // An agent's run in this chat did its work and replied.
  agentRunFinished: {
    channel: "desktop:agent-run-finished",
    payload: AgentRunFinishedEvent,
    audience: "workspace",
  },
  // An agent you run started or stopped waiting for messages on this computer.
  agentsListening: {
    channel: "desktop:agents-listening",
    payload: AgentsListeningEvent,
    audience: "every-window",
  },
  // Automation runs finished, an Undo put records back, a claim failed, or a
  // retry queued one, so run history and dataset records may have changed.
  automationRunsChanged: {
    channel: "desktop:automation-runs-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  // A step started or stopped waiting for a current editor, or a share
  // stopped a step: re-list holds and stops.
  automationHoldsChanged: {
    channel: "desktop:automation-holds-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  // The automations main read from the workspace changed, or a shared view's
  // host answered a Button check: re-read field marks and Button states.
  collectionAutomationsChanged: {
    channel: "desktop:collection-automations-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  // An agent's edit reached an open page or drawing, before History has it.
  agentEditShown: {
    channel: "desktop:agent-edit-shown",
    payload: z.strictObject({ workspaceId: WORKSPACE_ID, path: PATH_STRING }),
    audience: "workspace",
  },
  // A change to a Collection's fields or rules applied, from any window or
  // the CLI: a page that shows that Collection reads it again.
  collectionRulesChanged: {
    channel: "desktop:collection-rules-changed",
    payload: CollectionRulesChangedEvent,
    audience: "workspace",
  },
  // Records in a Collection on this computer changed, as through an app, the
  // CLI, or an agent: a page that shows that Collection reads its records
  // again. Main sends it at most once each 150 ms per Collection.
  collectionRecordsChanged: {
    channel: "desktop:collection-records-changed",
    payload: CollectionRecordsChangedEvent,
    audience: "workspace",
  },
  // This computer's copy of a syncing workspace's Collection, or its saved
  // Collections list, came up to date from the server: what shows it reads again.
  collectionCopyChanged: {
    channel: "desktop:collection-copy-changed",
    payload: CollectionCopyChangedEvent,
    audience: "workspace",
  },
  // An action started or stopped waiting for a person's yes.
  actionRequestsChanged: {
    channel: "desktop:action-requests-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  // A private copy's merge started or stopped waiting for a person's answer.
  privateCopyReviewsChanged: {
    channel: "desktop:private-copy-reviews-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  localAppsChanged: {
    channel: "desktop:local-apps-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  chatDispatchNotices: {
    channel: "desktop:chat-dispatch-notices",
    payload: ChatDispatchNoticesEvent,
    audience: "workspace",
  },
  agentThreadLines: {
    channel: "desktop:agent-thread-lines",
    payload: AgentThreadLinesEvent,
    audience: "workspace",
  },
  // What waits on the person in T3 Code changed, or whether dohc knows all of it.
  waitingAgentQuestions: {
    channel: "desktop:waiting-agent-questions",
    payload: WaitingAgentQuestions,
    audience: "workspace",
  },
  // Main wrote or removed a draft it set aside for this workspace, so
  // listLiveDraftRecovery answers differently.
  liveDraftRecoveryChanged: {
    channel: "desktop:live-draft-recovery-changed",
    payload: LiveDraftRecoveryChangedEvent,
    audience: "workspace",
  },
  captureHolds: {
    channel: "desktop:capture-holds",
    payload: CaptureHoldsEvent,
    audience: "workspace",
  },
  // Main is about to move a file. Each window on the workspace answers with answerEditorDrafts.
  editorDraftsAsked: {
    channel: "desktop:editor-drafts-asked",
    payload: EditorDraftsAskedEvent,
    audience: "workspace",
  },
} as const satisfies WindowEventTable;
