import type { ActiveAgentRun } from "../agents/activeAgentRun";
import {
  createWorkspaceActivity,
  WorkspaceActivityState,
  type ActivityWorkspace,
  type WorkspaceActivityOptions,
} from "./workspaceActivity";

export const idleObservation: WorkspaceActivityOptions["observationFor"] = () => ({
  ready: Promise.resolve(),
  stop: async () => {},
  pulledPaths: async () => {},
  pullStarting: () => {},
  pullFinished: () => {},
  retry: async () => {},
});

/** Test-only registry adapter for the single-attachment activity service. */
export function createInMemoryWorkspaceActivity(
  notify: (scope?: { workspaceId: string }) => void,
  options: Partial<WorkspaceActivityOptions> = {},
) {
  const service = createWorkspaceActivity(notify, { observationFor: idleObservation, ...options });
  let state = new WorkspaceActivityState();
  let current: ActivityWorkspace | undefined;
  const opened = (id: string) => {
    if (!current || current.workspaceId !== id) throw new Error("This workspace is not open.");
    return current;
  };
  function openedState(id: string) {
    opened(id);
    return state;
  }

  return {
    open(workspace: ActivityWorkspace) {
      current = workspace;
      return service.open(workspace, state);
    },
    close: (id: string, options?: Parameters<typeof service.close>[2]) =>
      service.close(opened(id), state, options),
    getStatus: (id: string) => service.getStatus(opened(id), state),
    checkFolderNow: (id: string) => service.checkFolderNow(openedState(id)),
    listOpenWorkspaceIds: () => (current && service.isOpen(state) ? [current.workspaceId] : []),
    queueCloudSync: (id: string) => service.queueCloudSync(openedState(id)),
    drainRecorded: (id: string) => service.drainRecorded(openedState(id)),
    claimAgentRun: (id: string, run: ActiveAgentRun, expectedRootPath?: string, secret?: string) =>
      service.claimAgentRun(opened(id), state, run, expectedRootPath, secret),
    clearAgentRun: (id: string, runId: string, expectedRootPath?: string) =>
      service.clearAgentRun(openedState(id), runId, expectedRootPath),
    hasAgentRun: (id: string, expectedRootPath?: string) =>
      service.hasAgentRun(openedState(id), expectedRootPath),
    agentRunSlot: (id: string) => service.agentRunSlot(openedState(id)),
    async stopAll() {
      await service.stop(state);
      state = new WorkspaceActivityState();
      current = undefined;
    },
  };
}
