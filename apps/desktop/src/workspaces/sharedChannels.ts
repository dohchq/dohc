import {
  RelayApiVersionError,
  type RelayApiUpdate,
  ShareUnavailableError,
  SharedChannelReadOnlyError,
  type PullSharedChannelResult,
  type PushSharedChannelResult,
  type SyncRelayConnection,
} from "@dohc/workspace-contracts/relay";
import {
  RELAY_API_VERSION,
  RELAY_API_VERSION_HEADER,
} from "@dohc/workspace-contracts/relay-values";
import type { JoinedChannelAnswer } from "../ipc/bridgeContract";
import type { JoinedSharedChannel } from "./registryStore";

// Shared channels: the desktop's refresh pass over a bounded window of
// the shared channels a workspace has joined: push the member's locally-authored
// channel ops through the share's member-append route, then pull everyone else's.
// Best-effort by design: one failing share never blocks the others (or the
// workspace's own sync pass), and a revoked share is reported as ended so the
// caller can mark it in the registry — the local copy stays readable, it just
// stops updating.

export const RELAY_FETCH_TIMEOUT_MS = 15_000;

// Bounds every relay request in a shared-channel pass:
// listChatChannels awaits the pass, so a hung relay socket must abort after
// the timeout instead of blocking the Chats surface indefinitely. Errors ride
// the pass's normal transient-failure path (logged, retried next pass).
//
// A Collection request, or an app's request to its Collection, waits a limited
// time for the server's answer even when its caller passes a signal, and then
// fails as a network failure: a read shows the kept copy, and a change says
// dohc can't reach the server. A read, or a kept copy's request for the
// server's history, waits `timeoutMs` for its answer to start; a file can take
// longer to arrive. The owner's record change waits `timeoutMs` for its whole
// answer, which is short; a change the server takes longer to finish may still
// be saved there, which the copy shows once it comes up to date. Other POSTs
// send or prepare files, or migrate, and a named recipient's keep their earlier
// limit, so they wait until just past the server's own 30 s deadline. A file's
// upload or download can take longer, so its limit restarts with each chunk
// sent or received, until the answer starts or the bytes end. A recovery
// export or import is answered only once it is prepared or installed, under the server's own longer
// deadline, so it keeps waiting, as do long-polls and other requests with
// their own signal.
const COLLECTION_POST_ANSWER_MS = 35_000;

export function relayFetchWithTimeout(
  timeoutMs: number,
  baseFetch: typeof fetch = fetch,
  answerMs = COLLECTION_POST_ANSWER_MS,
): typeof fetch {
  const request = relayApiFetch(baseFetch);
  return async (input, init) => {
    if (!init?.signal) return request(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const path = requestPath(input),
      read = (init.method ?? "GET").toUpperCase() === "GET" || REPLICA_PATH.test(path);
    // Share details are short live access checks, even when Stop can cancel them.
    if (read && /\/sync\/shares\/[^/]+$/.test(path))
      return request(input, {
        ...init,
        signal: AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]),
      });
    if (!COLLECTION_PATH.test(path) || (read ? EXPORT_PATH : IMPORT_PATH).test(path))
      return request(input, init);
    const change = !read && CHANGE_PATH.test(path),
      file = !read && isCollectionFilePath(path);
    const deadline = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const renew = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => deadline.abort(new TypeError("The server did not answer in time.")),
        read || change ? timeoutMs : answerMs,
      );
      timer.unref?.();
    };
    renew();
    try {
      const bytes: Uint8Array | null = file && init.body instanceof Uint8Array ? init.body : null;
      let offset = 0;
      const response = await request(input, {
        ...init,
        signal: AbortSignal.any([init.signal, deadline.signal]),
        ...(bytes && {
          body: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                renew();
                if (offset >= bytes.byteLength) return controller.close();
                controller.enqueue(bytes.slice(offset, (offset += 65_536)));
              },
            },
            { highWaterMark: 0 },
          ),
          duplex: "half",
        }),
      } as RequestInit);
      if (
        file &&
        response.body &&
        response.headers.get("content-type") === "application/octet-stream"
      ) {
        renew();
        return new Response(
          response.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                renew();
                controller.enqueue(chunk);
              },
              flush: () => clearTimeout(timer),
            }),
          ),
          response,
        );
      }
      // A change's limit runs on until its answer has arrived; it ends nothing once it has.
      if (!change) clearTimeout(timer);
      return response;
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }
  };
}

