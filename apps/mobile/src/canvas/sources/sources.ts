import { collectionWords } from "@dohc/interface-words/collections";
import type { TableTarget } from "../../collections/collectionStore";
import { documentCollectionName, type NamedFolder } from "../../collections/documentCollectionName";
import { fileRoute } from "../../workspace/fileRoute";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import {
  safeBrowserTitle,
  workReferences,
  type BrowserCard,
  type WorkCard,
} from "@dohc/workspace-contracts/canvas";
import { PHONE_WORK_REFERENCE_BATCH, type FileChange } from "@dohc/workspace-contracts/phone-reads";
import { phonePageUrl } from "@dohc/workspace-contracts/browser-url";
import type { WorkspaceApps } from "../../apps/appStore";
import { pageTitle } from "../../home/homeModel";
import { sameFields } from "../../sameFields";
import type { SignIn } from "../../server/account";
import type { Model } from "../../server/api";
import { requestGenerations } from "../../server/client";
import { appName } from "../../server/phoneApps";
import type { SketchReadResult } from "../../server/phoneSketches";
import { views, type WorkspaceData } from "../../server/workspaceData";
import {
  readWorkReferences,
  type FeedChanges,
  type PageRead,
  type WorkDestination,
} from "../../server/workspaceReads";
import { sketchTitle } from "../../sketches/sketchList";
import type { WidgetChanges } from "./changes";

type Web = Pick<Model<typeof BrowserCard>, "id" | "reference" | "browser">;
type Card = Pick<Model<typeof WorkCard>, "id" | "reference" | "view"> | Web;
const isWeb = (card: Card): card is Web => card.reference === "browser";
export type Canvas = { workspaceId: string; instance: number; cards: readonly Card[] };
export type Source =
  | { kind: "browser"; name: string; host: string; desktop: boolean }
  | { kind: "loading" | "unavailable" }
  | { kind: "list"; name: string; presentation?: string; caption?: string }
  | { kind: "page" | "sketch" | "file" | "app"; name: string };
type Route = ReturnType<typeof fileRoute> | "/app-run";
type Host = {
  signIn: Pick<SignIn, "client" | "isCurrent">;
  data: Pick<
    WorkspaceData,
    "isOpen" | "instance" | "workspaceId" | "state" | "save" | "invalidate"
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
  /** A widget the server could not be asked about, by its name, with Try again. */
  openFailed(name: string, retry: () => void): void;
  /** The workspace's Document Collections as last read, for their names. */
  documentCollections(): readonly NamedFolder[] | null;
  changes: WidgetChanges;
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
    return { kind: "app", name: appName(to) };
  return { kind: "unavailable" };
}

/** How many names a workspace keeps, dropping the oldest. A canvas holds tens of widgets. */
const MAX_NAMES = 2000;

