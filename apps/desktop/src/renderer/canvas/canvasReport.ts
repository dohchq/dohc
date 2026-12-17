import { useCallback, useContext } from "react";
import { withErrorWords } from "../../ipc/errorWords";
import { ShellErrorReporter } from "../shell/useShellError";
import type { Report, Source } from "./types";

/**
 * How a canvas part reports a failure: a toast, and a row in Notices. The
 * toast says what failed, then why, when the error says why in words.
 */
export function useCanvasReport(): Report {
  const errors = useContext(ShellErrorReporter);
  return useCallback<Report>(
    (message, cause, retry, identity, details) =>
      errors?.({
        message: cause === undefined ? message : withErrorWords(message, cause),
        cause,
        retry,
        ...(identity ? { identity } : {}),
        ...(details?.length ? { details } : {}),
      }),
    [errors],
  );
}

/** Adding the same thing again, from Try again or the Library, replaces its failure. */
export function addNoticeIdentity(canvas: string, source: Source): string {
  if (source.kind === "room" || source.kind === "browser")
    return `canvas-add:${canvas}:${source.kind}`;
  const table = source.kind === "table" ? `#${source.tableId}` : "";
  return `canvas-add:${canvas}:${source.kind}:${source.path}${table}`;
}
