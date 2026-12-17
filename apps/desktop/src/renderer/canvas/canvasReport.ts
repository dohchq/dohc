import { useCallback, useContext } from "react";
import { withErrorWords } from "../../ipc/errorWords";
import { ShellErrorReporter } from "../shell/useShellError";
import type { Report } from "./types";

/**
 * How a canvas part reports a failure: a toast, and a row in Notices. The
 * toast says what failed, then why, when the error says why in words.
 */
export function useCanvasReport(): Report {
  const errors = useContext(ShellErrorReporter);
  return useCallback<Report>(
    (message, cause, retry, identity) =>
      errors?.({
        message: cause === undefined ? message : withErrorWords(message, cause),
        cause,
        retry,
        ...(identity ? { identity } : {}),
      }),
    [errors],
  );
}