/** One showing of one canvas. Never keep a path, title or publication as authorization to open it. */
export function canvasSources(canvas: Canvas, host: Host, changed: () => void) {
  const { data, signIn, apps } = host;
  const { workspaceId, instance } = canvas;
  const current = () =>
    data.workspaceId === workspaceId &&
    data.instance === instance &&
    data.isOpen() &&
    signIn.isCurrent();
  const live = () => !closed && current();
  const work = new Set(workReferences(canvas.cards));
  const references = [...work];
  const cards = new Map(
    canvas.cards.filter((c) => isWeb(c) || work.has(c.reference)).map((c) => [c.id, c]),
  );
  const pages = new Map(
    canvas.cards.flatMap((c) =>
      isWeb(c) ? [[c.id, startPage(c, signIn.client.origin)] as const] : [],
    ),
  );
  const labels = new Map<string, { presentation?: string; caption: string }>();
  const counts = new Map<string, number>();
  for (const card of cards.values()) {
    if (isWeb(card)) continue;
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
  const follows = requestGenerations();
  /** References whose file the feed says changed, still to be asked about. */
  const due = new Set<string>();
  let following = false;
  let closed = true;
  let opening: string | null = null;
  /** Counts lookups as they start, for refreshes and taps together, and which one last answered each reference. */
  let lookups = 0;
  const latest = new Map<string, number>();
  const shown = new Map<string, Source>();
  const targets = new Map<string, WorkDestination>();
  const read = (refs: string[], signal: AbortSignal) =>
    readWorkReferences(signIn.client, workspaceId, refs, signal, "canvas").catch(() => null);

  /** What each reference was last called. It shows until the server answers, and never decides what opens. */
  const names = () => data.state(views.widgetNames).value;

  /** Shows what the server answered, and keeps its name for the next showing. A lookup started later has the last word. */
  function answered(
    found: Readonly<Record<string, WorkDestination>>,
    refs: readonly string[],
    lookup: number,
  ) {
    const saved = names();
    const next = { ...saved };
    const latestChanges = new Map<string, FileChange | undefined>();
    for (const ref of refs) {
      if ((latest.get(ref) ?? 0) > lookup) continue;
      latest.set(ref, lookup);
      const to = found[ref] ?? null;
      const source = sourceOf(to, host);
      targets.set(ref, to);
      shown.set(ref, source);
      latestChanges.set(ref, to?.kind === "file" ? to.change : undefined);
      if (to === null) delete next[ref];
      else if ("name" in source && source.kind !== "browser") {
        const { kind, name } = source;
        const before = next[ref];
        if (before?.kind !== kind || before.name !== name) {
          delete next[ref];
          next[ref] = { kind, name };
        }
      }
    }
    if (!sameFields(saved ?? {}, next))
      data.save(views.widgetNames, Object.fromEntries(Object.entries(next).slice(-MAX_NAMES)));
    host.changes.take(latestChanges);
  }

  async function refresh() {
    if (!live()) return;
    const { id, signal } = reads.nextAbortable();
    for (let i = 0; i < references.length; i += PHONE_WORK_REFERENCE_BATCH) {
      const batch = references.slice(i, i + PHONE_WORK_REFERENCE_BATCH);
      const lookup = ++lookups;
      const found = await read(batch, signal);
      if (!live() || !reads.isLatest(id)) return;
      if (found) answered(found, batch, lookup);
      // The server didn't answer. A widget it named before keeps its name.
      else
        for (const ref of batch)
          if (!shown.has(ref) && !names()?.[ref]) shown.set(ref, { kind: "unavailable" });
      changed();
    }
  }

  /**
   * Asks again about the placed files a feed answer names. New content leaves the file list as it was, so nothing else
   * would. A file no lookup has found yet is left to the lookup on its way.
   */
  async function follow(changes: FeedChanges | null) {
    if (!live()) return;
    if (changes === null) return refresh();
    if (!changes.files) return;
    const ids = new Set(changes.files);
    for (const [ref, to] of targets)
      if (to?.kind === "file" && to.objectId && (ids.size === 0 || ids.has(to.objectId)))
        due.add(ref);
    if (following) return;
    following = true;
    const { id, signal } = follows.nextAbortable();
    while (due.size > 0) {
      const batch = [...due].slice(0, PHONE_WORK_REFERENCE_BATCH);
      for (const ref of batch) due.delete(ref);
      const lookup = ++lookups;
      const found = await read(batch, signal);
      if (!follows.isLatest(id)) return;
      if (!live()) break;
      if (found) {
        answered(found, batch, lookup);
        changed();
      }
    }
    following = false;
  }

  async function open(cardId: string) {
    const card = cards.get(cardId);
    if (!card || !live()) return;
    const address = pages.get(cardId)?.address;
    if (isWeb(card) && !address) return;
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
    const view = isWeb(card) ? undefined : card.view;
    const lookup = ++lookups;
    const found = await read([reference], signal);
    if (!here()) return;
    const named = shown.get(reference) ?? names()?.[reference];
    if (!found && named && "name" in named) {
      opening = null;
      changed();
      host.closeLibrary();
      return host.openFailed(named.name, () => void open(cardId));
    }
    if (found) answered(found, [reference], lookup);
    const to = (found && targets.get(reference)) ?? null;
    const source = sourceOf(to, host);
    if (to?.kind === "app" && source.kind === "app" && apps) {
      const opened = await apps.open({ ...to, name: source.name }, signal).catch(() => false);
      if (!here()) return;
      if (opened) return host.push("/app-run");
    }
    opening = null;
    if (!found || source.kind === "app") shown.set(reference, { kind: "unavailable" });
    changed();
    if (to?.kind === "collection" && source.kind === "list") {
      return host.openList(to.datasetId, { tableId: to.tableId, kind: "table", ...view });
    }
    const folder = to?.kind === "file" && to.objectId ? documentCollectionFolder(to.path) : null;
    if (folder && source.kind === "list") {
      host.changes.opened(reference);
      return host.push(fileRoute("document-collection", workspaceId, folder, { instance }));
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
      host.changes.opened(reference);
      return host.push(fileRoute(source.kind, workspaceId, path, { objectId, instance }));
    }
  }
  return {
    refresh,
    follow,
    open,
    change(cardId: string) {
      const card = cards.get(cardId);
      return card && !isWeb(card) && current() ? host.changes.change(card.reference) : null;
    },
    /** These widgets are on screen now. */
    saw(cardIds: readonly string[]) {
      if (!live()) return;
      const refs = cardIds.flatMap((id) => cards.get(id)?.reference ?? []);
      if (host.changes.saw(refs)) changed();
    },
    target(reference: string) {
      return live() ? (targets.get(reference) ?? null) : null;
    },
    placesDocumentCollection() {
      return [...targets.values()].some(
        (to) => to?.kind === "file" && documentCollectionFolder(to.path) !== null,
      );
    },
    /** By the names as last read, so it holds while a tapped widget opens or another screen covers the canvas. */
    placesSketch() {
      return references.some((ref) => (shown.get(ref) ?? names()?.[ref])?.kind === "sketch");
    },
    source(cardId: string): Source {
      const card = cards.get(cardId);
      if (!card || !current()) return { kind: "unavailable" };
      if (opening === cardId) return { kind: "loading" };
      const to = targets.get(card.reference);
      // Named as it shows, not as it was found: the list can arrive, or a Collection be renamed, after the lookup.
      const source =
        pages.get(cardId)?.source ??
        (to?.kind === "file" && documentCollectionFolder(to.path)
          ? sourceOf(to, host)
          : (shown.get(card.reference) ?? names()?.[card.reference]));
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
        follows.abort();
        following = false;
        due.clear();
        opening = null;
        shown.clear();
        targets.clear();
      };
    },
  };
}
