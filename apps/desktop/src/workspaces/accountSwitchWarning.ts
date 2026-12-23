import { basename } from "node:path";

const AND = new Intl.ListFormat("en", { type: "conjunction" });
const SHOWN = 3;

function named(workspaces: readonly string[]): string {
  const shown = workspaces.slice(0, SHOWN).map((root) => basename(root));
  const more = workspaces.length - shown.length;
  return AND.format(more > 0 ? [...shown, `${more} more`] : shown);
}

/**
 * What to ask before a sign-in removes what another account keeps on this
 * computer, or null when it removes nothing. `workspaces` are the folders of
 * the workspaces that hold its Collection copies. `queued` counts its changes
 * that never reached its server.
 */
export function accountSwitchWarning({
  workspaces,
  queued,
}: {
  workspaces: readonly string[];
  queued: number;
}): { title: string; detail: string; confirm: string } | null {
  const changes = `${queued} queued offline Collection ${queued === 1 ? "change" : "changes"}`;
  if (workspaces.length === 0) {
    if (queued === 0) return null;
    return {
      title: "Discard queued offline Collection changes?",
      detail: `Another account has ${changes} on this computer. Signing in with this account will remove them. Cancel and sign back in with the previous account to sync them first.`,
      confirm: "Sign in and discard",
    };
  }
  return {
    title: "Remove another account's Collection copies?",
    detail: [
      `This computer keeps another account's Collection copies in ${named(workspaces)}. Signing in with this account removes them.`,
      "They come back when that account signs in again, but only if its server still has them. If that server lost its data, these may be the last copies. Cancel to keep them.",
      ...(queued > 0
        ? [
            `${changes} would be removed too, and can't come back. To sync ${queued === 1 ? "it" : "them"} first, cancel and sign back in with the previous account.`,
          ]
        : []),
      "Your files stay where they are.",
    ].join("\n\n"),
    confirm: "Sign in and remove",
  };
}
