import type { ComponentType } from "react";
import type { PropertiesPanelProps } from "../PropertiesPanel";
import { preloadableLazy } from "../preloadableLazy";

export const LazyCollectionPage = preloadableLazy(() =>
  import("../CollectionPage").then((mod) => mod.CollectionPage),
);
export const LazyTransactionalCollection = preloadableLazy(() =>
  import("../ConnectedTransactionalCollection").then((mod) => mod.ConnectedTransactionalCollection),
);
export const LazySharedCanvasList = preloadableLazy(() =>
  import("../canvas/SharedCanvasList").then((mod) => mod.SharedCanvasList),
);
export const LazyDatabaseStudioView = preloadableLazy(() =>
  import("../DatabaseStudioView").then((mod) => mod.DatabaseStudioView),
);
export const LazyPropertiesPanel = preloadableLazy<PropertiesPanelProps>(() =>
  import("../PropertiesPanel").then(
    (mod) => mod.PropertiesPanel as ComponentType<PropertiesPanelProps>,
  ),
);
