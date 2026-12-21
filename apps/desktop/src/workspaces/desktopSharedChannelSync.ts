import { signalChatWrite } from "./chatWriteSignals";
import type { EngineWorkspace } from "@dohc/workspace-engine-client/daemon";
import type { CloudCredentials } from "./cloudCredentialStore";
import type { JoinedSharedChannel, RegistryEntry } from "./registryStore";
import type {
  WorkspaceAuthorityLease,
  WorkspaceAuthorityOperation,
} from "./workspaceAuthorityOwner";
import type { createReceivedShareEngineAccess } from "./receivedShareEngineAccess";
import type { EngineRelayWorkspaceClient } from "./engineRelayClient";
import {
  createPassCoverageReporter,
  joinedSharedChannelForTarget,
  relayFetchWithTimeout,
  RELAY_FETCH_TIMEOUT_MS,
  SHARED_CHANNEL_SYNC_PASS_ROWS,
  syncJoinedSharedChannels,
  type SyncJoinedSharedChannelsResult,
} from "./sharedChannels";
import { joinedChannelMatchesCredentials } from "./chatRelayIdentity";
import { runInWorkspaceAuthorityLane } from "./workspaceAuthorityLane";
import { logUnlessClosedCopy } from "./shareViewRebuild";

interface SharedChannelSyncState {
  operationLanes: Map<string, Promise<void>>;
  sharedChannelSyncCursor: string | null;
}

// What one pass did. Freshness callers read `unrefreshed`. The DM sync reads
// `changed`, because only a pass that applied ops gives the cloud engine
// follow-up work, and `failed`, so the renderer can hold its polls.
export interface SharedChannelPassOutcome {
  // Live rows this pass did not leave fresh.
  unrefreshed: number;
  // True when a pull applied new ops, including pages applied before a
  // later failure.
  changed: boolean;
  // True when the pass stopped before its rows finished. A failed row does
  // not count, because one failing share must not hold the others, and
  // neither does work after the rows, such as bookmark projection.
  failed: boolean;
}

function idlePass(unrefreshed: number): SharedChannelPassOutcome {
  return { unrefreshed, changed: false, failed: false };
}

// The rows one pass covers. By default the bounded rotation, with a named
// channel ahead of it. A chat target's pass is split in two so its caller
// waits for its own channel only: `only` covers that channel and leaves the
// rotation where it was, and `rotationWithout` then covers the rotation's
// rows, less the channel `only` just covered. `targetFailedRows` is that
// channel's row when it failed, for the rotation to count as not covered.
type PassRows =
  | { priorityChannelWireId?: string }
  | { only: string }
  | { rotationWithout: string; targetFailedRows: number };

// A pass's outcome with what its rows reported: the live rows it was
// responsible for, the ones it did not reach, and the ones it reached and
// could not sync. A pass that never got to its rows has none.
interface PassResult {
  outcome: SharedChannelPassOutcome;
  live: number;
  uncovered: number;
  failedRows: number;
}

function idleResult(unrefreshed: number): PassResult {
  return { outcome: idlePass(unrefreshed), live: 0, uncovered: 0, failedRows: 0 };
}

export function createDesktopSharedChannelSync<
  State extends SharedChannelSyncState,
  RendererOperation extends WorkspaceAuthorityOperation<RegistryEntry, State>,
