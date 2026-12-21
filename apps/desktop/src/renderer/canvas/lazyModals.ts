import { preloadableLazy } from "../preloadableLazy";

export const LazyCanvasAdd = preloadableLazy(() =>
  import("./CanvasAdd").then((mod) => mod.CanvasAdd),
);
export const LazyCanvasHistory = preloadableLazy(() =>
  import("./CanvasHistory").then((mod) => mod.CanvasHistory),
);
export const LazyCanvasPublish = preloadableLazy(() =>
  import("./CanvasPublish").then((mod) => mod.CanvasPublish),
);
export const LazyCanvasSyncedPublishedApps = preloadableLazy(() =>
  import("./CanvasPublish").then((mod) => mod.CanvasSyncedPublishedApps),
);
export const LazyOwnerAppReviewDialog = preloadableLazy(() =>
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
export const LazyCanvasSyncSheet = preloadableLazy(() =>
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
export const LazyStopAndRestoreDialog = preloadableLazy(() =>
  import("../StopAndRestoreDialog").then((mod) => mod.StopAndRestoreDialog),
);
export const LazyConflictReviewDialog = preloadableLazy(() =>
  import("../workbench/ConflictReviewDialog").then((mod) => mod.ConflictReviewDialog),
);
export const LazyProposalReviewDialog = preloadableLazy(() =>
  import("../workbench/ProposalReviewDialog").then((mod) => mod.ProposalReviewDialog),
);
export const LazyCanvasFileModal = preloadableLazy(() =>
  import("./CanvasFileModal").then((mod) => mod.CanvasFileModal),
);
export const LazyCanvasHomeFilesModal = preloadableLazy(() =>
  import("./CanvasHomeFilesModal").then((mod) => mod.CanvasHomeFilesModal),
);
export const LazyCanvasHomeHistoryModal = preloadableLazy(() =>
  import("./CanvasHomeHistoryModal").then((mod) => mod.CanvasHomeHistoryModal),
);
export const LazyAgentRunUndoDialog = preloadableLazy(() =>
  import("../workbench/AgentRunUndoDialog").then((mod) => mod.AgentRunUndoDialog),
);