// A Collection's routes, and those of an app the owner approved on this computer over one.
const COLLECTION_PATH =
  /^\/sync\/(?:shares\/)?[^/]+\/(?:datasets(?:[/?]|$)|app-publications\/[^/]+\/backend\/)/;
// The owner's record change, or that of an app on the owner's computer.
const CHANGE_PATH = /^\/sync\/[^/]+\/(?:datasets\/[^/]+|app-publications\/[^/]+\/backend)\/invoke$/;
// A kept copy's requests for the server's head, history and records.
const REPLICA_PATH = /\/datasets\/[^/]+\/replica\/[a-z]+$/;
// A GET of the import path only asks for its status, so it keeps the read limit.
const EXPORT_PATH = /\/datasets\/[^/]+\/export$/;
const IMPORT_PATH = /\/datasets\/[^/]+\/imports\/[^/]+$/;
const FILE_PATH = /\/(?:datasets\/[^/]+|app-publications\/[^/]+\/backend)\/(?:upload|file)$/;
/** A Collection file's upload or download, whose limit restarts as its bytes move. */
export const isCollectionFilePath = (path: string) =>
  COLLECTION_PATH.test(path) && FILE_PATH.test(path);

function requestPath(input: string | URL | Request): string {
  return new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url)
    .pathname;
}

// Every desktop request to the relay names the relay API version this build
// speaks. A relay that does not serve it answers with a code, which becomes
// one error that says whether dohc or the server needs the update.
export function relayApiFetch(baseFetch: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    headers.set(RELAY_API_VERSION_HEADER, String(RELAY_API_VERSION));
    const response = await baseFetch(input, { ...init, headers });
    if (response.status !== 400) return response;
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => {
        // A caller that stopped waiting hears that, not the unfinished refusal.
        init?.signal?.throwIfAborted();
        return null;
      });
    const code =
      typeof body === "object" && body !== null && "code" in body ? body.code : undefined;
    const update: RelayApiUpdate | undefined =
      code === "api_version_too_old"
        ? "app"
        : code === "api_version_too_new"
          ? "server"
          : undefined;
    if (update === undefined) return response;
    // The refusal replaces the response, so nobody else can release its body.
    await response.body?.cancel().catch(() => undefined);
    throw new RelayApiVersionError(update);
  };
}

// The joined lane, answered for the channels a caller is SHOWING.
//
// The registry array holds one row per channel this workspace ever joined,
// including a tombstone per channel it has left. Returning all of it made the
// IPC response grow with history, and that growth was the only thing a join
// refusal ever bounded. So the read is scoped instead: name the channels, get
// one answer each. Nothing about the size of the array reaches the caller.
//
// Tombstones therefore stay. An ended row is the write gate —
// assertSharedChannelWritable reads it to keep a revoked channel's local copy
// read-only, and the sharing surface reads it to keep the invitation on offer
// so Leave has a reverse path. Reaping one would re-open writes into a channel
// whose share is gone.
//
// A named channel with no row answers null, which is "this workspace holds no
// grant for it". That is a different fact from a channel the caller did not
// name, which stays absent and reads as unknown.
export function scopeJoinedChannels(
  rows: readonly JoinedSharedChannel[],
  channelWireIds: readonly string[],
): JoinedChannelAnswer[] {
  const wanted = new Set(channelWireIds);
  const byWire = new Map<string, JoinedSharedChannel>();
  for (const channel of rows) {
    // Last write wins, matching how the renderer resolves a wire id to the
    // one canonical grant row.
    if (wanted.has(channel.channelWireId)) byWire.set(channel.channelWireId, channel);
  }
  return [...wanted].map((channelWireId) => {
    const channel = byWire.get(channelWireId);
    return {
      channelWireId,
      joined: channel
        ? {
            shareId: channel.shareId,
            channelWireId: channel.channelWireId,
            access: channel.access,
            granterEmail: channel.granterEmail,
            ended: channel.ended === true,
          }
        : null,
    };
  });
}

