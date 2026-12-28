import { canvasFileMoveOperations } from "./canvasFileMoveOperations";
import {
  agentRunHistoryOperations,
  captureOperations,
  drawingOperations,
  linksOperations,
  retrievalOperations,
} from "./declaredOperations";
import { heldChangeOperations } from "./heldChangeOperations";
import { privateCopyReviewOperations } from "./privateCopyReviewOperations";
import { actionRequestOperations } from "./actionRequestOperations";
import {
  shareHandoffOperations,
  shareMountOperations,
  shareProposalOperations,
  sharedChannelOperations,
  relayShareOperations,
} from "./shareOperations";
import { datasetOperations } from "./datasetOperations";
import { chatOperations } from "./chatOperations";
import { workspaceSyncOperations } from "./contracts/accounts";
import { privateAskOperations } from "./contracts/agentRuns";
import {
  agentsListeningOperations,
  agentSecretOperations,
  personalAgentsOperations,
} from "./contracts/agents";
import { agentThreadOperations } from "./contracts/agentThreads";
import {
  appViewOperations,
  browserViewOperations,
  appPreviewOperations,
  visualPreviewOperations,
} from "./contracts/appViews";
import {
  automationPlaceOperations,
  stopAndRestoreRecoveryOperations,
} from "./contracts/automations";
import { captureRecoveryOperations, fileObservationOperations } from "./contracts/capture";
import { databaseImportOperations } from "./contracts/databases";
import {
  workspaceFolderNameOperations,
  systemMotionOperations,
  systemPrivacySettingsOperations,
  serverAccountOperations,
  endedCopyOperations,
  connectServerOperations,
} from "./contracts/device";
import {
  crashReportOperations,
  collectionCopiesLeftOperations,
  reportingOperations,
  usageRecordOperations,
  oldWindowOperations,
} from "./contracts/diagnostics";
import { liveDraftRecoveryOperations, setAsideDraftOperations } from "./contracts/drafts";
import { windowEvents } from "./contracts/events";
import { historyOperations } from "./contracts/history";
import { workLinkOperations } from "./contracts/links";
import {
  engineYDocAdmissionOperations,
  engineYDocImageOperations,
  engineYDocSaveOperations,
} from "./contracts/liveEditing";
import {
  chatDispatchNoticeOperations,
  phoneAppOperations,
  chatDispatchPauseOperations,
  noticeOperations,
} from "./contracts/notices";
import { scheduleHostOperations } from "./contracts/schedules";
import { workspaceSearchOperations } from "./contracts/search";
import { updateOperations } from "./contracts/settings";
import { shareDirectWriteDeliveryOperations } from "./contracts/shareChanges";
import { sharedViewAccessOperations } from "./contracts/sharedViews";
import { workspaceVersionOperations } from "./contracts/versions";
import { settingsOperations } from "./settingsOperations";
import {
  agentRunUndoOperations,
  automationChangeOperations,
  liveNoteOperations,
  protectedCopyOperations,
  stoppedRunOperations,
} from "./writeOperations";
import { CHANNELS } from "./channels";
import { DECLARATION_FAMILIES } from "@dohc/workspace-contracts/all-declarations";
import type { OperationFamily } from "@dohc/workspace-contracts/operation-declaration";
import { WRITE_DECLARATION_FAMILIES } from "@dohc/workspace-contracts/all-write-declarations";
import type { WriteFamily } from "@dohc/workspace-contracts/write-declaration";
import {
  type OperationBridge,
  type OperationDefinition,
  type OperationTable,
} from "./operationTable";
import { shareCopyOperations } from "./shareCopyOperations";
import { accessOperations } from "./accessOperations";
import { messageDeleteOperations } from "./messageDeleteOperations";
import { workspaceCopyOperations } from "./workspaceCopyOperations";
import { workspaceFileOperations } from "./workspaceFileOperations";
import { workspaceSecretsOperations } from "./workspaceSecretsOperations";
import { incomingWebhooksOperations } from "./incomingWebhooksOperations";
import { inboxReadOperations, inboxWriteOperations } from "./inboxOperations";
import { explorerMenuOperations } from "./explorerMenuOperations";

