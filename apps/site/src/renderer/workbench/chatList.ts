import { useLayoutEffect, useReducer, useRef, useState } from "react";
import type {
  ChatChannelRecord,
  DohcDesktopBridge,
  FileChatThreadRecord,
  ListChatChannelSharesResult,
  ListChatChannelsResult,
} from "../../../../desktop/src/ipc/bridgeContract";
import { bridge } from "../../../../desktop/src/renderer/bridge";
import { ipcErrorMessage } from "../../../../desktop/src/renderer/ipcError";
import {
  useWorkspaceSession,
  type WorkspaceSession,
} from "../../../../desktop/src/renderer/workspace/workspaceSession";
import { nextChatRead } from "./chatReadHolds";
import {
  answerCreatedChannel,
  answerLocally,
  emptyJoinedLaneOrder,
  mergeShareLanes,
  planJoinedCommit,
  shownChannelWireIds,
  type ShareListing,
} from "./chatShareLanes";
import type { ShareReadFailure } from "../../../../desktop/src/renderer/workbench/ChatsControls";
import { nextInvitationList, type InvitationList } from "./invitationOutcome";

// What the Chats list reads from main: the desktop bridge, or the test
// harness's in-memory chat.
export type ChatListPort = Pick<
  DohcDesktopBridge,
  "listChatChannels" | "listChatChannelShares" | "listJoinedSharedChannels"
>;

export type OverviewState =
  | { status: "loading" }
  | { status: "unavailable"; message: string }
  | {
      status: "ready";
      channels: ChatChannelRecord[];
      fileThreads: FileChatThreadRecord[];
      readAt: number;
      scopeKey?: string | null;
    };

// What Chats lists for one visit to a workspace. A commit replaces only the
// fields it writes, so a field keeps its identity until it changes.
export interface ChatListing {
  overview: OverviewState;
  // null is unknown, which locks every Group (channelIsLocked).
  shares: ShareListing | null;
  // Why the last share read produced no rows; cached rows stay on screen.
  shareReadFailure: ShareReadFailure | null;
  // A share read has settled in this visit, even as unknown.
  sharesResolved: boolean;
  // The signed-in account, as an identity: new on each account change.
  account: object;
  // What share reads started after the newest reveal said.
  invitation: InvitationList | null;
}

// What a visit opens on before it reads anything: the list this workspace
// showed last, and a page's own channel complete enough to open on.
export interface ChatListOpening {
  cached: {
    channels: ChatChannelRecord[];
    fileThreads: FileChatThreadRecord[];
    readAt: number;
    shares: ShareListing | null;
    shareReadFailure: ShareReadFailure | null;
  } | null;
  seed: ChatChannelRecord | null;
}

// What the view tells each read when it starts.
export interface ChatListView {
  // Navigation drops conversation lists. Full share answers belong to the account.
  navigation: number;
  scopeKey: string | null;
  // The sidebar navigator shows a channel list before its shares settle.
  navigator: boolean;
  // A first read shows main's local list before the synced one.
  localFirst: boolean;
}

// asked:      the channel list, then its shares. Shows Loading and failures.
// local:      main's local list only, so a partial Group opens before a slow
//             relay sync. Shows Loading and failures.
// background: asked's reads, never showing Loading or a failure.
// activity:   the badge refresh: the list and the joined grants it synced.
//             One listing in flight; calls meanwhile queue one more pass.
// shares:     the shares of what the list shows. Navigation does not drop it.
export type ChatListRead = "asked" | "local" | "background" | "activity" | "shares";

export interface ChatList {
  get(): ChatListing;
  // Settles when the read lands or is dropped; never rejects.
  read(why: ChatListRead): Promise<void>;
  // A Group just created, shown with its answer in one update.
  created(channel: ChatChannelRecord): void;
  // A landed revoke, shown at once while `account` is signed in.
  revoked(shareId: string, account: object): void;
  // Reads the shares again; true when the account changed.
  session(event: { sessionKey: string | null; phase: "changing" | "ready" }): boolean;
  // A notice's Open names an invitation: progress starts over.
  reveal(): void;
}

