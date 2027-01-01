import { preloadableDialog } from "../DialogBoundary";
import { preloadableLazy } from "../preloadableLazy";

export const LazyCanvasAdd = preloadableDialog(() =>
  import("./CanvasAdd").then((mod) => mod.CanvasAdd),
);
export const LazyCanvasNextRound = preloadableDialog(
  () => import("./CanvasNextRound").then((mod) => mod.CanvasNextRound),
  "Next round",
);
export const LazyCanvasRehearsal = preloadableDialog(
  () => import("./CanvasRehearsal").then((mod) => mod.CanvasRehearsal),
  "Rehearse changes",
);
export const LazyRehearsalReview = preloadableDialog(
  () => import("./RehearsalReview").then((mod) => mod.RehearsalReview),
  "Compare rehearsal",
);
export const LazyCanvasTablePaste = preloadableDialog(
  () => import("./CanvasTablePaste").then((mod) => mod.CanvasTablePaste),
  "Paste as table",
);
export const LazyCanvasMakeBoard = preloadableDialog(
  () => import("./CanvasMakeBoard").then((mod) => mod.CanvasMakeBoard),
  "Make a board",
);
export const LazyCanvasHistory = preloadableDialog(() =>
  import("./CanvasHistory").then((mod) => mod.CanvasHistory),
);
export const LazyCanvasPlay = preloadableDialog(
  () => import("./CanvasPlay").then((mod) => mod.CanvasPlay),
  "Play canvas",
);
export const LazyStoryExport = preloadableDialog(
  () => import("./StoryExport").then((mod) => mod.StoryExport),
  "Save playable copy",
);
export const LazyCanvasStory = preloadableDialog(
  () => import("./CanvasStory").then((mod) => mod.CanvasStory),
  "Table for Two",
);
export const LazyCanvasTimeLens = preloadableDialog(
  () => import("./CanvasTimeLens").then((mod) => mod.CanvasTimeLens),
  "Time lens",
);
export const LazyCanvasTakes = preloadableDialog(
  () => import("./CanvasTakes").then((mod) => mod.CanvasTakes),
  "Note versions",
);
export const LazyCanvasImageCompare = preloadableDialog(
  () => import("./CanvasImageCompare").then((mod) => mod.CanvasImageCompare),
  "Compare images",
);
export const LazyCanvasPictureWall = preloadableDialog(
  () => import("./CanvasPictureWall").then((mod) => mod.CanvasPictureWall),
  "Try another picture",
);
export const LazyCanvasPublish = preloadableLazy(() =>
  import("./CanvasPublish").then((mod) => mod.CanvasPublish),
);
export const LazyCanvasSyncedPublishedApps = preloadableLazy(() =>
  import("./CanvasPublish").then((mod) => mod.CanvasSyncedPublishedApps),
);
export const LazyOwnerAppReviewDialog = preloadableDialog(() =>
  import("../OwnerAppPublication").then((mod) => mod.OwnerAppReviewDialog),
);
export const LazyCanvasAgents = preloadableLazy(() =>
  import("./CanvasAgents").then((mod) => mod.CanvasAgents),
);
export const LazyCanvasData = preloadableLazy(() =>
  import("./CanvasData").then((mod) => mod.CanvasData),
);
export const LazyReportsPrivacyContent = preloadableLazy(() =>
  import("../settings/ReportsPrivacyDialog").then((mod) => mod.ReportsPrivacyContent),
);
export const LazyScheduleHostRow = preloadableLazy(() =>
  import("../settings/ScheduleHostRow").then((mod) => mod.ScheduleHostRow),
);
export const LazyWorkspaceSecretsSettings = preloadableLazy(() =>
  import("../settings/WorkspaceSecretsSettings").then((mod) => mod.WorkspaceSecretsSettings),
);
export const LazyWorkspaceWebhooksSettings = preloadableLazy(() =>
  import("../settings/WorkspaceWebhooksSettings").then((mod) => mod.WorkspaceWebhooksSettings),
);
export const LazySharingView = preloadableLazy(() =>
  import("../workbench/SharingView").then((mod) => mod.SharingView),
);
export const LazyCanvasSyncSheet = preloadableDialog(() =>
  import("./CanvasSyncSheet").then((mod) => mod.CanvasSyncSheet),
);
export const LazyCloudLogin = preloadableLazy(() =>
  import("../CloudLogin").then((mod) => mod.CloudLogin),
);
export const LazyOpenSharedView = preloadableLazy(() =>
  import("../OpenSharedView").then((mod) => mod.OpenSharedView),
);
export const LazyRelayShareDialog = preloadableLazy(() =>
  import("../RelayShareDialog").then((mod) => mod.RelayShareDialog),
);
export const LazyStopAndRestoreDialog = preloadableDialog(() =>
  import("../StopAndRestoreDialog").then((mod) => mod.StopAndRestoreDialog),
);
export const LazyConflictReviewDialog = preloadableDialog(() =>
  import("../workbench/ConflictReviewDialog").then((mod) => mod.ConflictReviewDialog),
);
export const LazyProposalReviewDialog = preloadableDialog(() =>
  import("../workbench/ProposalReviewDialog").then((mod) => mod.ProposalReviewDialog),
);
export const LazyPrivateCopyReviewDialog = preloadableDialog(
  () => import("../workbench/PrivateCopyReviewDialog").then((mod) => mod.PrivateCopyReviewDialog),
  "Opening review…",
);
export const LazyActionRequestDialog = preloadableDialog(() =>
  import("../workbench/ActionRequestDialog").then((mod) => mod.ActionRequestDialog),
);
export const LazyCanvasFileModal = preloadableDialog(() =>
  import("./CanvasFileModal").then((mod) => mod.CanvasFileModal),
);
export const LazyCanvasHomeFilesModal = preloadableDialog(() =>
  import("./CanvasHomeFilesModal").then((mod) => mod.CanvasHomeFilesModal),
);
export const LazyCanvasHomeHistoryModal = preloadableDialog(() =>
  import("./CanvasHomeHistoryModal").then((mod) => mod.CanvasHomeHistoryModal),
);
export const LazyAgentRunUndoDialog = preloadableDialog(
  () => import("../workbench/AgentRunUndoDialog").then((mod) => mod.AgentRunUndoDialog),
  "Opening undo…",
);
