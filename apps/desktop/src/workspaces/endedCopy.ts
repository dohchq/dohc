import { ENDED_COPY_LISTED_FILES } from "@dohc/workspace-contracts/ended-copy";
import type {
  EndedCopyActionInput,
  EndedCopyActionResult,
  EndedCopyInput,
  EndedCopyPreviewResult,
  EndedCopyRefusal,
} from "@dohc/workspace-contracts/ended-copy";
import { WorkspaceFolderRefusalError } from "@dohc/workspace-core";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { UnsentFiles } from "./endedCopyFiles";
import type { ForgottenShareViews } from "./forgottenShareViews";
import type { createPhysicalWorkspaceRemoval } from "./physicalWorkspaceRemoval";
import type { RegistryEntry, ShareViewIdentity } from "./registryStore";
import type { WorkspaceAuthorityBinding } from "./workspaceAuthorityOwner";

// Moves a copy whose share or membership ended to the trash, or turns its
// files into the person's own. The window and the CLI both come through here.
//
// The registry's `ended` is a hint: a refresh also records it for an answer
// that only looks like an end. So nothing is offered until the server says the
// grant was removed, or this computer holds the server's earlier word for it.
//
// Each action needs the preview's token and looks at the copy again first, so
// what goes is what the person saw. Nothing here deletes a file: the trash
// holds the whole copy, or its `.dohc` when the files stay.

const PREVIEW_MS = 10 * 60_000;

/** What the server says about this account's grant. */
export type ShareStanding = "removed" | "open" | "unknown";

type Refused = EndedCopyRefusal;
const refuse = (code: Refused["code"], reason: string): Refused => ({ ok: false, code, reason });

const CHANGED = "This copy changed since you looked. Check it again.";
const NOT_ENDED = "This isn't a copy of a share that ended.";
const STILL_SHARED =
  "This share is open for your account, so its copy stays. Open it to refresh it.";
const UNVERIFIED =
  "dohc can't confirm that this share ended. Connect to its server with the account that opened it, then try again.";
const WRONG_FOLDER =
  "The folder in the list is no longer the copy dohc made. It may have been moved, replaced or linked. dohc left it alone. You can still remove it from the list.";
const BUSY = "dohc is already changing this copy. Wait a moment, then try again.";
const UPDATING = "dohc is updating what you can see in this copy. Wait for it to finish.";
const failed = (what: string) =>
  `dohc couldn't move ${what} to the trash, so nothing changed. Close programs using this folder, then try again.`;

interface Observed {
  name: string;
  shareId: string;
  root: string;
  identity: string;
  membership: boolean;
  checkedNow: boolean;
  unsent: UnsentFiles;
  typing: boolean;
  secrets: boolean;
}