// Registry merge for the join flow: a re-join of the same channel under a new
// share id (revoked + re-granted) must replace the stale row, not sit beside
// it. Matching on shareId alone would leave the channel listed and synced
// twice.
//
// It refuses nothing. The scoped read bounds the joined-lane response. A
// desktop that refused a join could not stop the relay granting one. It could
// only make the user's own channel unreachable.
//
// The replacement happens in place. A re-granted channel is the same channel,
// and the sync rotation reads its position from this array — appending it would
// move it to the end, which strands every row the rotation had not reached yet.
// Only a channel this workspace has never joined is appended.
export function mergeJoinedChannel(
  existing: readonly JoinedSharedChannel[],
  joined: JoinedSharedChannel,
): JoinedSharedChannel[] {
  const merged: JoinedSharedChannel[] = [];
  let replaced = false;
  for (const channel of existing) {
    if (channel.shareId !== joined.shareId && channel.channelWireId !== joined.channelWireId) {
      merged.push(channel);
      continue;
    }
    // A second stale row for the same channel (one matched by share, one by
    // wire) collapses into the first: one channel, one row.
    if (replaced) continue;
    replaced = true;
    merged.push(joined);
  }
  if (!replaced) merged.push(joined);
  return merged;
}

// Member leave stops sync but keeps a durable provenance tombstone. The local
// rows stay readable, and DM ownership must not flip when live grant data goes.
// `left` records that the person chose this: the grant may still be active on
// the relay, and an active listing must not resume a channel they left.
export function endJoinedChannel(
  existing: readonly JoinedSharedChannel[],
  shareId: string,
): JoinedSharedChannel[] {
  return existing.map((channel) =>
    channel.shareId === shareId ? { ...channel, ended: true, left: true } : channel,
  );
}

// Write gate (product invariant "agent writes must
// respect sharing boundaries"): a read-only or ended shared-channel grant must
// reject chat writes before any durable local mutation. The renderer disabling
// its composers is honesty, not authorization — main is the boundary; without
// this gate a crafted IPC call would mint durable local messages/reactions
// that sync forever refuses to deliver. An ended grant (revoked / owner gone)
// is a read-only local copy: it already stopped syncing, so a post-revocation
// write would only ever live locally, violating "ended means read-only".
// Resolution is by the channel's WIRE identity (thread → channel → wire)
// against the joined registry rows. Targets that resolve outside any
// read-only/ended grant — plain local channels, file-linked threads, unknown
// ids — pass through; the store's own write path owns those errors.
interface SharedChannelTargetInput {
  workspaceId: string;
  sharedChannels: readonly JoinedSharedChannel[] | undefined;
  store: {
    findThreadChannelId(input: { workspaceId: string; threadId: string }): Promise<string | null>;
    getChannelWireId(input: { workspaceId: string; channelId: string }): Promise<string | null>;
  };
  target: { channelId: string } | { threadId: string };
}

export async function joinedSharedChannelForTarget(
  input: SharedChannelTargetInput,
): Promise<JoinedSharedChannel | null> {
  if ((input.sharedChannels?.length ?? 0) === 0) return null;
  let channelId: string | null;
  if ("channelId" in input.target) {
    channelId = input.target.channelId;
  } else {
    channelId = await input.store.findThreadChannelId({
      workspaceId: input.workspaceId,
      threadId: input.target.threadId,
    });
  }
  if (!channelId) return null;
  const wireId = await input.store.getChannelWireId({
    workspaceId: input.workspaceId,
    channelId,
  });
  return joinedSharedChannelForWireId(input.sharedChannels, wireId);
}

// The synchronous half of joinedSharedChannelForTarget, for a caller that
// already resolved the target's wire id.
export function joinedSharedChannelForWireId(
  sharedChannels: readonly JoinedSharedChannel[] | undefined,
  wireId: string | null,
): JoinedSharedChannel | null {
  const matching = (sharedChannels ?? []).filter((channel) => channel.channelWireId === wireId);
  return (
    matching.find((channel) => channel.access === "read-only" || channel.ended === true) ??
    matching[0] ??
    null
  );
}

export async function assertSharedChannelWritable(input: SharedChannelTargetInput): Promise<void> {
  assertJoinedChannelWritable(await joinedSharedChannelForTarget(input));
}

