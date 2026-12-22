import { collectionWords } from "@dohc/interface-words/collections";
import type { TableTarget } from "../../collections/collectionStore";
import { documentCollectionName, type NamedFolder } from "../../collections/documentCollectionName";
import { routeParam } from "../../collections/documentCollectionRoute";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import {
  safeBrowserTitle,
  workReferences,
  type BrowserCard,
  type WorkCard,
} from "@dohc/workspace-contracts/canvas";
import { PHONE_WORK_REFERENCE_BATCH } from "@dohc/workspace-contracts/phone-reads";
import { phonePageUrl } from "@dohc/workspace-contracts/browser-url";
import type { WorkspaceApps } from "../../apps/appStore";
import { pageTitle } from "../../home/homeModel";
import type { SignIn } from "../../server/account";
import type { Model } from "../../server/api";
import { requestGenerations } from "../../server/client";
import { appName } from "../../server/phoneApps";
import type { SketchReadResult } from "../../server/phoneSketches";
import { views, type WorkspaceData } from "../../server/workspaceData";
import {
  readWorkReferences,
  type PageRead,
  type WorkDestination,
} from "../../server/workspaceReads";
import { sketchTitle } from "../../sketches/sketchList";

type Web = Pick<Model<typeof BrowserCard>, "id" | "reference" | "browser">;
type Card = Pick<Model<typeof WorkCard>, "id" | "reference" | "view"> | Web;
export type Canvas = { workspaceId: string; instance: number; cards: readonly Card[] };
export type Source =
  | { kind: "browser"; name: string; host: string; desktop: boolean }
  | { kind: "loading" | "unavailable" }
  | { kind: "list"; name: string; presentation?: string; caption?: string }
  | { kind: "page" | "sketch" | "file" | "app"; name: string };
type Route =
  | {
      pathname: "/page" | "/file" | "/sketch" | "/document-collection";
      params: Record<string, string>;
    }
  | "/app-run";
type Host = {
  signIn: Pick<SignIn, "client" | "isCurrent">;
  data: Pick<
    WorkspaceData,
    "isOpen" | "instance" | "workspaceId" | "joined" | "state" | "invalidate"
  >;
  apps: Pick<WorkspaceApps, "isLive" | "open" | "workspaceId"> | null;
  lists: boolean;
  push(route: Route): void;
  android: boolean;
  closeLibrary(): void;
  loadBrowser(): Promise<{
    openBrowserAsync(url: string, options?: { browserPackage: string }): Promise<unknown>;
    getCustomTabsSupportingBrowsersAsync(): Promise<{
      preferredBrowserPackage?: string;
      servicePackages: string[];
    }>;
  }>;
  browserFailure(retry: () => void): void;
  openList(datasetId: string, target: TableTarget): void;
  /** The workspace's Document Collections as last read, for their names. */
  documentCollections(): readonly NamedFolder[] | null;
};

function startPage({ browser }: Web, origin: string) {
  const url = new URL(browser.url);
  const address = browser.profile === "incognito" ? null : phonePageUrl(url, origin);
  const name = safeBrowserTitle(browser.title, url.href) || url.host;
  return { address, source: { kind: "browser", name, host: url.host, desktop: !address } as const };
}

/** The folder of a Document Collection placed by its collection.yaml, as the desktop places one, or null. */
export function documentCollectionFolder(path: string): string | null {
  if (!path.endsWith("/collection.yaml")) return null;
  const folder = path.slice(0, -"/collection.yaml".length);
  return folder.length > 0 ? folder : null;
}