// The only list of operation tables. The preload's bridge and the
// DohcDesktopBridge type derive from it, and main refuses to start with a row
// that has no handler or a handled table that is not on it.
export const OPERATION_TABLES = [
  workspaceFileOperations,
  canvasFileMoveOperations,
  explorerMenuOperations,
  settingsOperations,
  chatOperations,
  datasetOperations,
  databaseImportOperations,
  shareHandoffOperations,
  shareMountOperations,
  shareProposalOperations,
  sharedChannelOperations,
  relayShareOperations,
  shareCopyOperations,
  linksOperations,
  retrievalOperations,
  captureOperations,
  drawingOperations,
  agentRunHistoryOperations,
  heldChangeOperations,
  privateCopyReviewOperations,
  actionRequestOperations,
  workspaceSyncOperations,
  workspaceCopyOperations,
  workspaceFolderNameOperations,
  systemMotionOperations,
  systemPrivacySettingsOperations,
  serverAccountOperations,
  endedCopyOperations,
  connectServerOperations,
  accessOperations,
  messageDeleteOperations,
  updateOperations,
  workspaceVersionOperations,
  historyOperations,
  privateAskOperations,
  workspaceSearchOperations,
  crashReportOperations,
  collectionCopiesLeftOperations,
  automationPlaceOperations,
  oldWindowOperations,
  workLinkOperations,
  reportingOperations,
  usageRecordOperations,
  engineYDocAdmissionOperations,
  liveDraftRecoveryOperations,
  setAsideDraftOperations,
  stopAndRestoreRecoveryOperations,
  engineYDocImageOperations,
  engineYDocSaveOperations,
  captureRecoveryOperations,
  fileObservationOperations,
  chatDispatchNoticeOperations,
  phoneAppOperations,
  stoppedRunOperations,
  automationChangeOperations,
  protectedCopyOperations,
  agentRunUndoOperations,
  liveNoteOperations,
  chatDispatchPauseOperations,
  agentThreadOperations,
  agentsListeningOperations,
  agentSecretOperations,
  personalAgentsOperations,
  scheduleHostOperations,
  workspaceSecretsOperations,
  incomingWebhooksOperations,
  inboxReadOperations,
  inboxWriteOperations,
  noticeOperations,
  sharedViewAccessOperations,
  shareDirectWriteDeliveryOperations,
  appViewOperations,
  browserViewOperations,
  appPreviewOperations,
  visualPreviewOperations,
] as const satisfies readonly OperationTable[];

// Each channel names one row, one window event, or one CHANNELS entry, and each
// row's name is its own: the preload joins every table into one bridge. A
// repeat fails when this module loads.
const rowChannels = OPERATION_TABLES.flatMap((table) =>
  Object.values<OperationDefinition>(table).map((row) => row.channel),
);
const eventChannels = Object.values(windowEvents).map((row) => row.channel);
const rowNames = OPERATION_TABLES.flatMap((table) => Object.keys(table));
for (const names of [[...Object.values(CHANNELS), ...eventChannels, ...rowChannels], rowNames]) {
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated) throw new Error(`${repeated} is declared twice.`);
}
for (const family of Object.values<OperationFamily>(DECLARATION_FAMILIES)) {
  for (const [name, { ipc }] of Object.entries(family))
    if (!("none" in ipc) && !rowChannels.includes(ipc.channel))
      throw new Error(`${name} has no IPC row.`);
}
for (const family of Object.values<WriteFamily>(WRITE_DECLARATION_FAMILIES)) {
  for (const [name, { ipc }] of Object.entries(family))
    if (!("none" in ipc) && !rowChannels.includes(ipc.channel))
      throw new Error(`${name} has no IPC row.`);
}

type Tables = (typeof OPERATION_TABLES)[number];
type Joined<Union> = (Union extends unknown ? (member: Union) => void : never) extends (
  member: infer Members,
) => void
  ? Members
  : never;
// Every listed row as one bridge member.
export type OperationTablesBridge = Joined<OperationBridge<Tables>>;

// Main calls this once registration ends, with every channel it handles. Each
// listed row needs a handler, and every handled channel is a listed row or a
// CHANNELS entry, so a table left off the list cannot skip the checks above.
export function assertRegistrationComplete(handled: ReadonlySet<string>): void {
  for (const table of OPERATION_TABLES)
    for (const [name, { channel }] of Object.entries<OperationDefinition>(table))
      if (!handled.has(channel)) throw new Error(`${name} has no handler in main.`);
  const listed = new Set<string>([...rowChannels, ...Object.values(CHANNELS)]);
  for (const channel of handled)
    if (!listed.has(channel))
      throw new Error(`${channel} has a handler but is on no table in OPERATION_TABLES.`);
}
