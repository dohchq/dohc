import type { WatcherEvent } from "@dohc/workspace-core";
import type { createChatDispatchService } from "../agents/chatDispatchService";
import type { WorkspaceActivityScope } from "../ipc/workspaceActivityBroadcast";
import type { RegistryEntry } from "./registryStore";
import type { WorkspaceActivityOptions } from "./workspaceActivity";
import type {
  createWorkspaceAuthorityOwner,
  WorkspaceAuthorityLease,
} from "./workspaceAuthorityOwner";

export interface DesktopWorkspaceCallbacksDependencies<State> {
  findWorkspace(workspaceId: string): RegistryEntry | null | undefined;
  requireWorkspaceAuthority(workspaceId: string): WorkspaceAuthorityLease<RegistryEntry, State>;
  notifyRenderer(scope?: WorkspaceActivityScope): void;
  readonly workspaceAuthorities: Pick<
    ReturnType<typeof createWorkspaceAuthorityOwner<RegistryEntry, State>>,
    "withAuthority"
  >;
  readonly chatDispatchService: Pick<ReturnType<typeof createChatDispatchService>, "scanWorkspace">;
  collectionAutomationsOf(state: State): {
    handleWatcherEvents(events: readonly WatcherEvent[]): void;
    resyncFileObservation?(): Promise<void>;
  };
}

export function createDesktopWorkspaceCallbacks<State>(
  dependencies: DesktopWorkspaceCallbacksDependencies<State>,
) {
  const { findWorkspace, requireWorkspaceAuthority, notifyRenderer } = dependencies;

  function withWorkspaceAttachment<Result>(
    workspace: { workspaceId: string; attachmentId?: symbol },
    work: (lease: WorkspaceAuthorityLease<RegistryEntry, State>) => Result,
  ): Result | undefined {
    if (!findWorkspace(workspace.workspaceId)) return undefined;
    let lease: WorkspaceAuthorityLease<RegistryEntry, State>;
    try {
      lease = requireWorkspaceAuthority(workspace.workspaceId);
    } catch {
      return undefined;
    }
    try {
      if (
        workspace.attachmentId !== undefined &&
        lease.binding.attachmentId !== workspace.attachmentId
      ) {
        return undefined;
      }
      return work(lease);
    } finally {
      lease.release();
    }
  }

  function withWorkspaceAttachmentAsync<Result>(
    workspace: { workspaceId: string; attachmentId?: symbol },
    work: (lease: WorkspaceAuthorityLease<RegistryEntry, State>) => Result | Promise<Result>,
  ): Promise<Result> {
    return dependencies.workspaceAuthorities.withAuthority(workspace.workspaceId, (lease) => {
      if (
        workspace.attachmentId !== undefined &&
        lease.binding.attachmentId !== workspace.attachmentId
      ) {
        throw new Error("This workspace was closed. Open it again.");
      }
      return work(lease);
    });
  }

  /** Tells chat, run and sync views to read again. Never for a change that may have written a file. */
  function notifyStatusChanged(workspace: { workspaceId: string; attachmentId?: symbol }): void {
    withWorkspaceAttachment(workspace, () =>
      notifyRenderer({ workspaceId: workspace.workspaceId, chatChanged: true, paths: [] }),
    );
  }

  function createRelayOnChange(workspace: {
    workspaceId: string;
    rootPath: string;
    attachmentId?: symbol;
  }) {
    return ({ files }: { files: boolean }) => {
      withWorkspaceAttachment(workspace, () => {
        if (files) notifyRenderer({ workspaceId: workspace.workspaceId, pathSetChanged: false });
        else notifyStatusChanged(workspace);
        void withWorkspaceAttachmentAsync(workspace, () =>
          dependencies.chatDispatchService.scanWorkspace(workspace.workspaceId),
        ).catch((error) => {
          console.error("[desktop] relay dispatch scan:", error);
        });
      });
    };
  }

  const onWatcherBatch: NonNullable<WorkspaceActivityOptions["onWatcherBatch"]> = (
    workspace,
    events,
  ) => {
    withWorkspaceAttachment(workspace, (lease) => {
      dependencies.collectionAutomationsOf(lease.state).handleWatcherEvents(events);
    });
  };

  const onObservationResync: NonNullable<WorkspaceActivityOptions["onObservationResync"]> = (
    workspace,
  ) =>
    withWorkspaceAttachmentAsync(workspace, (lease) =>
      dependencies.collectionAutomationsOf(lease.state).resyncFileObservation?.(),
    );

  return {
    withWorkspaceAttachment,
    withWorkspaceAttachmentAsync,
    notifyStatusChanged,
    createRelayOnChange,
    onWatcherBatch,
    onObservationResync,
  };
}
