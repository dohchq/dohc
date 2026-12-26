import { randomUUID } from "node:crypto";
import {
  CHATS_METHOD,
  ChatsLiveAdapter,
  type ChatDispatchClaim,
  type ChatRecoveriesPage,
  type ChatRunMessagesPage,
} from "@dohc/workspace-engine-client";
import type { AgentRunRecord, ThreadDispatchPauseState } from "@dohc/workspace-contracts/engine";
import type {
  EngineWorkspace,
  EngineWorkspaceSessions,
} from "@dohc/workspace-engine-client/daemon";
import { RUN_ID_LOG_TOKEN, type ChatDispatchRecovery } from "./chatDispatchService";
import {
  AGENT_DISPATCH_RPC_DEADLINE_MS,
  type AgentDispatchRequestOptions,
  type AwaitableAgentDispatchStore,
} from "./awaitableAgentDispatchStore";

export interface LiveAgentDispatchStoreHandle {
  store: AwaitableAgentDispatchStore;
  requeueFailedTrigger(input: {
    workspaceId: string;
    triggerMessageId: string;
    retryCoveredMessageId?: string;
    agentId: string;
    runId: string;
  }): Promise<boolean>;
  listFailedRunRecoveries(workspaceId: string, threadId?: string): Promise<ChatDispatchRecovery[]>;
  close(): Promise<void>;
}

