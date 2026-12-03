import type { ComponentType } from "react";
import type { PropertiesPanelProps } from "../PropertiesPanel";
import { preloadableLazy } from "../preloadableLazy";

export const LazyGraphView = preloadableLazy(() =>
  import("../workbench/GraphView").then((mod) => mod.GraphView),
);
export const LazySitePreviewPage = preloadableLazy(() =>
  import("../SitePreviewPage").then((mod) => mod.SitePreviewPage),
);
export const LazyChatsView = preloadableLazy(() =>
  import("../workbench/ChatsView").then((mod) => mod.ChatsView),
);
export const LazySharingView = preloadableLazy(() =>
  import("../workbench/SharingView").then((mod) => mod.SharingView),
);
export const LazyCollectionPage = preloadableLazy(() =>
  import("../CollectionPage").then((mod) => mod.CollectionPage),
);
export const LazyTransactionalCollection = preloadableLazy(() =>
  import("../ConnectedTransactionalCollection").then((mod) => mod.ConnectedTransactionalCollection),
);
export const LazyTransactionalCollectionViews = preloadableLazy(() =>
  import("../TransactionalCollectionViews").then((mod) => mod.TransactionalCollectionViews),
);
export const LazyDatabaseStudioView = preloadableLazy(() =>
  import("../DatabaseStudioView").then((mod) => mod.DatabaseStudioView),
);
export const LazyPropertiesPanel = preloadableLazy<PropertiesPanelProps>(() =>
  import("../PropertiesPanel").then(
    (mod) => mod.PropertiesPanel as ComponentType<PropertiesPanelProps>,
  ),
);
export const LazyLinkedChatsPanel = preloadableLazy(() =>
  import("../workbench/LinkedChats").then((mod) => mod.LinkedChatsPanel),
);
export const LazyAboutConversationPanel = preloadableLazy(() =>
  import("../workbench/AboutConversationPanel").then((mod) => mod.AboutConversationPanel),
);
export const LazyAboutFileChatsOff = preloadableLazy(() =>
  import("../workbench/About").then((mod) => mod.AboutFileChatsOff),
);
export const LazyRelayShareDialog = preloadableLazy(() =>
  import("../RelayShareDialog").then((mod) => mod.RelayShareDialog),
);
export const LazyRecordHistoryDialog = preloadableLazy(() =>
  import("../collections/RecordHistoryDialog").then((mod) => mod.RecordHistoryDialog),
);