// A retired store commits nothing, and a restarted one still drops every read
// issued before it retired.
export interface ChatListStore extends ChatList {
  start(): void;
  retire(): void;
}

type CommitLane = "overview" | "joinedShares" | "relayShares" | "relayReach";
type Issued = { lifetime: number; navigation: number; account: object };

function opened({ cached, seed }: ChatListOpening): ChatListing {
  return {
    // Not a copy: the seed effect compares this array's identity.
    overview: cached
      ? {
          status: "ready",
          channels: cached.channels,
          fileThreads: cached.fileThreads,
          readAt: cached.readAt,
        }
      : seed
        ? { status: "ready", channels: [seed], fileThreads: [], readAt: 0 }
        : { status: "loading" },
    shares: cached?.shares ?? null,
    shareReadFailure: cached?.shareReadFailure ?? null,
    sharesResolved: Boolean(cached?.shares),
    account: {},
    invitation: null,
  };
}

function readyList(list: ListChatChannelsResult, readAt: number, scopeKey: string | null) {
  return {
    status: "ready" as const,
    channels: list.channels,
    fileThreads: list.fileThreads,
    readAt,
    scopeKey,
  };
}

export function createChatList(input: {
  workspaceId: string;
  opening: ChatListOpening;
  view: () => ChatListView;
  repaint?: () => void;
}): ChatListStore {
  const { workspaceId, view } = input;
  const port = (): ChatListPort => bridge();
  let state = opened(input.opening);
  let live = true;
  let lifetime = 0;
  const commit = (next: Partial<ChatListing>) => {
    const changed = (Object.keys(next) as (keyof ChatListing)[]).some(
      (field) => next[field] !== state[field],
    );
    if (!changed) return;
    state = { ...state, ...next };
    input.repaint?.();
  };

  // One ticket order over every read, with a watermark per lane: a read
  // commits a lane only if no newer ticket landed there first. Per lane,
  // because readers answer different questions; one watermark would let a
  // joined-only correction discard a full share read still in flight.
  let lastTicket = 0;
  const take = () => (lastTicket = nextChatRead());
  const committed: Record<CommitLane, number> = {
    overview: 0,
    joinedShares: 0,
    relayShares: 0,
    relayReach: 0,
  };
  // Every lane in `lanes`, or none: a response writes exactly what it claims.
  const claim = (lanes: readonly CommitLane[], ticket: number): boolean => {
    if (lanes.some((lane) => ticket <= committed[lane])) return false;
    for (const lane of lanes) committed[lane] = ticket;
    return true;
  };
  const issued = (): Issued => ({
    lifetime,
    navigation: view().navigation,
    account: state.account,
  });
  const current = (at: Issued) => at.lifetime === lifetime && at.navigation === view().navigation;
  // Share answers belong to the account, not the conversation.
  const sameAccount = (at: Issued) => at.lifetime === lifetime && at.account === state.account;

  // Share listings started after the newest reveal record whether they answered.
  let revealFrom: number | null = null;
  const noteShares = (startedAt: number, listed: boolean) => {
    if (revealFrom === null || startedAt <= revealFrom || state.invitation === null) return;
    commit({ invitation: nextInvitationList(state.invitation, listed) });
  };

  // The channels on screen and the invitations under "Shared with you"; null,
  // not empty, while the list is unresolved.
  const shown = () =>
    state.overview.status === "ready"
      ? shownChannelWireIds(state.overview.channels, state.shares?.received ?? [])
      : null;
  const joinedOrder = emptyJoinedLaneOrder();
  const planJoined = (ticket: number, answers: ListChatChannelSharesResult["joined"]) =>
    planJoinedCommit(joinedOrder, {
      workspaceId,
      ticket,
      answers,
      newestForLane: claim(["joinedShares"], ticket),
      shown: shown(),
    });

  // Where every full share listing lands. Each lane takes the newest answer;
  // "unknown" belongs to the whole listing, so it needs both lanes.
  const commitShares = (
    ticket: number,
    at: Issued,
    value: ListChatChannelSharesResult | null,
    background: boolean,
  ) => {
    if (!sameAccount(at)) return;
    noteShares(ticket, value?.relay.state === "answered");
    // A background failure only fills in where nothing has answered yet, and
    // claims no lane, so an earlier real answer still in flight can land.
    if (value === null && background) {
      if (committed.joinedShares > 0 || committed.relayShares > 0) return;
      commit({ shares: null, shareReadFailure: { kind: "unreachable" }, sharesResolved: true });
      return;
    }
    // An asked failure answers "unknown", with a notice so the surface does not
    // read as empty.
    if (value === null) {
      if (!claim(["joinedShares", "relayShares"], ticket)) return;
      commit({
        shares: null,
        sharesResolved: true,
        ...(claim(["relayReach"], ticket) ? { shareReadFailure: { kind: "unreachable" } } : {}),
      });
      return;
    }
    // Whether dohc could read the relay is its own lane.
    const failure: ShareReadFailure | null =
      value.relay.state === "unreachable"
        ? { kind: "unreachable" }
        : value.relay.state === "over-limit"
          ? { kind: "over-limit", lanes: value.relay.lanes, limit: value.relay.limit }
          : null;
    // A background outage reads the watermark without taking it: it may show
    // itself, but an older authoritative answer can still clear it.
    let shareReadFailure = state.shareReadFailure;
    if (!background || value.relay.state === "answered" || value.relay.state === "signed-out") {
      if (claim(["relayReach"], ticket)) shareReadFailure = failure;
    } else if (ticket > committed.relayReach) {
      shareReadFailure = failure;
    }
    // Only rows or signed-out are relay answers; unreachable and over-limit
    // leave the cached rows standing.
    const relayAuthoritative =
      value.relay.state !== "unreachable" && value.relay.state !== "over-limit";
    const listing: ShareListing =
      value.relay.state === "answered"
        ? {
            joined: value.joined,
            granted: value.relay.granted,
            received: value.relay.received,
            removed: value.relay.removed,
            sessionKey: value.sessionKey,
          }
        : {
            joined: value.joined,
            granted: [],
            received: [],
            removed: [],
            sessionKey: value.sessionKey,
          };
    const joined = planJoined(ticket, value.joined);
    const relay = relayAuthoritative && claim(["relayShares"], ticket);
    if (joined === null && !relay) {
      commit({ shareReadFailure });
      return;
    }
    const cachedShares = state.shares;
    // Only an answer owning the whole joined lane seeds an empty listing. The
    // cached relay rows survive only under the session that read them.
    const shares =
      cachedShares === null
        ? joined?.ownsLane
          ? { ...listing, joined: joined.write([]) }
          : null
        : mergeShareLanes(
            cachedShares.sessionKey === value.sessionKey
              ? cachedShares
              : { ...cachedShares, granted: [], received: [], sessionKey: value.sessionKey },
            listing,
            { joined, relay },
          );
    commit({ shareReadFailure, shares, sharesResolved: true });
  };

  const readList = async (why: "asked" | "local" | "background"): Promise<void> => {
    const at = issued();
    const { navigator, scopeKey, localFirst: firstLocal } = view();
    const asked = why !== "background";
    const localFirst = why === "asked" && firstLocal && state.overview.status !== "ready";
    const localTicket = localFirst ? take() : 0;
    const ticket = take();
    const channels = (localOnly: boolean) =>
      port().listChatChannels(localOnly ? { workspaceId, localOnly: true } : { workspaceId });
    // A background read keeps an error card up: its Try again is the way back.
    if (asked && state.overview.status === "unavailable")
      commit({ overview: { status: "loading" } });
    try {
      if (why === "local") {
        const local = await channels(true);
        if (!current(at)) return;
        // No scope key: a local list is never cached as the workspace's list.
        if (claim(["overview"], ticket)) {
          commit({
            overview: {
              status: "ready",
              channels: local.channels,
              fileThreads: local.fileThreads,
              readAt: ticket,
            },
          });
        }
        return;
      }
      if (localFirst) {
        const local = await channels(true);
        if (!current(at)) return;
        if (claim(["overview"], localTicket))
          commit({ overview: readyList(local, localTicket, scopeKey) });
      }
      // The list first: it syncs joined channels, and the share read names them.
      const list = await channels(false);
      if (!current(at)) return;
      if (navigator && claim(["overview"], ticket))
        commit({ overview: readyList(list, ticket, scopeKey) });
      const shares = await port()
        .listChatChannelShares({
          workspaceId,
          channelWireIds: shownChannelWireIds(list.channels, state.shares?.received ?? []),
        })
        .catch(() => null);
      commitShares(ticket, at, shares, !asked);
      if (!current(at)) return;
      // Outside the navigator the list waits for its shares, so channels never
      // flash locked.
      if (!navigator && claim(["overview"], ticket))
        commit({ overview: readyList(list, ticket, scopeKey) });
    } catch (error) {
      if (!current(at)) return;
      if (sameAccount(at)) noteShares(ticket, false);
      if (!asked || !claim(["overview"], ticket)) return;
      commit({
        overview: {
          status: "unavailable",
          message: ipcErrorMessage(error, "dohc could not load Chats."),
        },
      });
    }
  };

  // One badge listing in flight; activity meanwhile runs one more pass.
  let badgeRead: { at: Issued; pending: boolean } | null = null;
  const readActivity = async (): Promise<void> => {
    const active = badgeRead;
    // Queue only onto a read that can still deliver: a stalled relay sync
    // passed by navigation would strand every later badge.
    if (active !== null && current(active.at)) {
      active.pending = true;
      return;
    }
    const mine = { at: issued(), pending: false };
    badgeRead = mine;
    try {
      do {
        mine.pending = false;
        mine.at = issued();
        const at = mine.at;
        const ticket = take();
        const { scopeKey } = view();
        try {
          const list = await port().listChatChannels({ workspaceId });
          if (!current(at)) return;
          if (claim(["overview"], ticket)) commit({ overview: readyList(list, ticket, scopeKey) });
          // The listing synced joined channels, so every pass asks about them.
          const cachedShares = state.shares;
          if (cachedShares === null) {
            // Nothing answered the share lanes yet: ask about this newer list
            // so its channels don't lock. A failure is the first read's.
            const seedTicket = take();
            const seed = await port()
              .listChatChannelShares({
                workspaceId,
                channelWireIds: shownChannelWireIds(list.channels, []),
              })
              .catch(() => null);
            if (seed !== null) commitShares(seedTicket, at, seed, true);
            else if (sameAccount(at)) noteShares(seedTicket, false);
          } else {
            const sharesTicket = take();
            const refreshed = await port().listJoinedSharedChannels({
              workspaceId,
              // The cached invitations too, or Join shows for a joined channel.
              channelWireIds: shownChannelWireIds(list.channels, cachedShares.received),
            });
            // The joined lane only, and only over a listing: it corrects one
            // but never establishes one.
            const before = state.shares;
            const joined =
              current(at) && before !== null ? planJoined(sharesTicket, refreshed.joined) : null;
            if (joined !== null && before !== null) {
              commit({
                shares: mergeShareLanes(
                  before,
                  {
                    granted: [],
                    received: [],
                    removed: [],
                    joined: refreshed.joined,
                    sessionKey: null,
                  },
                  { joined, relay: false },
                ),
              });
            }
          }
        } catch {
          // A stale badge beats an error card.
        }
      } while (mine.pending && current(mine.at) && badgeRead === mine);
    } finally {
      if (badgeRead === mine) badgeRead = null;
    }
  };

  const readShares = async (): Promise<void> => {
    // Nothing to name yet: the read that lists first asks instead.
    const scope = shown();
    if (scope === null) return readList("background");
    const at = issued();
    const ticket = take();
    const shares = await port()
      .listChatChannelShares({ workspaceId, channelWireIds: scope })
      .catch(() => null);
    commitShares(ticket, at, shares, false);
  };

  return {
    get: () => state,
    read: async (why) => {
      if (!live) return;
      if (why === "activity") return readActivity();
      if (why === "shares") return readShares();
      return readList(why);
    },
    created(channel) {
      if (!live) return;
      // Answered locally, so a read already in flight keeps the answer.
      if (channel.wireId) answerLocally(joinedOrder, workspaceId, channel.wireId);
      commit({
        overview:
          state.overview.status === "ready"
            ? {
                ...state.overview,
                channels: [
                  ...state.overview.channels.filter((entry) => entry.id !== channel.id),
                  channel,
                ],
              }
            : state.overview,
        shares: answerCreatedChannel(state.shares, channel),
      });
    },
    revoked(shareId, account) {
      // Its own ticket: a listing issued before it cannot put the row back.
      if (!live || account !== state.account || !claim(["relayShares"], take())) return;
      const cachedShares = state.shares;
      if (cachedShares === null) return;
      const revokedAtMs = Date.now();
      commit({
        shares: {
          ...cachedShares,
          granted: cachedShares.granted.map((row) =>
            row.shareId === shareId && row.revokedAtMs === null ? { ...row, revokedAtMs } : row,
          ),
        },
      });
    },
    session({ sessionKey, phase }) {
      if (!live) return false;
      // A token rotation keeps the key, the rows, and reads in flight.
      const cachedShares = state.shares;
      const changed = cachedShares === null || cachedShares.sessionKey !== sessionKey;
      if (changed) {
        // The old account's rows go now; the local joined rows stay.
        commit({
          account: {},
          shares:
            cachedShares === null
              ? null
              : { ...cachedShares, granted: [], received: [], sessionKey },
          shareReadFailure: null,
          invitation: state.invitation === null ? null : "waiting",
        });
      }
      // Mid-change the credential cache is empty: read on ready instead.
      if (changed || phase === "ready") void readShares();
      return changed;
    },
    reveal() {
      if (!live) return;
      revealFrom = lastTicket;
      commit({ invitation: "waiting" });
      void readShares();
    },
    start() {
      live = true;
    },
    retire() {
      live = false;
      lifetime += 1;
    },
  };
}