>(dependencies: {
  workspaceAuthorities: {
    withAuthority<Result>(
      workspaceId: string,
      work: (lease: WorkspaceAuthorityLease<RegistryEntry, State>) => Result | Promise<Result>,
    ): Promise<Result>;
  };
  findWorkspace(workspaceId: string): RegistryEntry | null;
  warmCredentialCache(): Promise<void>;
  currentCredentialGeneration(): number;
  currentCredentials(): CloudCredentials | null;
  normalizeServerUrl(url: string): string;
  receivedShareEngine: {
    relayForRegistered(
      input: Parameters<
        ReturnType<typeof createReceivedShareEngineAccess>["relayForRegistered"]
      >[0],
    ): Pick<EngineRelayWorkspaceClient, "pullSharedChannel" | "pushSharedChannel">;
  };
  updateWorkspaceSharedChannels(
    workspaceId: string,
    update: (channels: readonly JoinedSharedChannel[]) => readonly JoinedSharedChannel[],
  ): Promise<void>;
  notifyRenderer(input: { workspaceId: string; chatChanged?: true }): void;
  projectPendingChatBookmarksAfterPull(workspaceId: string): Promise<void>;
  linkedChatStoreFor(
    workspace: EngineWorkspace | WorkspaceAuthorityLease<RegistryEntry, State>,
  ): Parameters<typeof joinedSharedChannelForTarget>[0]["store"];
  // Reads the relay's account listing again for a workspace with an ended
  // row the owner may have restored, so the row resumes. Decides for itself
  // whether the recheck is due; a pass only says it saw an ended row.
  recheckRemovedShares?(workspaceId: string): Promise<void>;
}) {
  type AuthorityLease = WorkspaceAuthorityLease<RegistryEntry, State>;
  type Operation = WorkspaceAuthorityOperation<RegistryEntry, State>;
  const {
    workspaceAuthorities,
    findWorkspace,
    warmCredentialCache,
    currentCredentialGeneration,
    currentCredentials,
    normalizeServerUrl,
    receivedShareEngine,
    updateWorkspaceSharedChannels,
    notifyRenderer,
    projectPendingChatBookmarksAfterPull,
    linkedChatStoreFor,
    recheckRemovedShares,
  } = dependencies;
  const reportSharedChannelPassCoverage = createPassCoverageReporter((message) =>
    console.info(message),
  );

  function runWorkspacePass(workspaceId: string, rows: PassRows): Promise<PassResult> {
    return workspaceAuthorities.withAuthority(workspaceId, (lease) =>
      runInWorkspaceAuthorityLane(lease, "shared-channels", () =>
        runSharedChannelSyncPass(lease, rows),
      ),
    );
  }

  function runWorkspaceSharedChannelPass(
    workspaceId: string,
    priorityChannelWireId?: string,
  ): Promise<SharedChannelPassOutcome> {
    return runWorkspacePass(workspaceId, { priorityChannelWireId }).then((pass) => pass.outcome);
  }

  // The rotation each workspace still owes a chat target's pass. One at a
  // time: a target named while one waits or runs adds none, because the rows
  // that one covers are the rows another would.
  const rotationsAfterTarget = new Map<string, Promise<void>>();

  // Covers the rotation's rows after a chat target's own channel, without
  // its caller waiting. It holds the workspace's authority like any pass, so
  // closing the workspace stops it at its next row and waits for it. False
  // when another target's rotation already waits or runs, and none starts.
  function continueRotationAfterTarget(
    workspaceId: string,
    coveredChannelWireId: string,
    targetFailedRows: number,
  ): boolean {
    if (rotationsAfterTarget.has(workspaceId)) return false;
    const rotation = (async () => {
      await runWorkspacePass(workspaceId, {
        rotationWithout: coveredChannelWireId,
        targetFailedRows,
      });
    })()
      .catch(logUnlessClosedCopy("[desktop] shared channel sync:"))
      .finally(() => {
        if (rotationsAfterTarget.get(workspaceId) === rotation)
          rotationsAfterTarget.delete(workspaceId);
      });
    rotationsAfterTarget.set(workspaceId, rotation);
    return true;
  }

  // A chat target's own pass that has not reached the lane's front yet, by
  // workspace and channel. A target named meanwhile joins it: the pass has
  // read nothing from the relay yet, so it brings what that target needs too.
  // Once it starts, the next target for the channel gets a pass of its own.
  // So a channel has one pass running and one waiting at most, however many
  // threads of it are read or written while the relay stalls.
  // What follows the pass, the rotation or its report, belongs to the pass
  // and happens once, however many targets joined it.
  const waitingTargetPasses = new Map<string, Promise<SharedChannelPassOutcome>>();

  function syncWorkspaceTargetChannel(
    workspaceId: string,
    channelWireId: string,
  ): Promise<SharedChannelPassOutcome> {
    const key = `${workspaceId}\0${channelWireId}`;
    const waiting = waitingTargetPasses.get(key);
    if (waiting) return waiting;
    const started = () => {
      if (waitingTargetPasses.get(key) === pass) waitingTargetPasses.delete(key);
    };
    const pass: Promise<SharedChannelPassOutcome> = syncTargetChannelFirst(
      workspaceId,
      channelWireId,
      async () =>
        await workspaceAuthorities.withAuthority(workspaceId, (lease) =>
          runInWorkspaceAuthorityLane(lease, "shared-channels", () => {
            started();
            return runSharedChannelSyncPass(lease, { only: channelWireId });
          }),
        ),
    );
    waitingTargetPasses.set(key, pass);
    // A pass refused before it started, as for a closed workspace, never ran `started`.
    void pass.then(started, started);
    return pass;
  }

  // A chat target's channel alone, then the rotation behind the caller's
  // back. A target named while a rotation waits or runs starts none, and
  // neither does a pass that stopped before its rows or had no other row.
  async function syncTargetChannelFirst(
    workspaceId: string,
    channelWireId: string,
    run: () => Promise<PassResult>,
  ): Promise<SharedChannelPassOutcome> {
    const rotationOwed = !rotationsAfterTarget.has(workspaceId);
    const pass = await run();
    const rotationStarted =
      rotationOwed &&
      !pass.outcome.failed &&
      pass.uncovered > 0 &&
      continueRotationAfterTarget(workspaceId, channelWireId, pass.failedRows);
    // No rotation of this pass's own follows to report what it left behind:
    // its own row, or nothing when the channel was the only row.
    if (!rotationStarted && pass.live > 0 && (pass.failedRows > 0 || pass.uncovered === 0))
      reportSharedChannelPassCoverage({
        workspaceId,
        live: pass.live,
        uncovered: pass.failedRows,
        passRows: SHARED_CHANNEL_SYNC_PASS_ROWS,
      });
    return pass.outcome;
  }

  // Resolves to the live rows this pass did not reach, so an awaited caller can
  // say so in its own response.
  async function syncWorkspaceSharedChannels(
    workspaceId: string,
    priorityChannelWireId?: string,
  ): Promise<number> {
    return (await runWorkspaceSharedChannelPass(workspaceId, priorityChannelWireId)).unrefreshed;
  }

  function runRendererSharedChannelPass(
    operation: RendererOperation,
    priorityChannelWireId?: string,
  ): Promise<SharedChannelPassOutcome> {
    return runRendererPass(operation, { priorityChannelWireId }).then((pass) => pass.outcome);
  }

  function runRendererPass(operation: RendererOperation, rows: PassRows): Promise<PassResult> {
    return runInWorkspaceAuthorityLane(operation, "shared-channels", () =>
      runSharedChannelSyncPass(operation, rows),
    );
  }

  async function syncRendererWorkspaceSharedChannels(
    operation: RendererOperation,
    priorityChannelWireId?: string,
  ): Promise<number> {
    return (await runRendererSharedChannelPass(operation, priorityChannelWireId)).unrefreshed;
  }

  // A pass triggered by a write must cover the share that was written, whatever
  // the rotation would have reached. The trigger knows the chat target,
  // not the share, so resolve it here through the same registry lookup the write
  // gate uses. An unresolved target simply syncs without a priority.
  //
  // A resolved target resolves this once its own channel has synced. The
  // rotation's rows follow in the background, so opening one channel never
  // waits on the others. It resolves to the live rows not yet refreshed then.
  async function syncSharedChannelsForChatTarget(
    workspaceId: string,
    target?: { channelId: string } | { threadId: string },
  ): Promise<number> {
    const entry = findWorkspace(workspaceId);
    if (!entry) return 0;
    return workspaceAuthorities.withAuthority(workspaceId, async (lease) => {
      lease.assertCurrent();
      if (!target) return await syncWorkspaceSharedChannels(workspaceId);
      let joinedChannel: JoinedSharedChannel | null;
      try {
        joinedChannel = await joinedSharedChannelForTarget({
          workspaceId,
          sharedChannels: entry.sharedChannels,
          store: linkedChatStoreFor(lease),
          target,
        });
        lease.assertCurrent();
      } catch {
        // The lookup failed. That says nothing about the target, so an ordinary
        // pass is safer than treating the channel as local.
        return await syncWorkspaceSharedChannels(workspaceId);
      }
      if (!joinedChannel || joinedChannel.ended === true) return 0;
      return (await syncWorkspaceTargetChannel(workspaceId, joinedChannel.channelWireId))
        .unrefreshed;
    });
  }

  async function syncRendererSharedChannelsForChatTarget(
    operation: RendererOperation,
    target?: { channelId: string } | { threadId: string },
  ): Promise<SharedChannelPassOutcome> {
    operation.assertCurrent();
    const workspace = operation.workspace;
    if (!target) return runRendererSharedChannelPass(operation);
    let joinedChannel: JoinedSharedChannel | null;
    try {
      joinedChannel = await joinedSharedChannelForTarget({
        workspaceId: workspace.workspaceId,
        sharedChannels: workspace.sharedChannels,
        store: linkedChatStoreFor(workspace),
        target,
      });
      operation.assertCurrent();
    } catch {
      return runRendererSharedChannelPass(operation);
    }
    if (!joinedChannel || joinedChannel.ended === true) return idlePass(0);
    // The rotation outlives this operation, so it runs under the workspace's
    // own authority.
    return syncTargetChannelFirst(workspace.workspaceId, joinedChannel.channelWireId, () =>
      runRendererPass(operation, { only: joinedChannel.channelWireId }),
    );
  }

  // A pass with no rows to cover left nothing behind. Clearing the remainder this
  // workspace last reported keeps a returning partial pass from being deduped
  // against a report from before the rows went away.
  function reportSharedChannelPassCoveredEverything(workspaceId: string): void {
    reportSharedChannelPassCoverage({
      workspaceId,
      live: 0,
      uncovered: 0,
      passRows: SHARED_CHANNEL_SYNC_PASS_ROWS,
    });
  }

  async function runSharedChannelSyncPass(
    authority: AuthorityLease | Operation,
    rows: PassRows,
  ): Promise<PassResult> {
    const only = "only" in rows ? rows.only : undefined;
    const rotationWithout = "rotationWithout" in rows ? rows.rotationWithout : undefined;
    const targetFailedRows = "rotationWithout" in rows ? rows.targetFailedRows : 0;
    const priorityChannelWireId =
      only ?? ("priorityChannelWireId" in rows ? rows.priorityChannelWireId : undefined);
    const binding = "binding" in authority ? authority.binding : null;
    const operation: Operation | null = binding === null ? (authority as Operation) : null;
    const workspaceId = operation ? operation.workspace.workspaceId : binding!.workspaceId;
    let requestCredentialGeneration: number | null = null;
    const assertRequestCurrent = (): void => {
      authority.assertCurrent();
      if (
        operation &&
        requestCredentialGeneration !== null &&
        currentCredentialGeneration() !== requestCredentialGeneration
      ) {
        throw new Error("Your server session changed. Try again.");
      }
    };
    // Live rows this pass is responsible for. A pass that dies before finishing —
    // or never starts, because the account is signed out — refreshed none of them,
    // and must say so rather than report a clean sweep. Seeded before the
    // credential work so a rejection there still knows the count.
    let liveRows = 0;
    // What the rows reported, kept for the catch below: the registry write and
    // bookmark projection after the rows can fail without undoing applied ops.
    let progress: SyncJoinedSharedChannelsResult | null = null;
    try {
      authority.assertCurrent();
      let current: RegistryEntry | null = operation
        ? operation.workspace
        : findWorkspace(workspaceId);
      // An ended row the relay ended may be one the owner has since put
      // back. Ask before this pass decides the row is not its work.
      if (
        recheckRemovedShares &&
        current?.sharedChannels?.some((channel) => channel.ended === true && channel.left !== true)
      ) {
        await recheckRemovedShares(workspaceId);
        authority.assertCurrent();
        current = findWorkspace(workspaceId) ?? current;
      }
      const entry = current
        ? {
            ...current,
            attachmentId: operation ? operation.workspace.attachmentId : binding!.attachmentId,
            rootPath: operation ? current.rootPath : binding!.canonicalRootPath,
          }
        : null;
      // The registry, unfiltered: the pass needs a row's place even after the row
      // stops being syncable, or a revoked cursor sends the rotation back to the
      // front. Only `channels` below is filtered down to the work set.
      const registryOrder = entry?.sharedChannels ?? [];
      const channels = registryOrder.filter((channel) => !channel.ended);
      if (!entry || channels.length === 0) {
        reportSharedChannelPassCoveredEverything(workspaceId);
        return idleResult(0);
      }
      liveRows = channels.length;
      await warmCredentialCache();
      requestCredentialGeneration = currentCredentialGeneration();
      assertRequestCurrent();
      const syncCredentials = currentCredentials();
      // Signed out, or signed in to a server this workspace does not sync with:
      // the rows are joined and none of them got refreshed.
      if (!syncCredentials?.relayUrl) return idleResult(liveRows);
      const relayUrl = syncCredentials.relayUrl;
      // A joined channel syncs only for the relay account that joined it.
      const matching = channels.filter((channel) =>
        joinedChannelMatchesCredentials(channel, syncCredentials),
      );
      // No row belongs to this account's relay, so no row is in this pass's remit
      // — nothing was left behind by a bound, and nothing can be.
      if (matching.length === 0) {
        reportSharedChannelPassCoveredEverything(workspaceId);
        return idleResult(0);
      }
      liveRows = matching.length;
      // The rotation's work set. The registry keeps the skipped channel's
      // place, so the rows after it come up in the order they always would.
      const rotationRows =
        rotationWithout === undefined
          ? matching
          : matching.filter((channel) => channel.channelWireId !== rotationWithout);
      // The rows a target's pass left for this one have since gone.
      if (rotationRows.length === 0) return idleResult(0);
      liveRows = rotationRows.length;
      const relay = {
        baseUrl: normalizeServerUrl(relayUrl),
        token: syncCredentials.token,
        fetch: relayFetchWithTimeout(RELAY_FETCH_TIMEOUT_MS),
      };
      const daemonRelay = receivedShareEngine.relayForRegistered({
        ...entry,
        relay,
      });
      const result = await syncJoinedSharedChannels({
        rootDir: entry.rootPath,
        workspaceId: entry.workspaceId,
        relay,
        channels: rotationRows,
        registryOrder,
        // A target's own channel is covered on top of the rotation's rows, so
        // covering it alone spends none of them and leaves the cursor in place.
        passRows: only === undefined ? SHARED_CHANNEL_SYNC_PASS_ROWS : 0,
        resumeAfterChannelWireId: authority.state.sharedChannelSyncCursor ?? undefined,
        priorityChannelWireId,
        pull: async (input) => {
          assertRequestCurrent();
          let signalled = false;
          const pulled = await daemonRelay.pullSharedChannel({
            shareId: input.shareId,
            channelWireId: input.channelWireId,
            onApplied: () => {
              input.onApplied();
              signalled = true;
              signalChatWrite(workspaceId);
            },
          });
          assertRequestCurrent();
          if (pulled.applied > 0 && !signalled) signalChatWrite(workspaceId);
          return pulled;
        },
        push: async (input) => {
          assertRequestCurrent();
          const pushed = await daemonRelay.pushSharedChannel({
            shareId: input.shareId,
            channelWireId: input.channelWireId,
          });
          assertRequestCurrent();
          return pushed;
        },
      });
      progress = result;
      assertRequestCurrent();
      if (result.resumeAfterChannelWireId === null) {
        authority.state.sharedChannelSyncCursor = null;
      } else {
        authority.state.sharedChannelSyncCursor = result.resumeAfterChannelWireId;
      }
      // Rows this pass did not leave fresh: the ones the rotation never reached,
      // plus the ones it reached and could not sync.
      const unrefreshed = result.uncovered + result.failedRows;
      // A target's own channel is the start of a pass. The rotation that
      // follows it reports what the two left behind, the channel's own row
      // with them, and syncTargetChannelFirst reports when none follows.
      if (only === undefined)
        reportSharedChannelPassCoverage({
          workspaceId,
          live: matching.length,
          uncovered: unrefreshed + targetFailedRows,
          passRows: SHARED_CHANNEL_SYNC_PASS_ROWS,
        });
      if (result.endedShareIds.length > 0 || result.readOnlyShareIds.length > 0) {
        const ended = new Set(result.endedShareIds);
        // A read-write grant that turned out read-only on push (flipped or
        // recorded stale) downgrades the registry row too: the renderer's
        // composer honesty keys off `joined.access`, and a corrected row stops
        // every future pass from re-attempting the same doomed push.
        const readOnly = new Set(result.readOnlyShareIds);
        await updateWorkspaceSharedChannels(workspaceId, (channels) => {
          assertRequestCurrent();
          return channels.map((channel) => {
            if (ended.has(channel.shareId)) return { ...channel, ended: true };
            if (readOnly.has(channel.shareId)) return { ...channel, access: "read-only" as const };
            return channel;
          });
        });
        assertRequestCurrent();
      }
      if (result.changed || result.endedShareIds.length > 0 || result.readOnlyShareIds.length > 0) {
        assertRequestCurrent();
        notifyRenderer({ workspaceId, chatChanged: true });
      }
      if (result.changed) {
        assertRequestCurrent();
        await projectPendingChatBookmarksAfterPull(workspaceId);
        assertRequestCurrent();
      }
      return {
        outcome: { unrefreshed, changed: result.changed, failed: false },
        live: matching.length,
        uncovered: result.uncovered,
        failedRows: result.failedRows,
      };
    } catch (error) {
      if (operation) assertRequestCurrent();
      console.error(`[desktop] shared channel sync failed for ${workspaceId}:`, error);
      return {
        outcome: {
          unrefreshed: liveRows,
          changed: progress?.changed ?? false,
          failed: progress === null,
        },
        // The rows finished if the work after them is what failed.
        live: progress ? liveRows : 0,
        uncovered: progress?.uncovered ?? 0,
        failedRows: progress?.failedRows ?? 0,
      };
    }
  }

  return {
    runWorkspaceSharedChannelPass,
    syncWorkspaceSharedChannels,
    syncRendererWorkspaceSharedChannels,
    syncSharedChannelsForChatTarget,
    syncRendererSharedChannelsForChatTarget,
  };
}