export function assertJoinedChannelWritable(channel: JoinedSharedChannel | null): void {
  if (channel?.access === "read-only" || channel?.ended === true) {
    // The engine's read-only refusal, reused verbatim (an ended grant is a
    // read-only local copy) so the IPC error copy matches what the relay-side
    // downgrade path surfaces.
    throw new SharedChannelReadOnlyError();
  }
}

// How many live joined rows one pass covers. listChatChannels awaits the
// pass, and the pass is sequential whatever it does: EngineRelayClient chains
// every relay RPC for a workspace (engineRelayClient.ts:591, 1020-1037), so
// running the rows concurrently could not overlap a round trip.
//
// Its cost is therefore rows x requests. Each request already had a bound — a
// 15 s fetch timeout and a 30 s daemon deadline — and a row costs one pull, or a
// push plus a paged pull at 500 ops a page (sync-relay/src/server.ts:87,
// dohc-engine-sync/src/model.rs:7). Rows were the only unbounded multiplier.
// Sixteen caps a pass near 32 requests: what the pass already spends on one
// channel carrying an 8,000-op backlog. A pass that a write triggered adds that
// one share on top, so the true ceiling is 17 rows.
export const SHARED_CHANNEL_SYNC_PASS_ROWS = 16;

// A pass that left rows behind must say so, naming the constraint, the limit,
// the unit, and what it covered. The DM poll runs every 5 s, so the notice
// repeats only when the remainder changes.
export function createPassCoverageReporter(
  report: (message: string) => void,
): (input: { workspaceId: string; live: number; uncovered: number; passRows: number }) => void {
  const reported = new Map<string, number>();
  return ({ workspaceId, live, uncovered, passRows }) => {
    if (uncovered <= 0) {
      reported.delete(workspaceId);
      return;
    }
    if (reported.get(workspaceId) === uncovered) return;
    reported.set(workspaceId, uncovered);
    report(
      `[desktop] shared channel sync covered ${live - uncovered} of ${live} joined channels this pass ` +
        `(limit SHARED_CHANNEL_SYNC_PASS_ROWS=${passRows} rotation rows/pass, plus 1 row for a channel ` +
        `a write named); ${uncovered} resume on the next pass.`,
    );
  };
}

export interface SyncJoinedSharedChannelsResult {
  // Shares whose relay view closed (revoked / gone): mark ended, stop syncing.
  endedShareIds: string[];
  // Shares whose ACCESS turned out read-only on push (flipped or always was):
  // their local ops stay local; pull still ran.
  readOnlyShareIds: string[];
  // True when any pull applied new ops — the caller should refresh the UI.
  // Pages applied before a later page or row failed count.
  changed: boolean;
  // Live rows the rotation did not reach this pass.
  uncovered: number;
  // Rows the pass did reach and could not refresh (offline, relay hiccup).
  // They stay in the rotation — a failure must not stall the window — but they
  // are not fresh, so a caller reporting freshness must count them too.
  failedRows: number;
  // The channel the rotation stopped on, or null when the pass covered no live
  // row. A CHANNEL, not a grant: a share id dies with its grant, and a revoked
  // and re-granted channel would lose the rotation's place with it.
  resumeAfterChannelWireId: string | null;
}

