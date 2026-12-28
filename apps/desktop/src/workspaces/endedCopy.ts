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
import { basename, join, resolve } from "node:path";
import type { UnsentFiles } from "./endedCopyFiles";
import type { ForgottenShareViews } from "./forgottenShareViews";
import type { createPhysicalWorkspaceRemoval } from "./physicalWorkspaceRemoval";
import { PrivateDraftsKeptError } from "./privateDraftLifecycle";
import type { RegistryEntry, ShareViewIdentity } from "./registryStore";
import { recordedShareSelector } from "./shareViewRecords";
import type { WorkspaceAuthorityBinding } from "./workspaceAuthorityOwner";

// Moves a copy whose share or membership ended to the trash, or turns its
// files into the person's own. The window and the CLI both come through here.
//
// The registry's `ended` is a hint: a refresh also records it for an answer
// that only looks like an end. So nothing is offered until the server says now,
// to the account that opened the copy, that the grant was removed. An end it
// recorded earlier doesn't count: the owner may have shared it again since.
//
// Each action needs the preview's token and looks at the copy again first, so
// what goes is what the person saw. Nothing here deletes a file: the trash
// holds the whole copy, or its `.dohc` when the files stay.
//
// Before any file moves, the saved record says what the folder opens as later:
// the share for a copy in the trash, nothing for kept files. Then the row is
// marked. So wherever dohc stops, Remove from list has nothing to work out.

const PREVIEW_MS = 10 * 60_000;

/** What the server says about this account's grant. */
export type ShareStanding = "removed" | "open" | "unknown";

type Refused = EndedCopyRefusal;
const refuse = (code: Refused["code"], reason: string): Refused => ({ ok: false, code, reason });

const CHANGED = "This copy changed since you looked. Check it again.";
const NOT_ENDED = "This isn't a copy of a share that ended.";
const STILL_SHARED = "This share is open for your account again, so its copy stays.";
const UNVERIFIED =
  "dohc can't confirm that this share ended. Connect to its server with the account that opened it, then try again.";
const WRONG_FOLDER =
  "dohc can't tell that the folder in the list is still the copy it made. It may have been moved, replaced or linked. dohc left it alone. You can still remove it from the list.";
const DAMAGED =
  "dohc can't read this copy's share record, so it left the copy alone. You can still remove it from the list.";
const BUSY = "dohc is already changing this copy. Wait a moment, then try again.";
const UPDATING = "dohc is updating what you can see in this copy. Wait for it to finish.";
const failed = (what: string) =>
  `dohc couldn't move ${what} to the trash, so nothing changed. Close programs using this folder, then try again.`;
const left = (what: string) =>
  `dohc couldn't move ${what} to the trash. The files are where they were, and this copy no longer belongs to the share. Close programs using this folder, then try again.`;
const paused = (what: string) =>
  `dohc couldn't move ${what} to the trash. The files are where they were, but if the share opens again, this copy won't update until you restart dohc. Close programs using this folder, then try again.`;

interface Observed {
  name: string;
  shareId: string;
  root: string;
  identity: string;
  membership: boolean;
  unsent: UnsentFiles;
  typing: boolean;
  secrets: boolean;
}

