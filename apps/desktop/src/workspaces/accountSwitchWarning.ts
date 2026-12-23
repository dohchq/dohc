import { basename } from "node:path";

const AND = new Intl.ListFormat("en", { type: "conjunction" });
const SHOWN = 3;

function named(workspaces: readonly string[]): string {
  const shown = workspaces.slice(0, SHOWN).map((root) => basename(root) || root);
  const more = workspaces.length - shown.length;
  const names = AND.format(more > 0 ? [...shown, `${more} more`] : shown);
  return `${workspaces.length === 1 ? "the workspace" : "the workspaces"} ${names}`;
}

/**
 * What to ask before a sign-in removes what another account keeps on this
 * computer, or null when it removes nothing. `workspaces` are the folders of
 * the workspaces whose Collection copies go, and `unchecked` says dohc could
 * not look in all of them. `queued` counts the changes that never reached
 * their server.
 */
export function accountSwitchWarning({
  workspaces,
  unchecked,
  queued,
}: {
  workspaces: readonly string[];
  unchecked: boolean;
  queued: number;
}): { title: string; detail: string; confirm: string } | null {
  const changes = `${queued} queued offline Collection ${queued === 1 ? "change" : "changes"}`,
    them = queued === 1 ? "it" : "them",
    sync = `To try to sync ${them} first, cancel and sign back in with the account that made ${them}.`;
  if (workspaces.length === 0 && !unchecked) {
    if (queued === 0) return null;
    return {
      title: "Discard queued offline Collection changes?",
      detail: `Another account has ${changes} on this computer. Signing in with this account will remove ${them}. ${sync}`,
      confirm: "Sign in and discard",
    };
  }
  const copies =
    workspaces.length === 0
      ? "dohc couldn't check every workspace for another account's Collection copies. Signing in with this account removes any that are there."
      : `This computer keeps another account's Collection copies in ${named(workspaces)}. Signing in with this account removes them.${unchecked ? " dohc couldn't check every workspace, so there may be more." : ""}`;
  return {
    title: "Remove another account's Collection copies?",
    detail: [
      copies,
      "That account can download them again only if its server still has them. If that server lost its data, these may be the last copies. Cancel to keep them.",
      ...(queued > 0 ? [`${changes} would be removed too, and can't come back. ${sync}`] : []),
      "Your files stay where they are.",
    ].join("\n\n"),
    confirm: "Sign in and remove",
  };
}
