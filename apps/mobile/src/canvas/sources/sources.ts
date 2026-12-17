import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { WorkReference } from "@dohc/workspace-contracts/links";
import { PHONE_WORK_REFERENCE_BATCH } from "@dohc/workspace-contracts/phone-reads";
import type { WorkspaceApps } from "../../apps/appStore";
import { pageTitle } from "../../home/homeModel";
import type { SignIn } from "../../server/account";
import { requestGenerations } from "../../server/client";
import { appName } from "../../server/phoneApps";
import { views, type WorkspaceData } from "../../server/workspaceData";
import { readWorkReferences, type WorkDestination } from "../../server/workspaceReads";
import { sketchTitle } from "../../sketches/sketchList";
import type { CanvasCard } from "../connected/model";

type Card = Pick<CanvasCard, "id" | "reference" | "view">;
export type Canvas = { workspaceId: string; instance: number; cards: readonly Card[] };
export type Source =
  | { kind: "loading" | "unavailable" }
  | { kind: "page" | "sketch" | "file" | "app" | "list"; name: string };
type Route =
  | { pathname: "/page" | "/file" | "/sketch" | "/collection"; params: Record<string, string> }
  | "/app-run";
type Host = {
  signIn: Pick<SignIn, "client" | "isCurrent">;
  data: Pick<WorkspaceData, "isOpen" | "instance" | "workspaceId" | "joined" | "invalidate">;
  apps: Pick<WorkspaceApps, "isLive" | "open" | "workspaceId"> | null;
  lists: boolean;
  push(route: Route): void;
  confirmFilters(): Promise<boolean>;
};

// Expo decodes query values again in useLocalSearchParams.
const param = (value: string) => value.replaceAll("%", "%25");

function sourceOf(to: WorkDestination, host: Host): Source {
  if (to?.kind === "file" && to.objectId) {
    const kind = fileKindForPath(to.path).displayKind;
    if (kind === "markdown") return { kind: "page", name: pageTitle(to.path) };
    if (kind === "drawing") return { kind: "sketch", name: sketchTitle(to.path) };
    return { kind: "file", name: to.path.slice(to.path.lastIndexOf("/") + 1) };
  }
  if (to?.kind === "collection" && to.name && host.lists) return { kind: "list", name: to.name };
  if (to?.kind === "app" && host.apps?.workspaceId === host.data.workspaceId && host.apps.isLive())
    return { kind: "app", name: appName({ ...to, member: null }) };
  return { kind: "unavailable" };
}

/** One showing of one canvas. Never keep a path, title or publication as authorization to open it. */
export function canvasSources(canvas: Canvas, host: Host, changed: () => void) {
  const { data, signIn, apps } = host;
  const { workspaceId, instance } = canvas;
  const scope = { workspace: param(workspaceId), instance: String(instance) };
  const live = () =>
    !closed &&
    !data.joined &&
    data.workspaceId === workspaceId &&
    data.instance === instance &&
    data.isOpen() &&
    signIn.isCurrent();
  const cards = new Map(
    canvas.cards.filter((c) => WorkReference.safeParse(c.reference).success).map((c) => [c.id, c]),
  );
  const references = [...new Set([...cards.values()].map((c) => c.reference))];
  const reads = requestGenerations();
  const taps = requestGenerations();
  let closed = true;
  let opening: string | null = null;
  const shown = new Map<string, Source>();
  const read = (refs: string[], signal: AbortSignal) =>
    readWorkReferences(signIn.client, workspaceId, refs, signal, "canvas").catch(() => null);

  async function refresh() {
    if (!live()) return;
    const { id, signal } = reads.nextAbortable();
    const before = new Map(shown);
    for (let i = 0; i < references.length; i += PHONE_WORK_REFERENCE_BATCH) {
      const batch = references.slice(i, i + PHONE_WORK_REFERENCE_BATCH);
      const found = await read(batch, signal);
      if (!live() || !reads.isLatest(id)) return;
      for (const ref of batch)
        if (shown.get(ref) === before.get(ref))
          shown.set(ref, sourceOf(found?.[ref] ?? null, host));
      changed();
    }
  }

  async function open(cardId: string) {
    const card = cards.get(cardId);
    if (!card || !live()) return;
    const { reference, view } = card;
    const { id, signal } = taps.nextAbortable();
    const here = () => live() && taps.isLatest(id);
    opening = reference;
    changed();
    const to = (await read([reference], signal))?.[reference] ?? null;
    if (!here()) return;
    const source = sourceOf(to, host);
    if (to?.kind === "app" && source.kind === "app" && apps) {
      const opened = await apps
        .open({ ...to, member: null, name: source.name }, signal)
        .catch(() => false);
      if (!here()) return;
      if (opened) return host.push("/app-run");
    }
    opening = null;
    shown.set(reference, source.kind === "app" ? { kind: "unavailable" } : source);
    changed();
    if (to?.kind === "collection" && source.kind === "list") {
      if (view?.filters?.length && (!(await host.confirmFilters()) || !here())) return;
      return host.push({
        pathname: "/collection",
        params: {
          ...scope,
          id: param(to.datasetId),
          table: param(to.tableId),
          ...(view?.search ? { search: param(view.search) } : {}),
          ...(view?.sort ? { field: view.sort.fieldId, direction: view.sort.direction } : {}),
        },
      });
    }
    if (
      to?.kind === "file" &&
      to.objectId &&
      (source.kind === "page" || source.kind === "file" || source.kind === "sketch")
    ) {
      const { path, objectId } = to;
      if (source.kind === "page") data.invalidate(views.page(path), true);
      if (source.kind === "sketch") data.invalidate(views.sketch(path), true);
      const params = { ...scope, path: param(path), objectId: param(objectId) };
      return host.push({ pathname: `/${source.kind}`, params });
    }
  }
  return {
    refresh,
    open,
    source(cardId: string): Source {
      const card = cards.get(cardId);
      if (!card || !live()) return { kind: "unavailable" };
      if (opening === card.reference) return { kind: "loading" };
      return shown.get(card.reference) ?? { kind: "loading" };
    },
    start() {
      closed = false;
      changed();
      return () => {
        closed = true;
        reads.abort();
        taps.abort();
        opening = null;
        shown.clear();
      };
    },
  };
}