export async function syncJoinedSharedChannels(input: {
  rootDir: string;
  workspaceId: string;
  relay: SyncRelayConnection;
  // The rows this pass may sync: live, and syncable by the current account.
  channels: readonly JoinedSharedChannel[];
  // Every row the workspace has ever joined, in registry order, tombstones
  // included. This fixes the rotation's positions; `channels` is the work set.
  // The two are separate because a row can leave the work set — revoked, or
  // joined under another account — while the rotation still needs its place.
  registryOrder: readonly JoinedSharedChannel[];
  passRows: number;
  resumeAfterChannelWireId?: string;
  // The CHANNEL whose write triggered this pass. Always covered, and covered in
  // addition to the rotation's rows. A channel, not a grant: the pass may wait
  // in a queue, and a revoke plus re-grant replaces the share id while it does.
  priorityChannelWireId?: string;
  pull: (input: {
    rootDir: string;
    workspaceId: string;
    relay: SyncRelayConnection;
    shareId: string;
    channelWireId: string;
    // The pull calls this after each page it applied, so a failure on a
    // later page still reports the change.
    onApplied: () => void;
  }) => Promise<PullSharedChannelResult>;
  push: (input: {
    rootDir: string;
    workspaceId: string;
    relay: SyncRelayConnection;
    shareId: string;
    channelWireId: string;
  }) => Promise<PushSharedChannelResult>;
}): Promise<SyncJoinedSharedChannelsResult> {
  const { pull, push } = input;
  const endedShareIds: string[] = [];
  const readOnlyShareIds: string[] = [];
  let changed = false;
  let failedRows = 0;
  // The window rotates: this pass resumes after the row the last one stopped on
  // and wraps, so freshness decays evenly instead of the pass growing with the
  // registry. Above the window, every row is reached within
  // ceil(live / passRows) passes, and the caller is told how many it did not
  // reach — a partial pass never reads as a full refresh.
  const live = input.channels.filter((channel) => channel.ended !== true);
  // Rotation positions come from the registry, so a row that left the work set
  // between passes keeps its place. Resolving the cursor inside the work set
  // loses that place the moment the cursor's own channel is revoked, and the
  // next pass restarts at the front, re-covering the prefix it just did.
  const registryPosition = new Map(
    input.registryOrder.map((channel, index) => [channel.channelWireId, index] as const),
  );
  const cursorPosition = input.resumeAfterChannelWireId
    ? (registryPosition.get(input.resumeAfterChannelWireId) ?? -1)
    : -1;
  const afterCursor =
    cursorPosition < 0
      ? -1
      : live.findIndex(
          (channel) => (registryPosition.get(channel.channelWireId) ?? -1) > cursorPosition,
        );
  const startIndex = afterCursor < 0 ? 0 : afterCursor;
  // The rotation always gets the whole window. A write's own share is extra
  // work — it has to go out now, and charging it a rotation slot would make the
  // coverage promise depend on write traffic: repeated writes to one channel
  // would starve the tail of the registry forever. So a pass costs at most
  // passRows + 1 rows, and ceil(live / passRows) holds whatever the writes do.
  const rotationBudget = Math.min(Math.max(input.passRows, 0), live.length);
  const priority = input.priorityChannelWireId
    ? (live.find((channel) => channel.channelWireId === input.priorityChannelWireId) ?? null)
    : null;
  const rotation: JoinedSharedChannel[] = [];
  for (let offset = 0; rotation.length < rotationBudget && offset < live.length; offset += 1) {
    const channel = live[(startIndex + offset) % live.length]!;
    if (channel.channelWireId === priority?.channelWireId) continue;
    rotation.push(channel);
  }
  const covered = priority ? [priority, ...rotation] : rotation;
  const uncovered = live.length - covered.length;
  // The cursor follows the rotation only. A priority row is covered out of
  // order, so letting it move the cursor would skip whatever it jumped over.
  const resumeAfterChannelWireId =
    rotation.at(-1)?.channelWireId ?? input.resumeAfterChannelWireId ?? null;
  for (const channel of covered) {
    const target = {
      rootDir: input.rootDir,
      workspaceId: input.workspaceId,
      relay: input.relay,
      shareId: channel.shareId,
      channelWireId: channel.channelWireId,
    };
    try {
      if (channel.access === "read-write") {
        try {
          await push(target);
        } catch (error) {
          // The grant's access can be read-only even when we recorded
          // read-write (a stale registry row): reads keep flowing, appends
          // stay local, and the caller may surface the downgrade.
          if (!(error instanceof SharedChannelReadOnlyError)) throw error;
          readOnlyShareIds.push(channel.shareId);
        }
      }
      const pulled = await pull({
        ...target,
        onApplied: () => {
          changed = true;
        },
      });
      if (pulled.applied > 0) changed = true;
    } catch (error) {
      if (error instanceof ShareUnavailableError) {
        endedShareIds.push(channel.shareId);
        continue;
      }
      // Transient failures (offline, relay hiccup) are logged and retried on
      // the next pass; they must not fail the workspace's own sync. The row
      // keeps its place in the rotation and is reported as unrefreshed.
      failedRows += 1;
      console.error(`[desktop] shared channel sync failed (share ${channel.shareId}):`, error);
    }
  }
  return {
    endedShareIds,
    readOnlyShareIds,
    changed,
    uncovered,
    failedRows,
    resumeAfterChannelWireId,
  };
}
