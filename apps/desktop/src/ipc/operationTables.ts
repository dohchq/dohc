import { canvasFileMoveOperations } from "./canvasFileMoveOperations";
import { captureOperations } from "./captureOperations";
import { linksOperations } from "./linksOperations";
import { drawingOperations } from "./drawingOperations";
import { retrievalOperations } from "./retrievalOperations";
import { agentRunHistoryOperations } from "./agentRunHistoryOperations";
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
import {
  databaseImportOperations,
  workspaceSyncOperations,
  workspaceFolderNameOperations,
  systemMotionOperations,
  systemPrivacySettingsOperations,
  serverAccountOperations,
  endedCopyOperations,
  connectServerOperations,
  chatDispatchNoticeOperations,
  phoneAppOperations,
  updateOperations,
  chatDispatchPauseOperations,
  agentThreadOperations,
  agentsListeningOperations,
  agentSecretOperations,
  personalAgentsOperations,
  crashReportOperations,
  collectionCopiesLeftOperations,
  automationPlaceOperations,
  engineYDocAdmissionOperations,
  liveDraftRecoveryOperations,
  setAsideDraftOperations,
  stopAndRestoreRecoveryOperations,
  engineYDocImageOperations,
  engineYDocSaveOperations,
  captureRecoveryOperations,
  fileObservationOperations,
  noticeOperations,
  reportingOperations,
  scheduleHostOperations,
  sharedViewAccessOperations,
  shareDirectWriteDeliveryOperations,
  usageRecordOperations,
  oldWindowOperations,
  workLinkOperations,
  workspaceSearchOperations,
  workspaceVersionOperations,
  historyOperations,
  privateAskOperations,
  appViewOperations,
  browserViewOperations,
  appPreviewOperations,
  visualPreviewOperations,
  windowEvents,
} from "./bridgeContract";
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
  operationBridge,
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

export function operationTablesBridge(
  invoke: (channel: string, payload: unknown) => Promise<unknown>,
): OperationTablesBridge {
  return Object.assign({}, ...OPERATION_TABLES.map((table) => operationBridge(table, invoke)));
}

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
