import { canvasWords } from "@dohc/interface-words/workspace";
import {
  canvasFolder,
  CreateCanvas,
  createdRoomId,
  isKnownCard,
  Layout,
  KnownCard,
  starterTitle,
} from "@dohc/workspace-contracts/canvas";
import { sameFields } from "../../sameFields";
import type { SignIn } from "../../server/account";
import type { Model } from "../../server/api";
import {
  keep,
  views,
  type ReadProblem,
  type View,
  type ViewState,
  type WorkspaceData,
} from "../../server/workspaceData";
import type { ChatGroup, WorkspaceFile } from "../../server/workspaceReads";
import { holdMarkers, readMarkerFirst, type Marker } from "./marker";

export type CanvasLayout = Model<typeof Layout>;
export type CanvasCard = Model<typeof KnownCard>;
export const shownCards = (layout: CanvasLayout) =>
  layout.cards.filter((card): card is CanvasCard => isKnownCard(card));
export type ConnectedCanvas =
  | {
      readonly id: string;
      readonly status: "unfinished";
      readonly title: string;
      readonly autoTitle?: "available";
    }
  | {
      readonly id: string;
      readonly status: "ready";
      readonly objectId: string;
      readonly layout: CanvasLayout;
      readonly roomId: string;
      readonly groupId: string;
    }
  | {
      readonly id: string;
      readonly status: "locked" | "room-unavailable";
      readonly title: string;
    }
  | { readonly id: string; readonly status: "invalid" | "missing" | "loading" }
  | { readonly id: string; readonly status: "error"; readonly problem: ReadProblem };
type Unready = Exclude<ConnectedCanvas, { status: "ready" }>;
/**
 * A canvas to show, from what the phone last read. It carries no Room, Group or object, so nothing can write to it or
 * open its Room: those take a ConnectedCanvas, which the server has confirmed.
 */
export type DrawnCanvas =
  | { readonly id: string; readonly status: "ready"; readonly layout: CanvasLayout }
  | Unready;

type DeletedCanvas = { readonly id: string; readonly status: "deleted"; readonly title: string };

export interface Inventory {
  readonly status: "unavailable" | "loading" | "error" | "ready";
  readonly workspaceId: string | null;
  readonly instance: number | null;
  readonly canvases: readonly ConnectedCanvas[];
  /** What to show for them. A saved or changed layout shows here while the server confirms it. */
  readonly drawn: readonly DrawnCanvas[];
  readonly deleted: readonly DeletedCanvas[];
  readonly problem: ReadProblem | null;
}

// Desktop can restore a deleted canvas, so its name is still taken.
export function nextCanvasTitle(home: Pick<Inventory, "canvases" | "deleted" | "status">) {
  if (home.status !== "ready") return null;
  const titles = home.deleted.map((entry) => entry.title);
  for (const entry of home.canvases) {
    if (entry.status === "loading" || entry.status === "error") return null;
    if (entry.status === "ready") titles.push(entry.layout.title);
    if ("title" in entry) titles.push(entry.title);
  }
  return starterTitle(titles);
}

/** The name each canvas's folder shows, by its folder. On disk the folder holds only the canvas's ID. */
export function canvasNames(home: Pick<Inventory, "canvases" | "deleted">) {
  const names = new Map<string, string>();
  for (const entry of home.canvases) {
    if (entry.status === "ready") names.set(canvasFolder(entry.id), entry.layout.title);
    if ("title" in entry) names.set(canvasFolder(entry.id), entry.title);
  }
  for (const entry of home.deleted) names.set(canvasFolder(entry.id), entry.title);
  return names;
}

