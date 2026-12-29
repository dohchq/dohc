import type { Placement } from "../../canvasPlacement";
import type { Source } from "../../canvasLayout";
import type { ListChatUnreadResult } from "../../ipc/bridgeContract";
import type { bridge } from "../bridge";
import { createAgentChanges } from "./agentChanges";
import { createAgentLights, isFresh, showsFile, type AgentLights, type Light } from "./agentLights";

const THREADS_MS = 5_000;
/** Waits after each read in a row that failed. The last one repeats. */
const RETRY_MS = [1_000, 2_000, 4_000, 10_000];
const retryIn = (failures: number) => RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]!;

const FILE = "file:";
export const pageKey = (canvasId: string, placementId: string) => `page:${canvasId}/${placementId}`;
const listKey = (datasetId: string, tableId: string) => `list:${datasetId}/${tableId}`;

/** The light for one widget. */
export function lightOf(
  lights: AgentLights,
  at: { canvasId: string; roomId: string },
  { id, source, privateThread }: Pick<Placement, "id" | "source" | "privateThread">,
): Light {
  if (privateThread) return lights.get(id);
  switch (source?.kind) {
    case "room":
      return lights.get("room:" + at.roomId);
    case "browser":
      return lights.get(pageKey(at.canvasId, id));
    case "table":
      return lights.get(listKey(source.datasetId, source.tableId));
    case "file":
    case "app": {
      const { kind, path } = source;
      return lights.find(
        (key) => key.startsWith(FILE) && showsFile(kind, path, key.slice(FILE.length)),
      );
    }
    default:
      return lights.get("");
  }
}

/** Whether a widget shows what an agent saved under `key`. A file that was deleted is not there to show. */
export function showsSave(source: Placement["source"], key: string, deleted: boolean): boolean {
  if (source?.kind === "table") return key === listKey(source.datasetId, source.tableId);
  if ((source?.kind !== "file" && source?.kind !== "app") || !key.startsWith(FILE)) return false;
  const path = key.slice(FILE.length);
  return showsFile(source.kind, source.path, path) && !(deleted && path === source.path);
}

type Run = { id: string; finished: boolean; endedAtMs: number };
type Doing = { working: boolean; waiting: boolean };

/**
 * Watches one home for agents at work, and lights the widgets they work in.
 * The first answer of each kind says only what is true now, so opening a home
 * replays nothing.
 */
