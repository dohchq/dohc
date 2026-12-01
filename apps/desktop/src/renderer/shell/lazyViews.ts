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
