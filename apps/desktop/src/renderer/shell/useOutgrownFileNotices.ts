import { classifyEngineFilePath } from "@dohc/security-contract";
import { useEffect, useRef } from "react";
import { showInLabel, useRevealFile } from "./useRevealFile";
import type { useShellError } from "./useShellError";

const identityOf = (path: string) => `outgrown-file:${path}`;

/**
 * One Notices row for each file that grew too large to sync. The row clears by
 * itself once the file is small enough again, or gone.
 */
export function useOutgrownFileNotices(
  input: {
    workspaceId: string;
    paths: readonly string[] | undefined;
  } & Pick<ReturnType<typeof useShellError>, "reportShellFailure" | "clearIdentity">,
) {
  const { workspaceId, paths, reportShellFailure, clearIdentity } = input;
  const shown = useRef(new Set<string>());
  useEffect(() => {
    shown.current = new Set();
  }, [workspaceId]);
  const reveal = useRevealFile({ workspaceId, reportShellFailure });

  useEffect(() => {
    if (paths === undefined) return;
    for (const path of shown.current) {
      if (paths.includes(path)) continue;
      shown.current.delete(path);
      clearIdentity(identityOf(path));
    }
    for (const path of paths) {
      if (shown.current.has(path)) continue;
      shown.current.add(path);
      const limit = classifyEngineFilePath(path).kind === "secret" ? "1 MB" : "10 MB";
      reportShellFailure({
        identity: identityOf(path),
        tone: "warning",
        title: `Too large to sync: ${path}`,
        message: `This file is now over ${limit}, so its latest version is only on this computer. History and your other devices keep the version from before. To sync it again, make it smaller.`,
        retry: null,
        target: { to: "file", path },
        action: {
          label: showInLabel(window.dohcDesktop?.platform),
          run: () => reveal(workspaceId, path),
        },
      });
    }
  }, [paths, workspaceId, reportShellFailure, clearIdentity, reveal]);
}
