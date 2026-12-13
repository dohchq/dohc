import type { TimelineEntry } from "../../desktop/src/ipc/bridgeContract";
import {
  EngineHistoryView,
  type HistoryCollections,
} from "../../desktop/src/renderer/workbench/EngineHistory";

export default function DemoHistoryView(props: {
  entries: TimelineEntry[];
  collections: HistoryCollections;
  onOpenMoment: (momentId: string, path: string) => void;
}) {
  return (
    <EngineHistoryView
      entries={props.entries}
      hasMore={false}
      loadingMore={false}
      onLoadMore={() => undefined}
      collections={props.collections}
      onOpenMoment={props.onOpenMoment}
    />
  );
}
