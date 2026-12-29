import { documentCollectionFolder } from "@dohc/workspace-contracts/collection";
import { collectionWords } from "@dohc/interface-words/collections";
import {
  recordKey,
  type TableTarget,
  type WorkspaceCollections,
} from "../../collections/collectionStore";
import { documentCollectionName, type NamedFolder } from "../../collections/documentCollectionName";
import {
  readRecordPreviews,
  sameRecord,
  type RecordPreview,
  type RecordTarget,
} from "../../collections/recordPreview";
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
import { collectionOperations } from "../../server/phoneCollections";
import type { SketchReadResult } from "../../server/phoneSketches";
import { views, type WorkspaceData } from "../../server/workspaceData";
import {
  cursorCovers,
  readWorkReferences,
  type FeedChanges,
  type PageRead,
  type WorkDestination,
  type WorkspaceFile,
} from "../../server/workspaceReads";
import { sketchTitle } from "../../sketches/sketchList";
import type { WidgetChange, WidgetChanges } from "./changes";

type Web = Pick<Model<typeof BrowserCard>, "id" | "reference" | "browser">;
type Card = Pick<Model<typeof WorkCard>, "id" | "reference" | "view"> | Web;
const isWeb = (card: Card): card is Web => card.reference === "browser";
export type Canvas = { workspaceId: string; instance: number; cards: readonly Card[] };
export type Source =
  | (RecordPreview & { opening?: true; pending?: "saving" | "unconfirmed" })
  | { kind: "browser"; name: string; host: string; desktop: boolean }
  | { kind: "loading" | "unavailable" }
  | { kind: "list"; name: string; presentation?: string; caption?: string }
  | { kind: "page" | "sketch" | "file" | "app"; name: string };
