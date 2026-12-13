import { SearchView } from "../../desktop/src/renderer/workbench/SearchView";
import type { WorkspaceSearchApi } from "../../desktop/src/renderer/workbench/useWorkspaceSearch";

export default function DemoSearchView(props: {
  search: WorkspaceSearchApi;
  searchError: { message: string; retry: () => void } | null;
  onRetrySearchError: () => void;
  onOpenResult: (path: string) => void;
  onEscape: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {props.searchError ? (
        <div
          role="alert"
          className="flex min-h-8 shrink-0 items-center gap-2 border-b border-line bg-danger/10 px-3 text-[12px] text-danger"
        >
          <span className="min-w-0 flex-1 truncate">{props.searchError.message}</span>
          <button
            type="button"
            onClick={props.onRetrySearchError}
            className="h-6 shrink-0 cursor-pointer rounded border border-danger/40 px-2 text-[11px] transition-colors hover:bg-danger/10"
          >
            Try again
          </button>
        </div>
      ) : null}
      <SearchView
        search={props.search}
        onOpenResult={props.onOpenResult}
        onEscape={props.onEscape}
      />
    </div>
  );
}
