import type { ComponentProps, ReactNode } from "react";
import { ErrorBoundary } from "../ErrorBoundary";
import { SearchView, type SearchNames } from "../workbench/SearchView";
import { SidePanel } from "../workbench/SidePanel";
import { setSidebarWidth, type WorkbenchState } from "../workbench/workbenchState";

export interface ShellSidePanelProps {
  wb: WorkbenchState;
  mutateWb: (updater: (state: WorkbenchState) => WorkbenchState) => void;
  sidePanelTitle: string;
  explorerView: ReactNode;
  chatsView: ReactNode;
  search: ComponentProps<typeof SearchView>["search"];
  openSearchResult: ComponentProps<typeof SearchView>["onOpenResult"];
  files: SearchNames["files"];
  listingVisibility: SearchNames["visibility"];
  openPathWithHeading: SearchNames["onOpen"];
}

// The left side panel: Files (kept mounted so scroll and tree state survive
// switching panels), Search, or Chats.
export function ShellSidePanel(props: ShellSidePanelProps) {
  const { wb, mutateWb } = props;
  return (
    <SidePanel
      title={props.sidePanelTitle}
      width={wb.sidebarWidth}
      hidden={!wb.sidebarVisible}
      onWidthChange={(width) => mutateWb((state) => setSidebarWidth(state, width))}
    >
      {wb.sidebarVisible ? (
        <ErrorBoundary scope="side-panel" resetKeys={[wb.activeView]}>
          <div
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
              names={{
                files: props.files,
                visibility: props.listingVisibility,
                onOpen: props.openPathWithHeading,
              }}
            />
          ) : null}
          {wb.activeView === "chats" ? props.chatsView : null}
        </ErrorBoundary>
      ) : null}
    </SidePanel>
  );
}
