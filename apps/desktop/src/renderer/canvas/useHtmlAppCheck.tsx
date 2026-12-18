import { useEffect, useRef, type ComponentProps } from "react";
import { bridge } from "../bridge";
import { FileInspector } from "../FileInspector";
import { isHtmlPath } from "../path";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

type CanvasFileInspectorProps = Omit<
  ComponentProps<typeof FileInspector>,
  "appLookup" | "inAppFolder"
> & { siteRevision?: number };

function HtmlCanvasFileInspector({ siteRevision = 0, ...props }: CanvasFileInspectorProps) {
  const sites = useWorkspaceQuery(useWorkspaceSession(), {
    key: `html-app-sites:${props.workspaceId}`,
    load: () => bridge().listSites({ workspaceId: props.workspaceId }),
  });
  const lastRevision = useRef(siteRevision);
  useEffect(() => {
    if (lastRevision.current === siteRevision) return;
    lastRevision.current = siteRevision;
    // retry() revalidates without clearing sites.value, so an open app-folder
    // HTML file never flashes from Source into an auto-running preview.
    void sites.retry();
  }, [siteRevision, sites.retry]);
  const appLookup = sites.value ? "known" : sites.error ? "unknown" : "pending";
  const inAppFolder = Boolean(
    sites.value?.sites.some(
      (site) =>
        site.root === "." ||
        site.root === "" ||
        props.path === site.root ||
        props.path.startsWith(`${site.root}/`),
    ),
  );
  return <FileInspector {...props} appLookup={appLookup} inAppFolder={inAppFolder} />;
}

/**
 * Classifies `.html` files against workspace app folders so private standalone HTML auto-runs.
 * A received share's HTML never auto-runs, so it needs no lookup in the owner's apps.
 */
export function CanvasFileInspector(props: CanvasFileInspectorProps) {
  if (isHtmlPath(props.path) && !props.allows?.received)
    return <HtmlCanvasFileInspector {...props} />;
  const { siteRevision: _, ...inspectorProps } = props;
  return <FileInspector {...inspectorProps} appLookup="known" />;
}