/** A folder path as a person reads it, with a canvas's title in place of its ID, or only "Canvas" until it is read. */
export function folderName(folder: string, names?: ReadonlyMap<string, string>) {
  const [first = "", ...rest] = folder.split("/");
  const canvas = /^canvas-[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/u.test(first);
  return [names?.get(first) ?? (canvas ? canvasWords.canvas : first), ...rest].join("/");
}

const unavailable: Inventory = {
  status: "unavailable",
  workspaceId: null,
  instance: null,
  canvases: [],
  drawn: [],
  deleted: [],
  problem: null,
};
const fresh = <T>(state: ViewState<T>) =>
  state.stale || state.fromCache || state.problem ? null : state.value;
const listings: View<unknown>[] = [views.files, views.chats];

function markers(files: readonly WorkspaceFile[]) {
  return files.flatMap(({ path, objectId }) => {
    const id = /^canvas-([\da-f-]{36})\/canvas\.dohc\.json$/u.exec(path)?.[1];
    return id && Layout.shape.id.safeParse(id).success
      ? [{ id, objectId, view: views.canvas(id, objectId) }]
      : [];
  });
}

function indexGroups(groups: readonly ChatGroup[]) {
  // A missing wire can mean unfinished creation. A repeated wire, even the same object twice, cannot.
  const byWire = new Map<string, ChatGroup | null>();
  const byId = new Map<string, ChatGroup | null>();
  for (const group of groups) {
    const { channelWireId, id } = group;
    if (channelWireId !== undefined)
      byWire.set(channelWireId, byWire.has(channelWireId) ? null : group);
    const other = byId.get(id);
    byId.set(id, other === undefined || other === group ? group : null);
  }
  // Only recovery of an unfinished creation needs to check every Group's folder.
  let folders: Set<string | undefined> | undefined;
  function hasFolder(folder: string) {
    folders ??= new Set(groups.map((group) => group.fileFolder));
    return folders.has(folder);
  }
  return { byWire, byId, hasFolder };
}

function unconfirmed(id: string, problem: ReadProblem | null): Unready {
  return problem ? { id, status: "error", problem } : { id, status: "loading" };
}

function bind(
  { id, objectId }: ReturnType<typeof markers>[number],
  value: Marker,
  groups: () => ReturnType<typeof indexGroups>,
): ConnectedCanvas | DeletedCanvas {
  if (value.status !== "ready") return { id, status: value.status };
  const { layout } = value;
  if (layout.deleted) return { id, status: "deleted", title: layout.title };
  const { roomId, title, autoTitle } = layout;
  if (!roomId) return { id, status: "room-unavailable", title };
  const { byWire, byId, hasFolder } = groups();
  const group = byWire.get(roomId);
  // A phone may have closed between creating the layout and its Room. Only
  // the relay can confirm that this is the original file and creation.
  if (
    group === undefined &&
    roomId === createdRoomId(id) &&
    !hasFolder(canvasFolder(id)) &&
    autoTitle !== "generated" &&
    CreateCanvas.safeParse({ requestId: id, title, autoTitle }).success
  )
    return { id, status: "unfinished", title, autoTitle };
  if (
    !group ||
    group.kind !== "group" ||
    group.type !== "chat" ||
    group.archived ||
    byId.get(group.id) !== group
  )
    return { id, status: "room-unavailable", title };
  // fileFolder is the channel folder only when the owner's attachment scope covers it.
  if (group.fileFolder === undefined) return { id, status: "locked", title };
  if (group.fileFolder !== canvasFolder(id)) return { id, status: "room-unavailable", title };
  return { id, objectId, status: "ready", layout, roomId, groupId: group.id };
}

/** A projection of the open store. Only the marker subscriptions vary with the file listing. */
export function connectedCanvases(
  data: WorkspaceData | null,
  signIn: (Pick<SignIn, "isCurrent"> & Partial<Pick<SignIn, "client">>) | null,
) {
  const current = () => data?.isOpen() && signIn?.isCurrent();
  let previous: Inventory = unavailable;
  let listing: readonly WorkspaceFile[] | null = null;
  let entries: ReturnType<typeof markers> = [];
  function listed() {
    // Saved layouts come off disk for the saved listing. Only `snapshot` decides what counts as confirmed.
    const files = data && data.state(views.files).value;
    if (listing !== files) {
      listing = files;
      entries = files ? markers(files) : [];
    }
    return entries;
  }

  function snapshot(): Inventory {
    if (!data || !current()) return unavailable;
    const files = data.state(views.files),
      chats = data.state(views.chats);
    const problem = files.problem ?? chats.problem ?? data.feed().problem;
    const ready = !problem && fresh(files) && fresh(chats);
    const rows: ConnectedCanvas[] = [];
    const drawn: DrawnCanvas[] = [];
    const deleted: DeletedCanvas[] = [];
    const groups = chats.value;
    if (files.value && groups) {
      let index: ReturnType<typeof indexGroups>;
      const lookup = () => (index ??= indexGroups(groups));
      for (const entry of listed()) {
        const state = data.state(entry.view);
        // The same checks, on what the phone last read. A Room or file that a confirmed listing lost fails them at once.
        const last = state.value && bind(entry, state.value, lookup);
        if (last?.status === "ready")
          drawn.push({ id: last.id, status: "ready", layout: last.layout });
        if (!ready) continue;
        const row = last && fresh(state) ? last : unconfirmed(entry.id, state.problem);
        if (row.status === "deleted") deleted.push(row);
        else {
          rows.push(row);
          // One last known as deleted stays hidden while it is checked. If that fails, it shows why.
          if (last?.status !== "ready" && (last?.status !== "deleted" || row.status === "error"))
            drawn.push(row as Unready);
        }
      }
    }
    const next: Inventory = {
      status: problem ? "error" : ready ? "ready" : "loading",
      workspaceId: data.workspaceId,
      instance: data.instance,
      problem,
      deleted: keep(previous.deleted, deleted, (row) => row.id, sameFields),
      canvases: keep(previous.canvases, rows, (row) => row.id, sameFields),
      drawn: keep(previous.drawn, drawn, (row) => row.id, sameFields),
    };
    if (!sameFields(previous, next)) previous = next;
    return previous;
  }

  const holder = {};
  const hold = (held: boolean) => signIn?.client && holdMarkers(signIn.client, holder, held);

  function subscribe(notify: () => void) {
    if (!data || !current()) return () => {};
    const watching = new Map<string, () => void>();
    function listingChanged() {
      if (!data || !current()) return notify();
      // A restored listing can match the feed forever. Confirm it once with this sign-in.
      for (const view of listings) {
        const state = data.state(view);
        if (state.fromCache && !state.loading && !state.problem) data.retry(view);
      }
      hold(
        listings.some((view) => {
          const state = data.state(view);
          return state.fromCache && !state.problem;
        }),
      );
      const wanted = new Set(listed().map(({ view }) => view.id));
      for (const [key, stop] of watching)
        if (!wanted.has(key)) {
          stop();
          watching.delete(key);
        }
      for (const { view } of listed())
        if (!watching.has(view.id)) watching.set(view.id, data.subscribe(view, notify));
      notify();
    }
    const stops = listings.map((view) => data.subscribe(view, listingChanged));
    // The feed says when the store stops. Its layouts must not keep the next store's waiting.
    stops.push(
      data.subscribeFeed(() => {
        if (!current()) hold(false);
        notify();
      }),
    );
    listingChanged();
    return () => {
      [...stops, ...watching.values()].forEach((stop) => stop());
      hold(false);
    };
  }

  async function refresh() {
    if (!data || !current()) return;
    if (data.feed().problem) data.retryFeed();
    await Promise.all(listings.map((view) => data.refresh(view)));
    if (!current()) return;
    await Promise.all(
      listed()
        .filter(({ view }) => !data.state(view).loading)
        .map(({ view }) => data.refresh(view)),
    );
  }
  /**
   * On a return to the canvas. The feed already reads again every file, layout and chat it reports as changed. It
   * can't report a change to who shares a Room's folder, which unlocks or locks a canvas, so the Groups read again.
   */
  async function recheck() {
    if (!data || !current()) return;
    const { problem, loading } = data.state(views.chats);
    data.retryFailed();
    // One already on its way may have been answered before the folder's sharing changed, so this replaces it.
    if (!problem || loading) await data.refresh(views.chats);
  }
  /** Confirms this canvas before the others: someone tapped a control that waits for it. */
  const confirmFirst = (id: string) => {
    if (signIn?.client) readMarkerFirst(signIn.client, id);
  };
  return { snapshot, subscribe, refresh, recheck, confirmFirst };
}
