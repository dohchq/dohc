import { useCallback, useEffect, useRef } from "react";
import { zoomPercent, type ZoomStep } from "../../settings/userSettings";
import { bridge } from "../bridge";
import type { useShellError } from "./useShellError";

const ZOOM_NOTICE = "window-zoom";
const EXPORT_FAILED = "export-workspace-failed";
const ZOOM_EDGE = { in: ", the largest it goes", out: ", the smallest it goes", reset: "" };
type Notices = Pick<
  ReturnType<typeof useShellError>,
  "reportShellError" | "showSuccessNotice" | "clearIdentity"
>;

export function useCommandNotices(workspaceId: string, zoom: number | undefined, notices: Notices) {
  const { reportShellError, showSuccessNotice, clearIdentity } = notices;
  const zoomBefore = useRef(zoom);
  zoomBefore.current = zoom;
  useEffect(() => clearIdentity(ZOOM_NOTICE), [zoom, clearIdentity]);

  const stepZoom = useCallback(
    async (step: ZoomStep) => {
      const before = zoomBefore.current;
      try {
        const { settings } = await bridge().stepWindowZoom({ step });
        if (settings.appearance.zoomLevel !== before) return;
        const message = `Zoom is already ${zoomPercent(before)}%${ZOOM_EDGE[step]}.`;
        showSuccessNotice(message, undefined, undefined, undefined, undefined, ZOOM_NOTICE);
      } catch (error) {
        const message = "dohc could not change the window zoom.";
        reportShellError(message, error, () => void stepZoom(step), undefined, ZOOM_NOTICE);
      }
    },
    [reportShellError, showSuccessNotice],
  );

  const exportWorkspace = useCallback(async () => {
    try {
      const { path } = await bridge().exportWorkspaceZip({ workspaceId });
      if (path === null) return;
      clearIdentity(EXPORT_FAILED);
      showSuccessNotice(`Exported to ${path}.`);
    } catch (error) {
      const message = "dohc could not export this workspace.";
      reportShellError(message, error, () => void exportWorkspace(), undefined, EXPORT_FAILED);
    }
  }, [workspaceId, reportShellError, showSuccessNotice, clearIdentity]);

  return { stepZoom, exportWorkspace };
}
