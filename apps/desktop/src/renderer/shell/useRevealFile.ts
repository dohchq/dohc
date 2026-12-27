import { useCallback, useRef } from "react";
import { withErrorWords } from "../../ipc/errorWords";
import { fileManagerName } from "../../workspaces/explorerMenu";
import { bridge } from "../bridge";
import type { useShellError } from "./useShellError";

export function showInLabel(platform: string | undefined): string {
  const name = fileManagerName(platform);
  return name === "the file manager" ? "Show in folder" : `Show in ${name}`;
}

/**
 * Shows a file in the system's file manager, for a Notices row. A failure gets
 * its own row, unless the workspace changed since.
 */
export function useRevealFile(
  input: { workspaceId: string } & Pick<ReturnType<typeof useShellError>, "reportShellFailure">,
) {
  const latest = useRef(input);
  latest.current = input;
  return useCallback(function reveal(asked: string, path: string): void {
    void bridge()
      .revealExplorerPath({ workspaceId: asked, path })
      .catch((error: unknown) => {
        if (latest.current.workspaceId !== asked) return;
        const fileManager = fileManagerName(window.dohcDesktop?.platform);
        latest.current.reportShellFailure({
          message: withErrorWords(`dohc could not show ${path} in ${fileManager}.`, error),
          cause: error,
          retry: () => reveal(asked, path),
        });
      });
  }, []);
}
