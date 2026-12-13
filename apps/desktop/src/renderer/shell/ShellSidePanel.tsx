import { useEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { ErrorBoundary } from "../ErrorBoundary";
import { SearchView, type SearchNames } from "../workbench/SearchView";
import { SidePanel } from "../workbench/SidePanel";
import { setSidebarWidth, showView, type WorkbenchState } from "../workbench/workbenchState";

export interface ShellSidePanelProps {
  wb: WorkbenchState;
  mutateWb: (updater: (state: WorkbenchState) => WorkbenchState) => void;
  sidePanelTitle: string;
  explorerView: ReactNode;
  chatsView: ReactNode;
  historyView: ReactNode;
  sharingView: ReactNode;
  search: ComponentProps<typeof SearchView>["search"];
  openSearchResult: ComponentProps<typeof SearchView>["onOpenResult"];
  files: SearchNames["files"];
  listingVisibility: SearchNames["visibility"];
  openPathWithHeading: SearchNames["onOpen"];
}

// The left side panel: Files (kept mounted so scroll and tree state survive
// switching panels), Search, Chats, History, or Sharing.
export function ShellSidePanel(props: ShellSidePanelProps) {
  const { wb, mutateWb } = props;
  const explorerBoxRef = useRef<HTMLDivElement>(null);
  const prevViewRef = useRef(wb.activeView);
  useEffect(() => {
    const prev = prevViewRef.current;
    prevViewRef.current = wb.activeView;
    if (
      prev === "search" &&
      wb.activeView === "explorer" &&
      wb.sidebarVisible &&
      document.activeElement === document.body
    ) {
      const target =
        explorerBoxRef.current?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]') ??
        explorerBoxRef.current?.querySelector<HTMLElement>('[data-testid="file-tree"]');
      target?.focus();
    }
  }, [wb.activeView, wb.sidebarVisible]);
  return (
    <SidePanel
      title={wb.activeView === "explorer" ? "" : props.sidePanelTitle}
      width={wb.sidebarWidth}
      hidden={!wb.sidebarVisible}
      onWidthChange={(width) => mutateWb((state) => setSidebarWidth(state, width))}
    >
      {wb.sidebarVisible ? (
        <ErrorBoundary scope="side-panel" resetKeys={[wb.activeView]}>
          <div
            ref={explorerBoxRef}
            hidden={wb.activeView !== "explorer"}
            style={{ display: wb.activeView !== "explorer" ? "none" : "flex" }}
            className="min-h-0 flex-1 flex-col"
          >
            {props.explorerView}
          </div>
          {wb.activeView === "search" ? (
            <SearchView
              search={props.search}
              onOpenResult={props.openSearchResult}
              onEscape={() => mutateWb((state) => showView(state, "explorer"))}
              names={{
                files: props.files,
                visibility: props.listingVisibility,
                onOpen: props.openPathWithHeading,
              }}
            />
          ) : null}
          {wb.activeView === "chats" ? props.chatsView : null}
          {wb.activeView === "history" ? props.historyView : null}
          {wb.activeView === "sharing" ? props.sharingView : null}
        </ErrorBoundary>
      ) : null}
    </SidePanel>
  );
}
