import { credentialScopedOperation } from "../workspaces/credentialScopedOperation";
import { shareViewIsPresent } from "../workspaces/shareViewMarker";

export const OWNER_RELAY_SHARE_INACTIVE_MESSAGE =
  "Sharing stopped because this window changed workspaces.";

export function assertOriginalWorkspace(workspace: { shareView?: unknown }): void {
  if (shareViewIsPresent(workspace.shareView)) {
    throw new Error("This is a shared view. Only the original workspace can be shared.");
  }
}

type OwnerRelayShareDependencies<Workspace, Credentials> = {
  remoteForWorkspace(
    workspace: Workspace,
    options?: { allowPaused: boolean },
  ): Promise<{
    credentials: Credentials;
    credentialGeneration: number;
  }>;
  credentialGeneration(): number;
};

export function createOwnerRelayShareOperation<
  Workspace,
  Operation extends { workspace: Workspace; assertCurrent(): void },
  Credentials,
>(dependencies: OwnerRelayShareDependencies<Workspace, Credentials>) {
  return async function ownerRelayShareOperation<Result>(
    operation: Operation,
    work: (
      operation: Operation,
      credentials: Credentials,
      session: ReturnType<typeof credentialScopedOperation>,
    ) => Promise<Result>,
    assertWorkspace?: (workspace: Workspace) => void,
    options?: { allowPaused: boolean },
  ): Promise<Result> {
    operation.assertCurrent();
    assertWorkspace?.(operation.workspace);
    const { credentials, credentialGeneration } = await dependencies.remoteForWorkspace(
      operation.workspace,
      options,
    );
    const session = credentialScopedOperation({
      assertCurrent: () => operation.assertCurrent(),
      capturedGeneration: credentialGeneration,
      currentGeneration: dependencies.credentialGeneration,
    });
    session.assertCurrent();
    return work(operation, credentials, session);
  };
}

export function createOwnerRelayShareHandler<
  Sender,
  Workspace,
  Operation extends { workspace: Workspace; assertCurrent(): void },
  Credentials,
>(
  dependencies: OwnerRelayShareDependencies<Workspace, Credentials> & {
    withWorkspaceOperation<Result>(
      sender: Sender,
      workspaceId: string,
      inactiveMessage: string,
      work: (operation: Operation) => Promise<Result>,
    ): Promise<Result>;
  },
) {
  const read = createOwnerRelayShareOperation<Workspace, Operation, Credentials>(dependencies);
  return function ownerRelayShareHandler<Result>(
    sender: Sender,
    workspaceId: string,
    work: (
      operation: Operation,
      credentials: Credentials,
      session: ReturnType<typeof credentialScopedOperation>,
    ) => Promise<Result>,
    assertWorkspace?: (workspace: Workspace) => void,
    options?: { allowPaused: boolean },
  ): Promise<Result> {
    return dependencies.withWorkspaceOperation(
      sender,
      workspaceId,
      OWNER_RELAY_SHARE_INACTIVE_MESSAGE,
      (operation) => read(operation, work, assertWorkspace, options),
    );
  };
}

/**
 * Sends what sync recorded before an action the server judges by it: hosting
 * notes for editing, which needs their live-editing history, a canvas share,
 * which needs its Room, and a share's webhook check, which needs the list
 * folders the share will meet. Waits at most 10 s: a push that fails or takes
 * longer lets the action go ahead without it.
 */
export async function pushRecordedFirst(
  push: () => Promise<void>,
  before = "live hosting",
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve()
        .then(push)
        .catch((error: unknown) => console.warn(`[desktop] sync before ${before} failed:`, error)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
