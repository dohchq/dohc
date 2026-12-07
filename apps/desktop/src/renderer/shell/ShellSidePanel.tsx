import type { ComponentProps, ReactNode } from "react";
import { ErrorBoundary } from "../ErrorBoundary";
import { SearchView, type SearchNames } from "../workbench/SearchView";
import { SidePanel } from "../workbench/SidePanel";
import { setSidebarWidth, showView, type WorkbenchState } from "../workbench/workbenchState";

export interface ShellSidePanelProps {
  wb: WorkbenchState;
  mutateWb: (updater: (state: WorkbenchState) => WorkbenchState) => void;
  sidePanelTitle: string;
  // The sidebar, given Search's view while Search shows in place of the
  // workspace tree, and the toggle for its Search button.
  explorerView: (searchView: ReactNode | null, onToggleSearch: () => void) => ReactNode;
  search: ComponentProps<typeof SearchView>["search"];
  openSearchResult: ComponentProps<typeof SearchView>["onOpenResult"];
  files: SearchNames["files"];
  listingVisibility: SearchNames["visibility"];
  openPathWithHeading: SearchNames["onOpen"];
}

// The left side panel: the unified sidebar, with Search in place of the
// workspace tree while it shows.
export function ShellSidePanel(props: ShellSidePanelProps) {
  const { wb, mutateWb } = props;
  const searching = wb.activeView === "search";
  const showFiles = () => mutateWb((state) => showView(state, "explorer"));
  const toggleSearch = () =>
    mutateWb((state) => showView(state, state.activeView === "search" ? "explorer" : "search"));
  return (
    <SidePanel
      title={props.sidePanelTitle}
      width={wb.sidebarWidth}
      hidden={!wb.sidebarVisible}
      onWidthChange={(width) => mutateWb((state) => setSidebarWidth(state, width))}
    >
      {/* One island: a crash inside the sidebar shows an inline error card
          here, and the editor, tabs and title bar keep working. Switching
          between the tree and Search clears it. */}
      {wb.sidebarVisible ? (
        <ErrorBoundary scope="side-panel" resetKeys={[wb.activeView]}>
          {props.explorerView(
            searching ? (
              <SearchView
                search={props.search}
                onOpenResult={props.openSearchResult}
                onBack={showFiles}
                names={{
                  files: props.files,
                  visibility: props.listingVisibility,
                  onOpen: props.openPathWithHeading,
                }}
              />
            ) : null,
            toggleSearch,
          )}
        </ErrorBoundary>
      ) : null}
    </SidePanel>
  );
}
