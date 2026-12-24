import type { SetAsideDraftFile } from "../ipc/bridgeContract";
import { hasWorkspaceLiveDrafts, removeWorkspaceLiveDrafts } from "./liveDraftRecovery";
import { SET_ASIDE_DRAFT_VERSION } from "./movedSetAsideDraft";
import type { setAsideDraftFiles } from "./setAsideDraftFiles";

function belongsTo(workspaceId: string, raw: string): boolean {
  let row: unknown;
  try {
    row = JSON.parse(raw);
  } catch {
    return false;
  }
  return (
    typeof row === "object" &&
    row !== null &&
    "workspaceId" in row &&
    row.workspaceId === workspaceId &&
    // Another version's draft stays untouched, as everywhere else.
    (!("version" in row) || row.version === SET_ASIDE_DRAFT_VERSION)
  );
}

/** Asks before removing a workspace deletes its kept typing and secrets, then deletes the typing. */
export function createKeptTypingRemoval(dependencies: {
  liveDraftDirectory(): string;
  setAsideDrafts(): Pick<ReturnType<typeof setAsideDraftFiles>, "list" | "remove">;
  flushTyping(workspaceId: string): Promise<unknown>;
  hasSecrets(workspaceId: string): Promise<boolean>;
  ask(kept: { typing: boolean; secrets: boolean }): Promise<boolean>;
}) {
  // The set-aside drafts the person agreed to lose. One set aside or changed since then stays.
  const agreed = new Map<string, readonly SetAsideDraftFile[]>();
  return {
    async confirmRemoval(workspaceId: string): Promise<boolean> {
      agreed.delete(workspaceId);
      await dependencies.flushTyping(workspaceId);
      const drafts = (await dependencies.setAsideDrafts().list()).filter(({ raw }) =>
        belongsTo(workspaceId, raw),
      );
      const typing =
        drafts.length > 0 ||
        (await hasWorkspaceLiveDrafts(dependencies.liveDraftDirectory(), workspaceId));
      const secrets = await dependencies.hasSecrets(workspaceId);
      if ((typing || secrets) && !(await dependencies.ask({ typing, secrets }))) return false;
      agreed.set(workspaceId, drafts);
      return true;
    },
    async removeDrafts(workspaceId: string): Promise<void> {
      const drafts = agreed.get(workspaceId) ?? [];
      agreed.delete(workspaceId);
      const removals = await Promise.allSettled([
        removeWorkspaceLiveDrafts(dependencies.liveDraftDirectory(), workspaceId),
        ...drafts.map(({ key, raw }) => dependencies.setAsideDrafts().remove(key, raw, true)),
      ]);
      const failed = removals.find((removal) => removal.status === "rejected");
      if (failed) throw failed.reason;
    },
  };
}