export function fileSource(path: string, collections: readonly NamedFolder[] | null): Source {
  const folder = documentCollectionFolder(path);
  if (folder) return { kind: "list", name: documentCollectionName(folder, collections) };
  const kind = fileKindForPath(path).displayKind;
  if (kind === "markdown") return { kind: "page", name: pageTitle(path) };
  if (kind === "drawing") return { kind: "sketch", name: sketchTitle(path) };
  return { kind: "file", name: path.slice(path.lastIndexOf("/") + 1) };
}
function sourceOf(to: WorkDestination, host: Host): Source {
  if (to?.kind === "file" && to.objectId) {
    return fileSource(to.path, host.documentCollections());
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
  const scope = { workspace: routeParam(workspaceId), instance: String(instance) };
  const live = () =>
    !closed &&
    !data.joined &&
    data.workspaceId === workspaceId &&
    data.instance === instance &&
    data.isOpen() &&
    signIn.isCurrent();
  const work = new Set(workReferences(canvas.cards));
  const references = [...work];
  const cards = new Map(
    canvas.cards.filter((c) => "browser" in c || work.has(c.reference)).map((c) => [c.id, c]),
  );
  const pages = new Map(
    canvas.cards.flatMap((c) =>
      "browser" in c ? [[c.id, startPage(c, signIn.client.origin)] as const] : [],
    ),
  );
  const labels = new Map<string, { presentation?: string; caption: string }>();
  const counts = new Map<string, number>();
  for (const card of cards.values()) {
    if ("browser" in card) continue;
    const { kind, search, filters } = card.view ?? { kind: "table" };
    const key = card.reference + kind;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (kind === "table" && count === 1 && !search && !filters?.length) continue;
    const type = kind === "table" ? collectionWords.list : collectionWords[kind];
    const presentation = count > 1 ? type + " " + count : kind === "table" ? undefined : type;
    const parts = [
      search && collectionWords.searchFor(search),
      filters?.length ? collectionWords.filterCount(filters.length) : null,
    ];
    labels.set(card.id, { presentation, caption: parts.filter(Boolean).join(" · ") });
  }
  const reads = requestGenerations();
  const taps = requestGenerations();
  let closed = true;
  let opening: string | null = null;
  const shown = new Map<string, Source>();
  const targets = new Map<string, WorkDestination>();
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
        if (shown.get(ref) === before.get(ref)) {
          const to = found?.[ref] ?? null;
          targets.set(ref, to);
          shown.set(ref, sourceOf(to, host));
        }
      changed();
    }
  }

  async function open(cardId: string) {
    const card = cards.get(cardId);
    if (!card || !live()) return;
    const address = pages.get(cardId)?.address;
    if ("browser" in card && !address) return;
    const { reference } = card;
    const { id, signal } = taps.nextAbortable();
    const here = () => live() && taps.isLatest(id);
    opening = cardId;
    changed();
    if (address) {
      try {
        const browser = await host.loadBrowser();
        if (!here()) return;
        if (host.android) {
          // An unscoped Android intent can open a linked app instead of a browser.
          const { preferredBrowserPackage, servicePackages } =
            await browser.getCustomTabsSupportingBrowsersAsync();
          if (!here()) return;
          // The default browser can hide other browsers from the activity query.
          const browserPackage = preferredBrowserPackage || servicePackages[0];
          if (!browserPackage) throw Error();
          await browser.openBrowserAsync(address, { browserPackage });
        } else await browser.openBrowserAsync(address);
      } catch {
        if (here()) {
          host.closeLibrary();
          host.browserFailure(() => void open(cardId));
        }
      } finally {
        if (here()) {
          opening = null;
          changed();
        }
      }
      return;
    }
    const view = "view" in card ? card.view : undefined;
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
    targets.set(reference, to);
    shown.set(reference, source.kind === "app" ? { kind: "unavailable" } : source);
    changed();
    if (to?.kind === "collection" && source.kind === "list") {
      return host.openList(to.datasetId, { tableId: to.tableId, kind: "table", ...view });
    }
    const folder = to?.kind === "file" && to.objectId ? documentCollectionFolder(to.path) : null;
    if (folder && source.kind === "list") {
      return host.push({
        pathname: "/document-collection",
        params: { ...scope, path: routeParam(folder) },
      });
    }
    if (
      to?.kind === "file" &&
      to.objectId &&
      (source.kind === "page" || source.kind === "file" || source.kind === "sketch")
    ) {
      const { path, objectId } = to;
      if (source.kind === "page" || source.kind === "sketch") {
        // A copy of this same page or sketch shows while it reads again. The path may have held another before.
        const view = source.kind === "page" ? views.page(path) : views.sketch(path);
        const held = data.state<PageRead | SketchReadResult>(view).value;
        const same = held?.kind === source.kind && "objectId" in held && held.objectId === objectId;
        data.invalidate(view, held !== null && !same);
      }
      const params = { ...scope, path: routeParam(path), objectId: routeParam(objectId) };
      return host.push({ pathname: `/${source.kind}`, params });
    }
  }
  return {
    refresh,
    open,
    target(reference: string) {
      return live() ? (targets.get(reference) ?? null) : null;
    },
    placesDocumentCollection() {
      return [...targets.values()].some(
        (to) => to?.kind === "file" && documentCollectionFolder(to.path) !== null,
      );
    },
    source(cardId: string): Source {
      const card = cards.get(cardId);
      if (!card || !live()) return { kind: "unavailable" };
      if (opening === cardId) return { kind: "loading" };
      const to = targets.get(card.reference);
      // Named as it shows, not as it was found: the list can arrive, or a Collection be renamed, after the lookup.
      const source =
        pages.get(cardId)?.source ??
        (to?.kind === "file" && documentCollectionFolder(to.path)
          ? sourceOf(to, host)
          : shown.get(card.reference));
      const label = labels.get(cardId);
      if (source?.kind === "list" && label) return { ...source, ...label };
      return source ?? { kind: "loading" };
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
        targets.clear();
      };
    },
  };
}