const deadline = { deadlineMs: AGENT_DISPATCH_RPC_DEADLINE_MS };
async function* pages<Page extends { nextCursor?: string | null }>(
  read: (input: { pageLimit: number; cursor?: string }) => Promise<Page>,
) {
  let cursor: string | undefined;
  do {
    const page = await read({ pageLimit: 500, ...(cursor !== undefined ? { cursor } : {}) });
    yield page;
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
}

async function collect<Page, Row>(
  source: AsyncIterable<Page>,
  rows: (page: Page) => Row[],
): Promise<Row[]> {
  const all: Row[] = [];
  for await (const page of source) all.push(...rows(page));
  return all;
}

export function createLiveAgentDispatchStore(
  workspace: EngineWorkspace,
  sessions: EngineWorkspaceSessions,
  options: {
    createRunId?: () => string;
    runWithAuthority?<Result>(work: () => Promise<Result>): Promise<Result>;
  } = {},
): LiveAgentDispatchStoreHandle {
  const createRunId = options.createRunId ?? (() => `run_${randomUUID()}`);
  const runWithAuthority =
    options.runWithAuthority ?? (async <Result>(work: () => Promise<Result>) => await work());
  let unresolvedRunId: string | undefined;
  const assertWorkspaceId = (workspaceId: string): void => {
    if (workspaceId !== workspace.workspaceId) {
      throw new Error(`Workspace ${workspaceId} does not match this dispatch store.`);
    }
  };

  const invoke = async <T>(
    operation: (adapter: ChatsLiveAdapter) => Promise<T>,
    invokeOptions: {
      runId?: string;
      retryTransportErrors?: boolean;
    } = {},
  ): Promise<T> =>
    await runWithAuthority(
      async () =>
        await sessions.run(
          workspace,
          async ({ client, workspace: handle }) => {
            const adapter = new ChatsLiveAdapter(client, handle, {
              workspaceId: workspace.workspaceId,
              ...(invokeOptions.runId
                ? {
                    createId: (kind) =>
                      kind === "run" ? invokeOptions.runId! : `${kind}-${randomUUID()}`,
                  }
                : {}),
            });
            return await operation(adapter);
          },
          {
            retryTransportErrors: invokeOptions.retryTransportErrors,
          },
        ),
    );

  function requestFor<T>(
    workspaceId: string,
    operation: (adapter: ChatsLiveAdapter) => Promise<T>,
  ) {
    assertWorkspaceId(workspaceId);
    return invoke(operation, { retryTransportErrors: true });
  }

  const pendingPages = (adapter: ChatsLiveAdapter) =>
    pages((input) => adapter.request(CHATS_METHOD.dispatchListPending, input, deadline));

  const claimPending = async (
    workspaceId: string,
    claimOptions: Parameters<AwaitableAgentDispatchStore["claimNextPending"]>[1],
    unresolvedOnly = false,
  ): Promise<ChatDispatchClaim | null> => {
    assertWorkspaceId(workspaceId);
    if (unresolvedOnly && !unresolvedRunId) return null;
    const runId = unresolvedRunId ?? createRunId();
    unresolvedRunId = runId;
    const claim = await invoke(
      async (adapter) =>
        await adapter.request(
          CHATS_METHOD.dispatchClaimNextPending,
          {
            runId,
            ...claimOptions,
            ...(claimOptions.logPath
              ? {
                  logPath: claimOptions.logPath.replaceAll(RUN_ID_LOG_TOKEN, runId),
                }
              : {}),
          },
          deadline,
        ),
      { runId, retryTransportErrors: true },
    );
    if (unresolvedRunId === runId) {
      unresolvedRunId = undefined;
    }
    return claim;
  };

  const store: AwaitableAgentDispatchStore = {
    recordTrigger: async (input) =>
      await invoke(async (adapter) => await adapter.recordTrigger(input)),
    claimNextPending: async (workspaceId, claimOptions) =>
      await claimPending(workspaceId, claimOptions),
    resolveUncertainClaim: async (workspaceId, claimOptions) =>
      await claimPending(workspaceId, claimOptions, true),
    failPendingForThread: async (input) =>
      await requestFor(input.workspaceId, (adapter) =>
        adapter.request(
          CHATS_METHOD.dispatchFailPendingForThread,
          {
            threadId: input.threadId,
            agentId: input.agentId,
            reason: input.reason,
          },
          deadline,
        ),
      ),
    coverDeliveredRequests: async (input) =>
      await requestFor(input.workspaceId, (adapter) =>
        adapter.request(
          CHATS_METHOD.dispatchCoverDelivered,
          { runId: input.runId, messageIds: input.messageIds },
          deadline,
        ),
      ),
    completeRun: async (input) =>
      await invoke(
        async (adapter) => {
          await adapter.request(CHATS_METHOD.dispatchComplete, input, deadline);
          const completed = await adapter.request(
            CHATS_METHOD.dispatchGetRunRecord,
            { runId: input.runId },
            deadline,
          );
          if (!completed) {
            throw new Error(
              "The daemon acknowledged completion but did not return the run record.",
            );
          }
          return completed as AgentRunRecord;
        },
        { retryTransportErrors: true },
      ),
    failRun: async (input) =>
      await invoke(
        async (adapter) => {
          await adapter.request(CHATS_METHOD.dispatchFail, input, deadline);
          const failed = await adapter.request(
            CHATS_METHOD.dispatchGetRunRecord,
            { runId: input.runId },
            deadline,
          );
          if (!failed) {
            throw new Error("The daemon acknowledged failure but did not return the run record.");
          }
          return failed as AgentRunRecord;
        },
        { retryTransportErrors: true },
      ),
    listPending: async (workspaceId) =>
      requestFor(workspaceId, (adapter) =>
        collect(pendingPages(adapter), (page) => page.dispatches),
      ),
    openRuns: async (workspaceId) =>
      requestFor(workspaceId, (adapter) =>
        collect(
          pages((input) => adapter.request(CHATS_METHOD.dispatchOpenRuns, input, deadline)),
          (page) => page.claims,
        ),
      ),
    markFailureHandled: async (runId) =>
      (await invoke(
        (adapter) => adapter.request(CHATS_METHOD.dispatchMarkFailureHandled, { runId }, deadline),
        { retryTransportErrors: true },
      )) as AgentRunRecord,
    recentDispatchCount: async (input) =>
      await requestFor(input.workspaceId, (adapter) =>
        adapter.request(
          CHATS_METHOD.dispatchRecentCount,
          {
            threadId: input.threadId,
            sinceMs: input.sinceMs,
          },
          deadline,
        ),
      ),
    recordRunMessage: async (input, requestOptions?: AgentDispatchRequestOptions) =>
      await invoke(
        async (adapter) =>
          await adapter.request(
            CHATS_METHOD.dispatchRecordRunMessage,
            {
              messageId: input.messageId,
              runId: input.runId,
            },
            requestOptions,
          ),
        { retryTransportErrors: requestOptions?.retryTransportErrors },
      ),
    listRunMessages: async (workspaceId, runId) =>
      requestFor(workspaceId, (adapter) =>
        collect(
          pages<ChatRunMessagesPage>((input) =>
            adapter.request(CHATS_METHOD.dispatchListRunMessages, { runId, ...input }, deadline),
          ),
          (page) => page.messageIds,
        ),
      ),
    runIdForMessage: async (workspaceId, messageId) =>
      await invoke(async (adapter) => await adapter.runIdForMessage(workspaceId, messageId)),
    runRecordsForThread: async (workspaceId, threadId, options) =>
      (await invoke(
        async (adapter) => await adapter.runRecordsForThread(workspaceId, threadId, options),
      )) as Record<string, AgentRunRecord>,
    latestRunForThread: async (workspaceId, threadId, agentId) =>
      await invoke(
        async (adapter) => await adapter.latestRunForThread(workspaceId, threadId, agentId),
      ),
    getRunRecord: async (runId, requestOptions?: AgentDispatchRequestOptions) =>
      (await invoke(
        async (adapter) =>
          await adapter.request(CHATS_METHOD.dispatchGetRunRecord, { runId }, requestOptions),
        { retryTransportErrors: requestOptions?.retryTransportErrors },
      )) as AgentRunRecord | null,
    setThreadDispatchPaused: async (input) =>
      (await requestFor(input.workspaceId, (adapter) =>
        adapter.request(
          CHATS_METHOD.dispatchSetThreadPaused,
          {
            threadId: input.threadId,
            paused: input.paused,
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
          },
          deadline,
        ),
      )) as ThreadDispatchPauseState,
    threadDispatchPaused: async (workspaceId, threadId) =>
      await requestFor(workspaceId, (adapter) =>
        adapter.request(CHATS_METHOD.dispatchIsThreadPaused, { threadId }, deadline),
      ),
    getThreadDispatchPauseState: async (workspaceId, threadId) =>
      (await requestFor(workspaceId, (adapter) =>
        adapter.request(CHATS_METHOD.dispatchGetThreadPauseState, { threadId }, deadline),
      )) as ThreadDispatchPauseState | null,
  };

  return {
    store,
    requeueFailedTrigger: async (input) => {
      assertWorkspaceId(input.workspaceId);
      return await invoke(
        async (adapter) => {
          const requeued = await adapter.request(
            CHATS_METHOD.dispatchRequeueFailedTrigger,
            {
              triggerMessageId: input.triggerMessageId,
              runId: input.runId,
            },
            deadline,
          );
          if (requeued) return true;
          // After a lost response the original request may still be stopped.
          // Confirm the request that actually had an attempt left.
          const pendingId = input.retryCoveredMessageId ?? input.triggerMessageId;
          for await (const page of pendingPages(adapter)) {
            if (
              page.dispatches.some(
                (candidate) =>
                  candidate.triggerMessageId === pendingId &&
                  candidate.agentId === input.agentId &&
                  candidate.state === "pending",
              )
            ) {
              return true;
            }
          }
          return false;
        },
        { retryTransportErrors: true },
      );
    },
    listFailedRunRecoveries: async (workspaceId, threadId) =>
      requestFor(workspaceId, (adapter) =>
        collect(
          pages<ChatRecoveriesPage>((input) =>
            adapter.request(
              CHATS_METHOD.dispatchListFailedRunRecoveries,
              { ...(threadId !== undefined ? { threadId } : {}), ...input },
              deadline,
            ),
          ),
          (page) => page.recoveries,
        ),
      ),
    close: async () => await sessions.closeWorkspace(workspace),
  };
}
