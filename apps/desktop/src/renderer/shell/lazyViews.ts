import { preloadableLazy } from "../preloadableLazy";

// Views that both a side panel and an editor tab show. One preloadable lazy
// component per view, so hovering a rail button loads the chunk before click
// and the first mount renders synchronously without suspending.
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
