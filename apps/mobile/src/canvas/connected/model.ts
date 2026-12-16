import { canvasFolder, Layout } from "@dohc/workspace-contracts/canvas";
import { sameFields } from "../../sameFields";
import type { SignIn } from "../../server/account";
import type { Model } from "../../server/api";
import {
  views,
  type ReadProblem,
  type View,
  type ViewState,
  type WorkspaceData,
} from "../../server/workspaceData";
import type { ChatGroup, WorkspaceFile } from "../../server/workspaceReads";

export type CanvasLayout = Model<typeof Layout>;
export type CanvasCard = CanvasLayout["cards"][number];
export type ConnectedCanvas =
  | {
      readonly id: string;
      readonly status: "ready";
      readonly layout: CanvasLayout;
      readonly roomId: string;
      readonly groupId: string;
    }
  | {
      readonly id: string;
      readonly status: "invalid" | "missing" | "locked" | "room-unavailable" | "loading" | "error";
    };

export interface Inventory {
  readonly status: "unavailable" | "loading" | "error" | "ready";
  readonly workspaceId: string | null;
  readonly instance: number | null;
  readonly canvases: readonly ConnectedCanvas[];
  readonly problem: ReadProblem | null;
}

const unavailable: Inventory = {
  status: "unavailable",
  workspaceId: null,
  instance: null,
  canvases: [],
  problem: null,
};
const fresh = <T>(state: ViewState<T>) =>
  state.stale || state.fromCache || state.problem ? null : state.value;

function markers(files: readonly WorkspaceFile[]) {
  return files.flatMap(({ path, objectId }) => {
    const id = /^canvas-([\da-f-]{36})\/canvas\.dohc\.json$/u.exec(path)?.[1];
    return id && Layout.shape.id.safeParse(id).success
      ? [{ id, view: views.canvas(id, objectId) }]
      : [];
  });
}

function bind(
  data: WorkspaceData,
  { id, view }: ReturnType<typeof markers>[number],
  groups: readonly ChatGroup[],
): ConnectedCanvas {
  const state = data.state(view);
  const value = fresh(state);
  if (!value) return { id, status: state.problem ? "error" : "loading" };
  if (value.status !== "ready") return { id, status: value.status };
  const { layout } = value;
  const { roomId } = layout;
  const matches = groups.filter((group) => group.channelWireId === roomId);
  const group = matches[0];
  if (
    !roomId ||
    matches.length !== 1 ||
    !group ||
    group.kind !== "group" ||
    group.type !== "chat" ||
    group.access !== undefined ||
    group.archived ||
    groups.some((other) => other !== group && other.id === group.id)
  )
    return { id, status: "room-unavailable" };
  // fileFolder is the channel folder only when the owner's attachment scope covers it.
  if (group.fileFolder === undefined) return { id, status: "locked" };
  if (group.fileFolder !== canvasFolder(id)) return { id, status: "room-unavailable" };
  return { id, status: "ready", layout, roomId, groupId: group.id };
}

/** A projection of the open store. Only the marker subscriptions vary with the file listing. */
export function connectedCanvases(
  data: WorkspaceData | null,
  signIn: Pick<SignIn, "isCurrent"> | null,
) {
  const current = () => data?.role === "owner" && data.isOpen() && signIn?.isCurrent();
  let previous: Inventory = unavailable;
  let listing: readonly WorkspaceFile[] | null = null;
  let entries: ReturnType<typeof markers> = [];
  function listed() {
    const files = data && fresh(data.state(views.files));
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
    const groups = fresh(chats);
    const ready = !problem && fresh(files) && groups;
    const rows = ready ? listed().map((entry) => bind(data, entry, groups)) : [];
    const canvases =
      rows.length === previous.canvases.length &&
      rows.every((row, i) => sameFields(row, previous.canvases[i]!))
        ? previous.canvases
        : rows;
    const next: Inventory = {
      status: problem ? "error" : ready ? "ready" : "loading",
      workspaceId: data.workspaceId,
      instance: data.instance,
      problem,
      canvases,
    };
    if (!sameFields(previous, next)) previous = next;
    return previous;
  }

  function subscribe(notify: () => void) {
    if (!data || !current()) return () => {};
    const watching = new Map<string, () => void>();
    function listingChanged() {
      if (!data || !current()) return notify();
      // A restored listing can be current with respect to the feed for ever.
      // Confirm it once with this sign-in before binding anything to a Room.
      for (const view of [views.files, views.chats] as View<unknown>[]) {
        const state = data.state(view);
        if (state.fromCache && !state.loading && !state.problem) data.retry(view);
      }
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
    const files = data.subscribe(views.files, listingChanged);
    const chats = data.subscribe(views.chats, listingChanged);
    const feed = data.subscribeFeed(notify);
    listingChanged();
    return () => {
      files();
      chats();
      feed();
      for (const stop of watching.values()) stop();
    };
  }

  async function refresh() {
    if (!data || !current()) return;
    if (data.feed().problem) data.retryFeed();
    await Promise.all([data.refresh(views.files), data.refresh(views.chats)]);
    if (!current()) return;
    await Promise.all(
      listed()
        .filter(({ view }) => !data.state(view).loading)
        .map(({ view }) => data.refresh(view)),
    );
  }
  return { snapshot, subscribe, refresh };
}