// One store per workspace visit: an answer for workspace A lands in A's
// store, which nothing renders once the view moved to B. The view asks for
// the first read.
export function useChatList(input: {
  workspaceId: string;
  opening: () => ChatListOpening;
  navigation: () => number;
  scopeKey: string | null;
  navigator: boolean;
  localFirst: boolean;
}): [ChatList, ChatListing] {
  const session = useWorkspaceSession();
  const [, repaint] = useReducer((count: number) => count + 1, 0);
  const latest = useRef(input);
  latest.current = input;
  const create = (): { session: WorkspaceSession; workspaceId: string; list: ChatListStore } => ({
    session,
    workspaceId: input.workspaceId,
    list: createChatList({
      workspaceId: input.workspaceId,
      opening: input.opening(),
      view: () => ({
        navigation: latest.current.navigation(),
        scopeKey: latest.current.scopeKey,
        navigator: latest.current.navigator,
        localFirst: latest.current.localFirst,
      }),
      repaint,
    }),
  });
  const [held, hold] = useState(create);
  let owner = held;
  if (owner.session !== session || owner.workspaceId !== input.workspaceId) {
    owner = create();
    hold(owner);
  }
  // Layout cleanup retires the store before the browser paints the next one.
  useLayoutEffect(() => {
    owner.list.start();
    return owner.list.retire;
  }, [owner]);
  return [owner.list, owner.list.get()];
}