type Route = ReturnType<typeof fileRoute> | "/app-run" | "/collection-record";
type Host = {
  signIn: Pick<SignIn, "client" | "isCurrent">;
  data: Pick<
    WorkspaceData,
    "isOpen" | "instance" | "workspaceId" | "state" | "save" | "invalidate"
  >;
  apps: Pick<WorkspaceApps, "isLive" | "open" | "workspaceId"> | null;
  collections: Pick<
    WorkspaceCollections,
    "workspaceId" | "openRecordAt" | "subscribe" | "changes"
  > | null;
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
  if (
    to?.kind === "collection" &&
    to.name &&
    host.collections?.workspaceId === host.data.workspaceId
  )
    return { kind: "list", name: to.name };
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
  const collections = host.collections?.workspaceId === workspaceId ? host.collections : null;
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
  /** Files the feed says changed: the cursor that said so, and the last lookup started before it did. */
  const pending = new Map<string, { readonly cursor: string; readonly after: number }>();
  /** The feed cursor each reference's answer is sure to hold, or null from a server that doesn't say. */
  const holds = new Map<string, string | null>();
  let following = false;
  let closed = true;
  let opening: string | null = null;
  /** What changed in a widget's file is sliding in, so another tap opens nothing until the canvas shows again. */
  let showingChange = false;
  /** Counts lookups as they start, for refreshes and taps together, and which one last answered each reference. */
  let lookups = 0;
  const latest = new Map<string, number>();
  const shown = new Map<string, Source>();
  const targets = new Map<string, WorkDestination>();
  // An opaque reference may stop resolving, but it can't turn into another row or the whole table.
  const pins = new Map<string, RecordTarget>();
  let checkRecords: ReturnType<typeof setTimeout> | undefined;
  /** When each record was last read, since the last refresh that had to read them all began. */
  const readAt = new Map<string, number>();
  /** The Collections' files in the list last taken, and whether the server answered then. */
  let listing: string | undefined;
  const read = (refs: string[], signal: AbortSignal) =>
    readWorkReferences(signIn.client, workspaceId, refs, signal, "canvas").catch(() => null);

  /** What each reference was last called. It shows until the server answers, and never decides what opens. */
  const names = () => data.state(views.widgetNames).value;

  /** Shows what the server answered, and keeps its name for the next showing. A lookup started later has the last word. */
  function answered(
    found: Readonly<Record<string, WorkDestination>>,
    refs: readonly string[],
    lookup: number,
    cursor: string | null,
    records?: [string, RecordTarget][],
  ) {
    const saved = names();
    const next = { ...saved };
    const latestChanges = new Map<string, FileChange | undefined>();
    for (const ref of refs) {
      if ((latest.get(ref) ?? 0) > lookup) continue;
      latest.set(ref, lookup);
      holds.set(ref, cursor);
      const answer = found[ref] ?? null;
      const pin = pins.get(ref);
      const to = pin && !sameRecord(pin, answer) ? null : answer;
      targets.set(ref, to);
      latestChanges.set(ref, to?.kind === "file" ? to.currentChange : undefined);
      if (to?.kind === "record") {
        // Record titles are field values. Nothing from a record goes into the saved widget names.
        pins.set(ref, to);
        delete next[ref];
        if (collections && records) records.push([ref, to]);
        if (shown.get(ref)?.kind !== "record")
          shown.set(ref, { kind: collections && records ? "loading" : "unavailable" });
        continue;
      }
      const source = sourceOf(to, host);
      shown.set(ref, source);
      if (to === null) delete next[ref];
      else if ("name" in source && source.kind !== "browser" && source.kind !== "record") {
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

  /**
   * Asks where every widget's work is now, and reads its records. `keepRecent`, for a change that says nothing of
   * rows, keeps a record read in the last `views.collections.readsAgainMs`: reads share the sign-in's allowance, which
   * a burst of added files would spend, and a refused one leaves its cards unavailable until the next check.
   */
  async function refresh(keepRecent = false) {
    if (!live()) return;
    clearTimeout(checkRecords);
    const { readsAgainMs } = views.collections;
    const since = performance.now() - readsAgainMs;
    // Forgotten before reading, so a refresh that cuts this one short reads what it left. Once one is due, all are.
    if (!keepRecent || [...readAt.values()].some((at) => at <= since)) readAt.clear();
    const { id, signal } = reads.nextAbortable();
    const records: [string, RecordTarget][] = [];
    for (let i = 0; i < references.length; i += PHONE_WORK_REFERENCE_BATCH) {
      const batch = references.slice(i, i + PHONE_WORK_REFERENCE_BATCH);
      const lookup = ++lookups;
      const found = await read(batch, signal);
      if (!live() || !reads.isLatest(id)) return;
      if (found) answered(found.references, batch, lookup, found.cursor, records);
      // A saved name can stand while offline. Don't leave record values on screen without a fresh answer.
      else
        for (const ref of batch)
          if (
            (latest.get(ref) ?? 0) <= lookup &&
            (targets.get(ref)?.kind === "record" || (!shown.has(ref) && !names()?.[ref]))
          )
            shown.set(ref, { kind: "unavailable" });
      changed();
    }
    void catchUp();
    const kept = new Set(
      records
        .map(([ref]) => ref)
        .filter((ref) => readAt.has(ref) && shown.get(ref)?.kind === "record"),
    );
    const oldest = Math.min(...[...kept].map((ref) => readAt.get(ref)!));
    if (records.length > kept.size)
      await readRecordPreviews(
        collectionOperations(signIn.client, workspaceId, signal),
        records.filter(([ref]) => !kept.has(ref)),
        (ref, to) => live() && reads.isLatest(id) && targets.get(ref) === to,
        (ref, source) => {
          shown.set(ref, source ?? { kind: "unavailable" });
          if (source) readAt.set(ref, performance.now());
          changed();
        },
      );
    // The file feed doesn't name changes to rows. Recheck only while a record is on this canvas, once the oldest kept
    // is due. That reads them all and keeps none, so the next waits in full.
    if (
      live() &&
      reads.isLatest(id) &&
      collections &&
      references.some((ref) => targets.get(ref)?.kind === "record")
    )
      checkRecords = setTimeout(
        refresh,
        Math.min(readsAgainMs, Math.max(0, oldest + readsAgainMs - performance.now())),
      );
  }

  /**
   * Takes a file list or connection that changed. A record can show a label from another Collection, which the server
   * stops giving once that one's dataset.json goes or is hidden, so a record is kept only while those files stay put.
   */
  function listed(files: readonly WorkspaceFile[] | null, reach: string) {
    const owners = files?.filter(
      ({ path }) => path === "dataset.json" || path.endsWith("/dataset.json"),
    );
    const next = JSON.stringify([reach, owners?.map(({ path, objectId }) => [path, objectId])]);
    const same = files !== null && next === listing;
    listing = next;
    return refresh(same);
  }

  /** Placed files whose last answer may predate what the feed said of them. */
  function behind() {
    const refs = references.filter((ref) => {
      const to = targets.get(ref);
      const change = to?.kind === "file" && to.objectId ? pending.get(to.objectId) : undefined;
      const held = holds.get(ref);
      return (
        change !== undefined &&
        (latest.get(ref) ?? 0) <= change.after &&
        typeof held === "string" &&
        !cursorCovers(held, change.cursor)
      );
    });
    // Until every reference has an answer, a file the feed named may yet turn out to be placed here.
    if (refs.length === 0 && references.every((ref) => targets.has(ref))) pending.clear();
    return refs.slice(0, PHONE_WORK_REFERENCE_BATCH);
  }

  async function catchUp() {
    if (following || pending.size === 0) return;
    following = true;
    const { id, signal } = follows.nextAbortable();
    for (let batch = behind(); batch.length > 0; batch = behind()) {
      const lookup = ++lookups;
      const found = await read(batch, signal);
      if (!follows.isLatest(id)) return;
      // What it couldn't ask stays pending for the next lookup.
      if (!live() || !found) break;
      answered(found.references, batch, lookup, found.cursor);
      changed();
    }
    following = false;
  }

  /**
   * Takes a feed answer, and asks again about the placed files it names unless a lookup already holds the change. New
   * content leaves the file list as it was, so nothing else would.
   */
  function follow(changes: FeedChanges | null, cursor: string) {
    if (!live()) return;
    // Nothing in particular, or some files the server doesn't name. Nothing read before is sure to hold, rows included.
    if (changes === null || changes.files?.length === 0) {
      pending.clear();
      void refresh();
      return;
    }
    for (const id of changes.files ?? []) pending.set(id, { cursor, after: lookups });
    void catchUp();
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
          await host.changes.browse(() => browser.openBrowserAsync(address, { browserPackage }));
        } else await host.changes.browse(() => browser.openBrowserAsync(address));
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
      if (named.kind === "record") shown.set(reference, { kind: "unavailable" });
      changed();
      host.closeLibrary();
      return host.openFailed(named.name, () => void open(cardId));
    }
    if (found) answered(found.references, [reference], lookup, found.cursor);
    const to = (found && targets.get(reference)) ?? null;
    if (to?.kind === "record" && collections) {
      const active = () =>
        here() &&
        (targets.get(reference) === to ||
          (sameRecord(to, targets.get(reference)) && shown.get(reference)?.kind === "record"));
      const opened = await collections.openRecordAt(to.datasetId, to.tableId, to.recordId, active);
      if (!here()) return;
      opening = null;
      if (active() && opened) return host.push("/collection-record");
      if (targets.get(reference) === to) shown.set(reference, { kind: "unavailable" });
      changed();
      return;
    }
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
  /** Opens what changed in a marked widget's file. The mark stays, so it can be opened again. */
  async function openChange(cardId: string) {
    const card = cards.get(cardId);
    if (!card || isWeb(card) || !live() || showingChange) return;
    const { reference } = card;
    const since = host.changes.change(reference)?.since;
    if (since === undefined) return;
    const { id, signal } = taps.nextAbortable();
    if (opening !== null) {
      opening = null;
      changed();
    }
    // A mark outlasts a visit to another screen, and the answer that says where its file is doesn't.
    if (!targets.has(reference)) {
      const lookup = ++lookups;
      const found = await read([reference], signal);
      if (!live() || !taps.isLatest(id)) return;
      if (!found) {
        const from = source(cardId);
        return host.openFailed("name" in from ? from.name : "", () => void openChange(cardId));
      }
      // A file that is gone takes its mark with it, and its widget says so.
      answered(found.references, [reference], lookup, found.cursor);
      changed();
    }
    const to = targets.get(reference);
    const from = source(cardId);
    if (to?.kind !== "file" || !to.objectId || !("name" in from)) return;
    const { path, objectId } = to;
    showingChange = true;
    return host.push(fileRoute("file-changes", workspaceId, path, { objectId, instance, since }));
  }
  function source(cardId: string): Source {
    const card = cards.get(cardId);
    if (!card || !current()) return { kind: "unavailable" };
    if (opening === cardId) {
      const from = shown.get(card.reference);
      return from?.kind === "record" ? { ...from, opening: true } : { kind: "loading" };
    }
    const to = targets.get(card.reference);
    // Named as it shows, not as it was found: the list can arrive, or a Collection be renamed, after the lookup.
    const found =
      pages.get(cardId)?.source ??
      (to?.kind === "file" && documentCollectionFolder(to.path)
        ? sourceOf(to, host)
        : (shown.get(card.reference) ?? names()?.[card.reference]));
    const label = labels.get(cardId);
    if (found?.kind === "list" && label) return { ...found, ...label };
    if (found?.kind === "record" && to?.kind === "record") {
      const state = collections
        ?.changes()
        .get(recordKey(to.datasetId, to.tableId, to.recordId))?.state;
      if (state && state.kind !== "saved")
        return { ...found, pending: state.kind === "saving" ? "saving" : "unconfirmed" };
    }
    return found ?? { kind: "loading" };
  }
  return {
    refresh: () => refresh(),
    listed,
    follow,
    open,
    openChange,
    change(cardId: string) {
      const card = cards.get(cardId);
      return card && !isWeb(card) && current() ? host.changes.change(card.reference) : null;
    },
    /** These widgets are on screen. One that shows no name shows no change either, so its change waits. */
    saw(cardIds: readonly string[]) {
      if (!live()) return;
      const refs = cardIds.flatMap((id) => {
        const reference = cards.get(id)?.reference;
        return reference && host.changes.unseen(reference) && "name" in source(id)
          ? [reference]
          : [];
      });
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
    source,
    start() {
      closed = false;
      showingChange = false;
      // Back can beat a save. Read the confirmed value when it lands, never a draft from the editor.
      let last = collections?.changes();
      const unsubscribe = collections?.subscribe(() => {
        const changes = collections.changes();
        const previous = last;
        last = changes;
        for (const to of targets.values()) {
          if (to?.kind !== "record") continue;
          const key = recordKey(to.datasetId, to.tableId, to.recordId);
          const change = changes.get(key);
          if (change?.state.kind === "saved" && change !== previous?.get(key))
            return void refresh();
          if (change?.state.kind !== previous?.get(key)?.state.kind) changed();
        }
      });
      changed();
      return () => {
        closed = true;
        clearTimeout(checkRecords);
        unsubscribe?.();
        reads.abort();
        taps.abort();
        follows.abort();
        following = false;
        pending.clear();
        host.changes.rest();
        opening = null;
        shown.clear();
        targets.clear();
        pins.clear();
        readAt.clear();
      };
    },
  };
}

type Actions = ReturnType<typeof canvasSources>;
const inactive = {
  target: (_ref: string): ReturnType<Actions["target"]> => null,
  source: (_id: string): Source => ({ kind: "unavailable" }),
  open: (_id: string) => {},
  openChange: (_id: string) => {},
  refresh: () => {},
  listed: (_files: readonly WorkspaceFile[] | null, _reach: string) => {},
  change: (_id: string): WidgetChange | null => null,
  saw: (_ids: readonly string[]) => {},
};
export type ShownSources = typeof inactive & Pick<WidgetChanges, "browsing" | "sheetClosed">;

/**
 * What the canvas screen reads, with or without a canvas drawn. A web page can stay open over one that locks, so what
 * covers the screen comes from the changes, which last as long as the workspace is open.
 */
export const shownSources = (
  actions: Actions | null,
  changes: WidgetChanges | null,
): ShownSources => ({
  ...(actions ?? inactive),
  browsing: () => changes?.browsing() ?? false,
  sheetClosed: () => changes?.sheetClosed(),
});
