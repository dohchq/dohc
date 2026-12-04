import { useCallback, useEffect, useRef } from "react";
import { withErrorWords } from "../../ipc/errorWords";
import {
  DEFAULT_ZOOM_LEVEL,
  MAX_ZOOM_LEVEL,
  MIN_ZOOM_LEVEL,
  zoomPercent,
  type ZoomStep,
} from "../../settings/userSettings";
import { bridge } from "../bridge";
import type { useShellError } from "./useShellError";

const ZOOM_NOTICE = "window-zoom";
const EXPORT_FAILED = "export-workspace-failed";
const ZOOM_EDGE = {
  in: [MAX_ZOOM_LEVEL, ", the largest it goes"],
  out: [MIN_ZOOM_LEVEL, ", the smallest it goes"],
  reset: [DEFAULT_ZOOM_LEVEL, ""],
} as const;
type Notices = Pick<
  ReturnType<typeof useShellError>,
  | "reportShellError"
  | "reportShellFailure"
  | "setShellRetryBusy"
  | "showSuccessNotice"
  | "clearIdentity"
>;

export function useCommandNotices(workspaceId: string, zoom: number | undefined, notices: Notices) {
  const { reportShellError, reportShellFailure, setShellRetryBusy } = notices;
  const { showSuccessNotice, clearIdentity } = notices;
  const zoomBefore = useRef(zoom);
  zoomBefore.current = zoom;
  useEffect(() => clearIdentity(ZOOM_NOTICE), [zoom, clearIdentity]);

  const stepZoom = useCallback(
    async (step: ZoomStep) => {
      const before = zoomBefore.current;
      const [edge, words] = ZOOM_EDGE[step];
      try {
        const { settings } = await bridge().stepWindowZoom({ step });
        if (before !== edge || settings.appearance.zoomLevel !== edge) return;
        const message = `Zoom is already ${zoomPercent(edge)}%${words}.`;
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
      if (path === null) return void setShellRetryBusy(EXPORT_FAILED, false);
      clearIdentity(EXPORT_FAILED);
      showSuccessNotice(`Exported to ${path}.`);
    } catch (error) {
      reportShellFailure({
        message: withErrorWords("dohc could not export this workspace.", error),
        cause: error,
        retry: () => void exportWorkspace(),
        retryStays: true,
        identity: EXPORT_FAILED,
      });
    }
  }, [workspaceId, reportShellFailure, setShellRetryBusy, showSuccessNotice, clearIdentity]);

  return { stepZoom, exportWorkspace };
}