export function createAgentWatch(deps: {
  api: ReturnType<typeof bridge>;
  workspaceId: string;
  /** What the canvases show. */
  sources(): Iterable<Source>;
  /** Reads the Rooms again. The answer comes to `rooms`. */
  readRooms(): void;
}) {
  const { api, workspaceId } = deps;
  const lights = createAgentLights();
  const changes = createAgentChanges({
    api,
    workspaceId,
    listPath(datasetId) {
      for (const source of deps.sources())
        if (source.kind === "table" && source.datasetId === datasetId) return source.path;
    },
    onFile: (path, deleted) => lights.saved(FILE + path, deleted),
    onList: (datasetId, tableId) => lights.saved(listKey(datasetId, tableId)),
  });
  let started = false;
  const openedAtMs = Date.now();
  let shownAtMs = openedAtMs;
  // Nobody could see it, so it gets no light once the window is back. What it left to see does
  // (ChangeGlow).
  const unseen = (atMs: number) => document.hidden || atMs < shownAtMs;
  function mark(key: string, atMs: number): void {
    // Its report can come late. What was done before the home opened is not replayed.
    if (atMs >= openedAtMs && !unseen(atMs) && isFresh(atMs, Date.now())) lights.hold(key);
  }

  // Lights the runs in one kind of place, and marks one that ended while its light was out.
  // With `endsLate`, how a run went can come after the read that says it is over.
  function runs(endsLate: boolean) {
    const ended = new Map<string, Run>();
    // The runs last seen at work in each place, also after they ended.
    const watched = new Map<string, readonly string[]>();
    let live = new Set<string>();
    let first = true;
    let readAtMs = 0;
    // A place seen for the first time can bring the end of an old run with it.
    const isNew = (key: string, run: Run) => {
      const was = ended.get(key);
      if (was) return was.id !== run.id && was.endedAtMs <= run.endedAtMs;
      return places.has(key) || run.endedAtMs >= readAtMs;
    };
    let places = new Set<string>();
    return {
      read(
        now: readonly {
          key: string;
          working: boolean;
          runIds: readonly string[];
          lastRun?: Run | undefined;
        }[],
      ) {
        const working = new Set<string>();
        const here = new Set<string>();
        for (const { key, working: on, runIds, lastRun } of now) {
          here.add(key);
          const news = !!lastRun && isNew(key, lastRun);
          if (lastRun && (news || !ended.has(key))) ended.set(key, lastRun);
          const over = news && !first ? lastRun : undefined;
          const seen = !!over && !!watched.get(key)?.includes(over.id);
          if (on) {
            working.add(key);
            watched.set(key, runIds);
          } else if (over && !live.has(key) && !(endsLate && seen)) mark(key, over.endedAtMs);
          // Only the end of a run this window watched, as it happens, is a success to show.
          const succeeded =
            seen && over.finished && !unseen(over.endedAtMs) && isFresh(over.endedAtMs, Date.now());
          lights.live(key, "run", on, succeeded);
        }
        for (const key of live) if (!here.has(key)) lights.live(key, "run", false);
        live = working;
        places = here;
        first = false;
        readAtMs = Date.now();
      },
      // Nobody knows now, which is not a run that ended.
      lose() {
        for (const key of live) lights.live(key, "run", false);
        live = new Set();
        watched.clear();
      },
    };
  }

  // What the last reads said, for a canvas that is about to go out of sight.
  let inRooms = new Map<string, Doing>();
  const inThreads = new Map<string, Doing>();
  const listeners = new Set<() => void>();
  function publish() {
    for (const listener of listeners) listener();
  }
  function clearThreads() {
    if (!inThreads.size) return;
    inThreads.clear();
    publish();
  }

  const roomRuns = runs(true);
  let forwarded = new Set<string>();
  let posts: Map<string, { id: string; atMs: number }> | undefined;
  let roomFailures = 0;
  let roomTimer: ReturnType<typeof setTimeout> | undefined;
  function forward(now: Set<string>): void {
    for (const key of forwarded) if (!now.has(key)) lights.live(key, "forward", false);
    for (const key of now) lights.live(key, "forward", true);
    forwarded = now;
  }
  function rooms({ chats }: ListChatUnreadResult): void {
    clearTimeout(roomTimer);
    roomFailures = 0;
    const byRoom = new Map<string, ListChatUnreadResult["chats"][number]>();
    for (const chat of chats) if (!byRoom.has(chat.channelId)) byRoom.set(chat.channelId, chat);
    const rows = [...byRoom].map(([id, chat]) => ({ key: "room:" + id, chat }));
    inRooms = new Map(
      [...byRoom].map(([id, { activeRun, agentWork }]) => [
        id,
        { working: !!activeRun || !!agentWork?.forwarded, waiting: !!agentWork?.waiting },
      ]),
    );
    publish();
    const known = posts;
    posts = new Map(known);
    for (const { key, chat } of rows) {
      const post = chat.agentWork?.lastPost;
      if (!post) continue;
      const was = known?.get(key);
      if (was && (was.id === post.id || was.atMs > post.atMs)) continue;
      if (known) mark(key, post.atMs);
      posts.set(key, post);
    }
    roomRuns.read(
      rows.map(({ key, chat }) => ({
        key,
        working: !!chat.activeRun,
        runIds: chat.agentWork?.runId ? [chat.agentWork.runId] : [],
        lastRun: chat.agentWork?.lastRun,
      })),
    );
    forward(new Set(rows.filter(({ chat }) => chat.agentWork?.forwarded).map(({ key }) => key)));
  }
  function roomsFailed(): void {
    roomFailures += 1;
    if (roomFailures > 1) {
      roomRuns.lose();
      forward(new Set());
      inRooms = new Map();
      publish();
    }
    clearTimeout(roomTimer);
    if (started) roomTimer = setTimeout(() => deps.readRooms(), retryIn(roomFailures));
  }

  const threadRuns = runs(false);
  let threadFailures = 0;
  let threadTimer: ReturnType<typeof setTimeout> | undefined;
  let reading: symbol | undefined;
  async function readThreads(fresh = false): Promise<void> {
    clearTimeout(threadTimer);
    if (!started || document.hidden) return;
    const read = (reading = Symbol());
    const work = await api
      .readCanvasThreadWork({ workspaceId, ...(fresh ? { fresh } : {}) })
      .catch(() => null);
    if (reading !== read) return;
    let next: number | undefined;
    if (work) {
      threadFailures = 0;
      threadRuns.read(work.map(({ linkId, ...of }) => ({ key: "thread:" + linkId, ...of })));
      inThreads.clear();
      for (const { canvasId, waiting, working } of work) {
        const prior = inThreads.get(canvasId);
        inThreads.set(canvasId, {
          working: working || !!prior?.working,
          waiting: !!waiting || !!prior?.waiting,
        });
      }
      publish();
      // With no thread linked there is nothing to watch until one is.
      if (work.length) next = THREADS_MS;
    } else {
      threadFailures += 1;
      if (threadFailures > 1) {
        threadRuns.lose();
        clearThreads();
      }
      next = retryIn(threadFailures);
    }
    if (next !== undefined) threadTimer = setTimeout(() => void readThreads(), next);
  }

  return {
    lights,
    rooms,
    roomsFailed,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** What agents do on one canvas, in its Room and its threads, as last read. */
    doing(canvasId: string, channelId: string): Doing {
      const thread = inThreads.get(canvasId);
      const room = inRooms.get(channelId);
      return {
        working: !!thread?.working || !!room?.working,
        waiting: !!thread?.waiting || !!room?.waiting,
      };
    },
    /** The canvas shown, or what is on it, changed. */
    placed(): void {
      changes.placed();
      void readThreads();
    },
    start(): () => void {
      started = true;
      const mine = (event: { workspaceId?: string | undefined }) =>
        event.workspaceId === undefined || event.workspaceId === workspaceId;
      const visibility = () => {
        if (document.hidden) {
          // Threads are not read while hidden, so what they do is not known.
          clearTimeout(threadTimer);
          reading = undefined;
          threadRuns.lose();
          clearThreads();
        } else {
          shownAtMs = Date.now();
          deps.readRooms();
          // An answer from before the window was hidden can show a run that has ended.
          void readThreads(true);
        }
      };
      document.addEventListener("visibilitychange", visibility);
      const stops = [
        () => document.removeEventListener("visibilitychange", visibility),
        api.onWorkspaceActivity((event) => changes.changed(event)),
        api.onAgentEditShown((event) => {
          if (mine(event)) lights.hold(FILE + event.path);
        }),
        api.onCollectionRecordsChanged((event) => {
          if (mine(event)) changes.listChanged(event.datasetId);
        }),
        api.onCollectionRulesChanged((event) => {
          if (mine(event)) changes.listChanged(event.datasetId, true);
        }),
        api.onCollectionCopyChanged((event) => {
          if (mine(event) && event.datasetId) changes.listChanged(event.datasetId, true);
        }),
        api.onAgentThreadLines((event) => {
          if (mine(event)) deps.readRooms();
        }),
      ];
      // The first read of the Rooms can fail before this starts.
      if (roomFailures > 0) roomTimer = setTimeout(() => deps.readRooms(), retryIn(roomFailures));
      void readThreads();
      return () => {
        started = false;
        reading = undefined;
        for (const stop of stops) stop();
        clearTimeout(roomTimer);
        clearTimeout(threadTimer);
        changes.stop();
        lights.dispose();
      };
    },
  };
}
