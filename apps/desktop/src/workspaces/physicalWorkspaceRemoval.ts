import type {
  createWorkspaceAuthorityOwner,
  WorkspaceAuthorityBinding,
} from "./workspaceAuthorityOwner";
import type { ShareStanding } from "./endedCopy";
import type { ForgottenShareViews } from "./forgottenShareViews";
import type { ShareViewIdentity } from "./registryStore";
import { unprovenPrivateDraftGate, type PrivateDraftRemovalGate } from "./privateDraftLifecycle";

// A listed workspace whose folder is gone has nothing open to close.
export interface MissingWorkspace {
  readonly workspaceId: string;
  readonly registeredRootPath: string;
  // Throws when the folder is back, so it closes the usual way.
  assertMissing(): void;
}

const folderIsMissing = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException | null)?.code ?? "");

export function createPhysicalWorkspaceRemoval<
  Workspace extends { workspaceId: string; rootPath: string },
>(dependencies: {
  retireBinding: ReturnType<
    typeof createWorkspaceAuthorityOwner<Workspace, unknown>
  >["retireBinding"];
  findWorkspace(workspaceId: string): Workspace | null;
  removeWorkspace(workspaceId: string): void;
  removeDrafts(workspaceId: string): Promise<void>;
  removeSecrets?(workspaceId: string): Promise<void>;
  confirmRemoval?(workspaceId: string): Promise<boolean>;
  // Settles the owner's private drafts before the row goes. Without it, a
  // folder that may hold some stays listed.
  privateDrafts?: PrivateDraftRemovalGate;
  onError(workspaceId: string, error: unknown): void;
}) {
  return async function removePhysicalWorkspace(
    binding: WorkspaceAuthorityBinding<Workspace> | MissingWorkspace,
    beforeRegistryRemoval: () => void | Promise<void> = () => undefined,
    // Runs once the person has agreed, before the workspace closes.
    confirmed: () => void | Promise<void> = () => undefined,
    // A join that failed takes its unfinished entry out of the list without
    // asking, because its typing waiting to recover and its saved secrets stay on disk.
    { keepLocalData = false } = {},
  ): Promise<boolean> {
    const missing = "assertMissing" in binding;
    const privateDrafts = await (dependencies.privateDrafts ?? unprovenPrivateDraftGate).begin(
      {
        workspaceId: binding.workspaceId,
        rootPath: missing ? binding.registeredRootPath : binding.canonicalRootPath,
        attachmentId: missing ? null : binding.attachmentId,
      },
      // Nobody is asked while a join is undone or an ended copy goes, so a
      // private draft there stops the removal.
      { review: !keepLocalData },
    );
    if (!privateDrafts) return false;
    try {
      if (
        !keepLocalData &&
        dependencies.confirmRemoval &&
        !(await dependencies.confirmRemoval(binding.workspaceId))
      )
        return false;
      await confirmed();
      await remove(binding, privateDrafts.assertSettled, beforeRegistryRemoval);
    } finally {
      privateDrafts.release();
    }
    if (keepLocalData) return true;
    for (const removeKept of [dependencies.removeDrafts, dependencies.removeSecrets]) {
      try {
        await removeKept?.(binding.workspaceId);
      } catch (error) {
        dependencies.onError(binding.workspaceId, error);
      }
    }
    return true;
  };

  // The last look at the private drafts comes once nothing of dohc's can add
  // one, and before any step that moves the folder or its row.
  async function remove(
    binding: WorkspaceAuthorityBinding<Workspace> | MissingWorkspace,
    assertDraftsSettled: () => Promise<void>,
    beforeRegistryRemoval: () => void | Promise<void>,
  ): Promise<void> {
    const removeBinding = () => {
      const current = dependencies.findWorkspace(binding.workspaceId);
      if (!current || current.rootPath !== binding.registeredRootPath) {
        throw new Error("The workspace registry binding changed before removal completed.");
      }
      dependencies.removeWorkspace(binding.workspaceId);
    };
    if ("assertMissing" in binding) {
      await assertDraftsSettled();
      binding.assertMissing();
      removeBinding();
    } else {
      await dependencies.retireBinding(binding, {
        finalize: async () => {
          await assertDraftsSettled();
          await beforeRegistryRemoval();
        },
        removeBinding,
      });
    }
  }
}