export function createEndedCopies(dependencies: {
  findWorkspace(workspaceId: string): RegistryEntry | null;
  listWorkspaces(): readonly RegistryEntry[];
  shareStanding(view: ShareViewIdentity): Promise<ShareStanding>;
  // The folder's identity when dohc may move it. See movableWorkspaceFolder.
  folderIdentity(workspace: { workspaceId: string; rootPath: string }): Promise<string | null>;
  isInside(parent: string, child: string): Promise<boolean>;
  unsentFiles(workspace: RegistryEntry): Promise<UnsentFiles>;
  hasTyping(workspaceId: string): Promise<boolean>;
  hasSecrets(workspaceId: string): Promise<boolean>;
  removeSecrets(workspaceId: string): Promise<void>;
  currentBinding(workspaceId: string): WorkspaceAuthorityBinding<RegistryEntry>;
  removePhysicalWorkspace: ReturnType<typeof createPhysicalWorkspaceRemoval<RegistryEntry>>;
  forgottenShareViews: Pick<ForgottenShareViews, "remember" | "drop">;
  trashItem(absolutePath: string): Promise<void>;
  removed(workspaceId: string): void;
  logError(message: string, error: unknown): void;
  now?: () => number;
}) {
  const now = dependencies.now ?? Date.now;
  const previews = new Map<string, { token: string; at: number; observed: Observed }>();
  const running = new Set<string>();

  async function observe(workspaceId: string): Promise<Observed | Refused> {
    const workspace = dependencies.findWorkspace(workspaceId);
    const view = workspace?.shareView;
    if (!workspace || !view || view.ended !== true || !view.shareId)
      return refuse("not-ended", NOT_ENDED);
    if (view.rebuild && !view.rebuild.stopped) return refuse("busy", UPDATING);

    const standing = await dependencies.shareStanding(view);
    if (standing === "open") return refuse("still-shared", STILL_SHARED);
    const confirmedBefore =
      Array.isArray(workspace.confirmedRemovedShares) &&
      workspace.confirmedRemovedShares.some((removal) => removal?.shareId === view.shareId);
    if (standing === "unknown" && !confirmedBefore) return refuse("unverified", UNVERIFIED);

    const root = workspace.rootPath;
    let identity: string | null;
    try {
      identity = await dependencies.folderIdentity({ workspaceId, rootPath: root });
    } catch (error) {
      if (error instanceof WorkspaceFolderRefusalError) return refuse("folder", error.message);
      dependencies.logError("[desktop] could not check an ended copy's folder", error);
      return refuse("folder", WRONG_FOLDER);
    }
    if (identity === null) return refuse("folder", WRONG_FOLDER);
    for (const each of dependencies.listWorkspaces()) {
      if (each.workspaceId !== workspaceId && (await dependencies.isInside(root, each.rootPath)))
        return refuse(
          "folder",
          `Another workspace, ${basename(each.rootPath)}, is inside this folder. Move it out first.`,
        );
    }

    const [unsent, typing, secrets] = await Promise.all([
      dependencies.unsentFiles(workspace),
      dependencies.hasTyping(workspaceId),
      dependencies.hasSecrets(workspaceId),
    ]);
    return {
      name: view.subjectName || basename(root),
      shareId: view.shareId,
      root,
      identity,
      membership: view.grantedSelector?.wholeWorkspace === true,
      checkedNow: standing === "removed",
      unsent,
      typing,
      secrets,
    };
  }

  // Whether the person was shown everything the copy holds now.
  function shown(before: Observed, after: Observed): boolean {
    const listed = new Set(before.unsent.paths);
    return (
      before.shareId === after.shareId &&
      before.root === after.root &&
      before.identity === after.identity &&
      (after.checkedNow || !before.checkedNow) &&
      (after.unsent.complete || !before.unsent.complete) &&
      (!before.unsent.complete || after.unsent.paths.every((path) => listed.has(path))) &&
      (before.typing || !after.typing) &&
      (before.secrets || !after.secrets)
    );
  }

  async function exclusive<Result>(
    workspaceId: string,
    work: () => Promise<Result>,
  ): Promise<Result | Refused> {
    if (running.has(workspaceId)) return refuse("busy", BUSY);
    running.add(workspaceId);
    try {
      return await work();
    } finally {
      running.delete(workspaceId);
    }
  }

  async function act(
    input: EndedCopyActionInput,
    what: string,
    // Moves the files. It runs once the copy is closed, before its row goes.
    move: (
      workspace: { workspaceId: string; rootPath: string },
      nativeRoot: string,
    ) => Promise<void>,
  ): Promise<EndedCopyActionResult> {
    const workspaceId = input.copyId;
    return exclusive(workspaceId, async (): Promise<EndedCopyActionResult> => {
      const preview = previews.get(workspaceId);
      if (!preview || preview.token !== input.previewToken || now() - preview.at > PREVIEW_MS)
        return refuse("preview-changed", CHANGED);
      previews.delete(workspaceId);
      const observed = await observe(workspaceId);
      if ("ok" in observed) return observed;
      if (!shown(preview.observed, observed)) return refuse("preview-changed", CHANGED);

      const { root: rootPath, name } = observed;
      let step = "closing" as "closing" | "moving" | "moved";
      let changed = false;
      try {
        const binding = dependencies.currentBinding(workspaceId);
        await dependencies.removePhysicalWorkspace(
          binding,
          async () => {
            // The copy is closed, so nothing of dohc's can write to it now.
            // Another program could still swap the folder between this check
            // and the move, as with every delete in dohc.
            const identity = await dependencies.folderIdentity({ workspaceId, rootPath });
            changed = identity !== observed.identity;
            if (changed) throw new Error(WRONG_FOLDER);
            step = "moving";
            await move({ workspaceId, rootPath }, binding.canonicalRootPath);
            step = "moved";
          },
          undefined,
          // Typing that never reached a file stays in Notices.
          { keepLocalData: true },
        );
      } catch (error) {
        dependencies.logError("[desktop] could not finish an ended copy's removal", error);
        if (changed) return refuse("folder", WRONG_FOLDER);
        if (step === "moving") return refuse("failed", failed(what));
        if (step === "closing")
          return refuse("failed", "dohc couldn't close this copy, so nothing changed. Try again.");
        return {
          ok: true,
          name,
          folder: rootPath,
          warning: "dohc couldn't take it out of the list. Choose Remove from list.",
        };
      }
      let warning: string | undefined;
      if (observed.secrets) {
        try {
          await dependencies.removeSecrets(workspaceId);
        } catch (error) {
          dependencies.logError("[desktop] could not delete an ended copy's saved secrets", error);
          warning = "dohc couldn't delete the secrets saved for it on this computer.";
        }
      }
      dependencies.removed(workspaceId);
      return { ok: true, name, folder: rootPath, ...(warning ? { warning } : {}) };
    });
  }

  return {
    /** Lets Remove from list wait its turn, so one copy never leaves twice at once. */
    async removeFromList(workspaceId: string, forget: () => Promise<void>): Promise<void> {
      const refused = await exclusive(workspaceId, forget);
      if (refused) throw new Error(refused.reason);
    },

    async preview({ copyId: workspaceId }: EndedCopyInput): Promise<EndedCopyPreviewResult> {
      const observed = await observe(workspaceId);
      if ("ok" in observed) return observed;
      const token = randomUUID();
      previews.set(workspaceId, { token, at: now(), observed });
      return {
        ok: true,
        copyId: workspaceId,
        name: observed.name,
        folder: observed.root,
        membership: observed.membership,
        checkedNow: observed.checkedNow,
        unsent: observed.unsent.paths.slice(0, ENDED_COPY_LISTED_FILES),
        unsentTotal: observed.unsent.paths.length,
        unsentComplete: observed.unsent.complete,
        typing: observed.typing,
        secrets: observed.secrets,
        previewToken: token,
      };
    },

    /** Moves the whole folder. Restored and opened, it is the same ended copy. */
    trash: (input: EndedCopyActionInput) =>
      act(input, "this copy", async (workspace, nativeRoot) => {
        const view = dependencies.findWorkspace(workspace.workspaceId)?.shareView;
        if (!view) throw new Error(CHANGED);
        await dependencies.forgottenShareViews.remember(workspace, view);
        try {
          await dependencies.trashItem(nativeRoot);
        } catch (error) {
          await dependencies.forgottenShareViews
            .drop(workspace.workspaceId)
            .catch((dropError: unknown) =>
              dependencies.logError("[desktop] could not drop a copy's record", dropError),
            );
          throw error;
        }
      }),

    /**
     * Leaves every file and takes away what made the folder a copy: its
     * `.dohc`, its record and its place in the list. Opened again, the folder
     * is a new workspace with its own id.
     */
    keep: (input: EndedCopyActionInput) =>
      act(input, "this copy's History", async (workspace, nativeRoot) => {
        await dependencies.forgottenShareViews.drop(workspace.workspaceId);
        const metadata = join(nativeRoot, ".dohc");
        const stats = await lstat(metadata);
        if (!stats.isDirectory()) throw new Error(WRONG_FOLDER);
        await dependencies.trashItem(metadata);
      }),
  };
}

export type EndedCopies = ReturnType<typeof createEndedCopies>;