export function createEndedCopies(dependencies: {
  findWorkspace(workspaceId: string): RegistryEntry | null;
  listWorkspaces(): readonly RegistryEntry[];
  shareStanding(workspaceId: string, view: ShareViewIdentity): Promise<ShareStanding>;
  // The folder's identity when dohc may move it. See movableWorkspaceFolder.
  folderIdentity(workspace: { workspaceId: string; rootPath: string }): Promise<string | null>;
  isInside(parent: string, child: string): Promise<boolean>;
  unsentFiles(workspace: RegistryEntry): Promise<UnsentFiles>;
  hasTyping(workspaceId: string): Promise<boolean>;
  hasSecrets(workspaceId: string): Promise<boolean>;
  removeSecrets(workspaceId: string): Promise<void>;
  setShareView(workspaceId: string, view: ShareViewIdentity): Promise<void>;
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
    if (!recordedShareSelector(view.grantedSelector)) return refuse("unverified", DAMAGED);
    if (view.rebuild && !view.rebuild.stopped) return refuse("busy", UPDATING);

    const standing = await dependencies.shareStanding(workspaceId, view);
    if (standing === "open") return refuse("still-shared", STILL_SHARED);
    if (standing === "unknown") return refuse("unverified", UNVERIFIED);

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
      unsent,
      typing,
      secrets,
    };
  }

  // Whether the person was shown everything the copy holds now.
  function shown(before: Observed, after: Observed): boolean {
    const listed = new Set([...before.unsent.paths, ...before.unsent.recovery]);
    return (
      before.shareId === after.shareId &&
      before.root === after.root &&
      before.identity === after.identity &&
      (after.unsent.complete || !before.unsent.complete) &&
      [...after.unsent.paths, ...after.unsent.recovery].every((path) => listed.has(path)) &&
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

  // The copy is whole and still the share's.
  async function unmark(workspaceId: string): Promise<void> {
    const view = dependencies.findWorkspace(workspaceId)?.shareView;
    if (!view?.detached) return;
    const { detached: _detached, ...rest } = view;
    await dependencies.setShareView(workspaceId, rest);
  }
  const logUnmarked = (error: unknown) =>
    dependencies.logError("[desktop] could not restore an ended copy's row", error);

  async function act(
    input: EndedCopyActionInput,
    action: "trash" | "keep",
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
      let stopped: Refused | null = null;
      const stop = (refusal: Refused) => {
        stopped = refusal;
        return new Error(refusal.reason);
      };
      try {
        const binding = dependencies.currentBinding(workspaceId);
        // An open copy keeps the folder it was opened in, even when the list's
        // path led somewhere else at the time.
        const nativeRoot = binding.canonicalRootPath;
        if (resolve(nativeRoot) !== resolve(rootPath)) throw stop(refuse("folder", WRONG_FOLDER));
        await dependencies.removePhysicalWorkspace(
          binding,
          async () => {
            // The copy is closed, so nothing of dohc's can write to it now.
            // Another program could still swap the folder between this check
            // and the move, as with every delete in dohc.
            const identity = await dependencies.folderIdentity({ workspaceId, rootPath });
            if (identity !== observed.identity) throw stop(refuse("folder", WRONG_FOLDER));
            const current = () => {
              const view = dependencies.findWorkspace(workspaceId)?.shareView;
              if (view?.ended !== true || view.shareId !== observed.shareId)
                throw stop(refuse("preview-changed", CHANGED));
              return view;
            };
            // Files the person once chose to keep never go back to the share.
            const kept = current().detached === "keep";
            const detached = kept ? "keep" : action;
            step = "moving";
            // A mark left by an earlier try goes before the record it relies on.
            if (!kept) await unmark(workspaceId);
            if (detached === "keep") await dependencies.forgottenShareViews.drop(workspaceId);
            else if (
              !(await dependencies.forgottenShareViews.remember(
                { workspaceId, rootPath },
                current(),
              ))
            )
              throw new Error("This copy's share record could not be saved.");
            try {
              // Read again: the share can open again while the record is saved,
              // and only the mark stops it from resuming.
              await dependencies.setShareView(workspaceId, { ...current(), detached });
              await dependencies.trashItem(
                action === "trash" ? nativeRoot : join(nativeRoot, ".dohc"),
              );
            } catch (error) {
              // The copy is whole. Its record can stay: only a folder outside
              // the list opens by it, and the next action replaces it.
              if (!kept) await unmark(workspaceId).catch(logUnmarked);
              throw error;
            }
            step = "moved";
            // While the row is there, Remove from list can try this again.
            await dependencies.removeSecrets(workspaceId);
          },
          undefined,
          // Typing that never reached a file stays in Notices.
          { keepLocalData: true },
        );
      } catch (error) {
        dependencies.logError("[desktop] could not finish an ended copy's removal", error);
        if (stopped) return stopped;
        if (error instanceof PrivateDraftsKeptError) return refuse("failed", error.message);
        if (step === "moving") {
          const detached = dependencies.findWorkspace(workspaceId)?.shareView?.detached;
          const what = action === "trash" ? "this copy" : "this copy's History";
          const reason = detached === "keep" ? left : detached === "trash" ? paused : failed;
          return refuse("failed", reason(what));
        }
        if (step === "closing")
          return refuse("failed", "dohc couldn't close this copy, so nothing changed. Try again.");
        return {
          ok: true,
          name,
          folder: rootPath,
          warning:
            "The files are where you chose, but dohc couldn't finish. Choose Remove from list to delete the copy's saved secrets and its place in the list.",
        };
      }
      dependencies.removed(workspaceId);
      return { ok: true, name, folder: rootPath };
    });
  }

  return {
    /**
     * Undoes, at startup, the mark of a move to the trash when the copy is
     * whole: dohc stopped before it left, or the person put it back. Keeping
     * the files is a choice to leave the share, so its mark stays.
     */
    async restoreInterrupted(): Promise<void> {
      for (const { workspaceId, rootPath } of dependencies.listWorkspaces()) {
        const marked = () =>
          dependencies.findWorkspace(workspaceId)?.shareView?.detached === "trash";
        if (!marked()) continue;
        await exclusive(workspaceId, async () => {
          const whole = await dependencies
            .folderIdentity({ workspaceId, rootPath })
            .catch(() => null);
          if (whole !== null && marked()) await unmark(workspaceId).catch(logUnmarked);
        });
      }
    },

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
        unsent: observed.unsent.paths.slice(0, ENDED_COPY_LISTED_FILES),
        unsentTotal: observed.unsent.paths.length,
        unsentComplete: observed.unsent.complete,
        recoveryCopies: observed.unsent.recovery.length,
        recoveryFolders: [
          ...new Set(observed.unsent.recovery.map((path) => path.split("/").slice(0, 3).join("/"))),
        ],
        typing: observed.typing,
        secrets: observed.secrets,
        previewToken: token,
      };
    },

    /** Moves the whole folder. */
    trash: (input: EndedCopyActionInput) => act(input, "trash"),

    /**
     * Leaves every file and takes away what made the folder a copy: its
     * `.dohc`, its record and its place in the list. Opened again, the folder
     * is a new workspace with its own id.
     */
    keep: (input: EndedCopyActionInput) => act(input, "keep"),
  };
}

export type EndedCopies = ReturnType<typeof createEndedCopies>;