export function createWorkspaceForget<
  Workspace extends { workspaceId: string; rootPath: string; shareView?: ShareViewIdentity },
>(dependencies: {
  currentBinding(workspaceId: string): WorkspaceAuthorityBinding<Workspace>;
  findWorkspace(workspaceId: string): Workspace | null;
  removePhysicalWorkspace: ReturnType<typeof createPhysicalWorkspaceRemoval<Workspace>>;
  forgottenShareViews: Pick<ForgottenShareViews, "remember">;
  // What the server says now about the grant of a copy whose folder is gone.
  shareStanding(workspaceId: string, view: ShareViewIdentity): Promise<ShareStanding>;
  removeSecrets(workspaceId: string): Promise<void>;
  clearNotices(workspaceId: string): void;
  notifyRenderer(): void;
}) {
  // Null when the workspace is listed and its folder is gone.
  function bindingOf(workspaceId: string): WorkspaceAuthorityBinding<Workspace> | null {
    try {
      return dependencies.currentBinding(workspaceId);
    } catch (error) {
      if (folderIsMissing(error)) return null;
      throw error;
    }
  }

  async function forgetMissing(workspaceId: string): Promise<boolean> {
    const workspace = dependencies.findWorkspace(workspaceId);
    if (!workspace) throw new Error("This workspace is not open. Open it again.");
    // Its record needs the folder. Without one, a copy on a drive that comes
    // back would open as a workspace that knows nothing of the open share. The
    // row's own `ended` can be out of date, so the server has to say it, after
    // the person answered: the share can open again while they decide.
    const confirmEnded = async () => {
      const view = dependencies.findWorkspace(workspaceId)?.shareView;
      // Moving or keeping a copy settled its record before any file moved.
      if (!view || view.detached) return;
      const standing =
        view.ended === true ? await dependencies.shareStanding(workspaceId, view) : "open";
      if (standing !== "removed")
        throw new Error(
          standing === "open"
            ? "dohc can't find this copy's folder. Put it back or connect its drive, then try again."
            : "dohc can't find this copy's folder or confirm that its share ended. Connect its drive, or connect to its server with the account that opened it, then try again.",
        );
    };
    return dependencies.removePhysicalWorkspace(
      {
        workspaceId,
        registeredRootPath: workspace.rootPath,
        assertMissing: () => {
          if (bindingOf(workspaceId))
            throw new Error("This workspace changed while this ran. Try again.");
        },
      },
      undefined,
      confirmEnded,
    );
  }

  return async function forgetWorkspace(workspaceId: string): Promise<void> {
    // The person agreed to delete these when they moved or kept the copy. Only
    // this row still names them, so it stays until they are gone.
    if (dependencies.findWorkspace(workspaceId)?.shareView?.detached)
      await dependencies.removeSecrets(workspaceId);
    const binding = bindingOf(workspaceId);
    // A forgotten share view's folder opens as that share again. Its record
    // is saved once the workspace has closed, so it holds the access the
    // share has now, and before its row goes, so a failed write leaves the
    // workspace listed.
    const rememberShareView = async () => {
      const shareView = dependencies.findWorkspace(workspaceId)?.shareView;
      // Moving or keeping a copy already chose its record: none for kept files.
      // Another folder can be at its path by now.
      if (!shareView || shareView.detached) return;
      await dependencies.forgottenShareViews.remember(
        { workspaceId, rootPath: binding!.canonicalRootPath },
        shareView,
      );
    };
    const removed = binding
      ? await dependencies.removePhysicalWorkspace(binding, rememberShareView)
      : await forgetMissing(workspaceId);
    if (!removed) return;
    dependencies.clearNotices(workspaceId);
    dependencies.notifyRenderer();
  };
}
