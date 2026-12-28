import type { SetAsideFiles } from "@dohc/workspace-contracts/relay";
import { useEffect, useRef } from "react";
import type { useShellError } from "./useShellError";

type Reason = SetAsideFiles["reason"];

const identityOf = (reason: Reason) => `set-aside-files:${reason}`;

function messageFor(reason: Reason, one: boolean): string {
  const kept = `History and your other devices still have ${one ? "it" : "them"}.`;
  switch (reason) {
    case "name":
      return one
        ? `This computer can't use the name of this file, or of a folder it is in. ${kept} To get it here, rename it on another device.`
        : `This computer can't use the names of these files, or of folders they are in. ${kept} To get them here, rename them on another device.`;
    case "rules":
      return `The rules in .dohc/files.toml exclude ${one ? "this file" : "these files"} from sync on this computer. ${kept} Change those rules to sync ${one ? "it" : "them"} here again.`;
    case "storage":
      return "This drive can’t safely save protected files. They stay in encrypted History. Use a local NTFS drive to keep them on this computer.";
    case "waiting":
      return `dohc has not written ${one ? "this file" : "these files"} here yet. ${kept} dohc tries again each time it syncs.`;
  }
}

/**
 * One Notices row for each reason synced files are missing from this
 * computer's folder. The row clears by itself once they arrive or are gone.
 */
export function useSetAsideFileNotices(
  input: {
    workspaceId: string;
    files: readonly SetAsideFiles[] | undefined;
  } & Pick<ReturnType<typeof useShellError>, "reportShellFailure" | "clearIdentity">,
) {
  const { workspaceId, files, reportShellFailure, clearIdentity } = input;
  const shown = useRef(new Map<Reason, string>());
  useEffect(() => {
    shown.current = new Map();
  }, [workspaceId]);

  useEffect(() => {
    if (files === undefined) return;
    for (const reason of shown.current.keys()) {
      if (files.some((group) => group.reason === reason)) continue;
      shown.current.delete(reason);
      clearIdentity(identityOf(reason));
    }
    for (const { reason, count, paths } of files) {
      const listed = JSON.stringify([count, paths]);
      if (shown.current.get(reason) === listed) continue;
      // Someone who wrote a rule expects this, and a list that changes was
      // already announced.
      const quiet = reason === "rules" || shown.current.has(reason);
      shown.current.set(reason, listed);
      const more = count - paths.length;
      reportShellFailure({
        identity: identityOf(reason),
        tone: "warning",
        quiet,
        title:
          reason === "rules"
            ? count === 1
              ? `Excluded from sync here: ${paths[0]}`
              : `${count} files are excluded from sync here`
            : count === 1
              ? `Not on this computer: ${paths[0]}`
              : `${count} files are not on this computer`,
        message: messageFor(reason, count === 1),
        ...(count > 1 ? { paths } : {}),
        ...(more > 0 ? { lastLine: `And ${more} more.` } : {}),
        retry: null,
      });
    }
  }, [files, workspaceId, reportShellFailure, clearIdentity]);
}
