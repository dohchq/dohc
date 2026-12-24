import { createContext, use, useEffect } from "react";
import { z } from "zod";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import type { AppData } from "../../ipc/bridgeContract";
import { textHash } from "../textHash";
import { answered, AppReads, ownWrite, readsDue, readsShown, type AppRead } from "./appReads";
import {
  listRead,
  ListReads,
  listWrote,
  noReads,
  type ListAnswer,
  type ListAsk,
  type ListWrite,
} from "./listReads";

// What each widget last showed this person, kept on this device. It holds short fingerprints and
// ids, never names, paths or contents. A widget whose content differs from it is due a mark.
const Entry = z.object({
  shown: z.record(z.string(), z.string()),
  // Someone else's change the person has not seen, that no part here can compare.
  unseen: z.literal(true).optional(),
  // The answers an app got here.
  app: AppReads.optional(),
  // The records a list showed here.
  list: ListReads.optional(),
});
type Entry = z.infer<typeof Entry>;
type Widget = Entry & {
  // Newer values the widget shows, until a mark for them has been on screen.
  next: Map<string, string>;
  // Moves with each change that is due. 0 while none is.
  beat: number;
  saving: boolean;
  // The app's or list's writes still out, and the answers that came meanwhile with the writes each
  // waits for. Comparing one says whether a mark is due.
  writes: Set<string>;
  held: { compare(): boolean; waits: Set<string> }[];
  // The messages each conversation here showed last, and what this widget did to them since.
  items: Map<string, Items>;
  mine: Set<string>;
  // Its live editors. One that has reported an edit reports all of them.
  editors: number;
  reports: boolean;
  elsewhere?: { at: number; later?: ReturnType<typeof setTimeout> };
};

/** How a link in a note looks, and the file it leads to. `own`: that is the note itself. */
export type NoteLink = { looks: string; file?: string | undefined; own: boolean };

/** Fingerprints by message id. What hangs from a message has its id and a slash in front. */
export type Items = Readonly<Record<string, string>>;

const APP_SAVE_MS = 250;
// Edits closer together than this are one change, such as a person typing on another computer.
const RUN_MS = 2_000;

const hash = (text: string) => textHash(text).toString(36);

const PREFIX = "dohc:seen:";
let beats = 0;

/** The widgets of one canvas. A damaged, full or unavailable store leaves marks working from memory. */
export class SeenCanvas {
  private readonly prefix: string;
  private readonly widgets = new Map<string, Widget>();
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(home: string, canvas: string) {
    this.prefix = `${PREFIX}${home}:${canvas}:`;
  }

  /**
   * A widget has loaded `value` for one part of what it shows. The first value ever is taken quietly.
   * `own`: the whole difference is a change made in this widget.
   */
  show(id: string, part: string, value: string, own = false): void {
    const widget = this.widget(id);
    const last = widget.shown[part];
    if (last === undefined || own || last === value) {
      const waited = widget.next.delete(part);
      if (last !== value) {
        widget.shown[part] = value;
        this.save(id, widget);
      }
      if (waited) this.settle(id, widget);
      return;
    }
    if (widget.next.get(part) === value) return;
    widget.next.set(part, value);
    this.due(id, widget);
  }

  /**
   * The other notes this widget's note links to, each with how its link looks here. A link is
   * compared only with itself, so adding or removing one says nothing.
   */
  links(id: string, links: ReadonlyMap<string, NoteLink>): void {
    const widget = this.widget(id);
    const parts = new Map([...links].map(([target, link]) => [`link:${hash(target)}`, link]));
    for (const part of Object.keys(widget.shown))
      if (part.startsWith("link:") && !parts.has(part)) {
        delete widget.shown[part];
        widget.next.delete(part);
        this.save(id, widget);
      }
    for (const [part, { looks, file, own }] of parts)
      this.show(id, part, hash(looks), own || (!!file && widget.mine.delete(file)));
    this.settle(id, widget);
  }

  /** Someone else's change that has no value to compare, such as an agent's work in this widget. */
  markUnseen(id: string): void {
    const widget = this.widget(id);
    const known = widget.unseen;
    widget.unseen = true;
    if (!known) this.save(id, widget);
    this.due(id, widget);
  }

  /** An editor in this widget shows its file live, and reports each edit until the returned call. */
  editing(id: string): () => void {
    const widget = this.widget(id);
    widget.editors += 1;
    return () => {
      widget.editors -= 1;
      if (widget.editors === 0) widget.reports = false;
    };
  }

  /** A live editor took an edit made in this widget, or anywhere else. */
  edited(id: string, here: boolean): void {
    const widget = this.widget(id);
    widget.reports = true;
    if (here) return;
    const last = widget.elsewhere;
    clearTimeout(last?.later);
    const now = Date.now();
    widget.elsewhere = { at: now };
    if (!last || now - last.at >= RUN_MS) return this.markUnseen(id);
    // A run of edits lights the widget as it starts, and once more when it is over.
    widget.elsewhere.later = setTimeout(() => {
      if (this.widgets.get(id) === widget) this.markUnseen(id);
    }, RUN_MS);
  }

  /**
   * The token of the file this widget shows. A live editor has already reported what changed it. The
   * token can come before the editor's own report, so an editor that has said nothing yet gets a moment.
   */
  file(id: string, token: string): void {
    const widget = this.widget(id);
    const last = widget.shown.file;
    if (last === undefined || last === token || widget.editors === 0 || widget.reports)
      return this.show(id, "file", token, widget.reports);
    setTimeout(() => {
      if (this.widgets.get(id) === widget && widget.shown.file === last)
        this.show(id, "file", token, widget.reports);
    }, RUN_MS);
  }

  /**
   * An app in this widget read or wrote. An answer that came while a write of its own was out says
   * nothing until that write has ended, since the write may be what changed it.
   */
  app(id: string, event: AppData): void {
    if (event.kind === "files") return this.appFiles(id, event.digest);
    const widget = this.widget(id);
    if (event.kind === "work") {
      // Ids only go up, and an app can ask for older arrivals again.
      const known = Number(widget.next.get("work") ?? widget.shown.work ?? -1);
      if (event.id > known) this.show(id, "work", String(event.id));
      return;
    }
    if (event.kind === "write") {
      widget.writes.add(event.id);
      return;
    }
    if (event.kind === "wrote") {
      const { saved } = event;
      this.wrote(id, widget, event.id, () => {
        if (saved) ownWrite((widget.app ??= {}), saved.dataset, saved.revision);
      });
    } else this.answer(id, widget, () => answered((widget.app ??= {}), event));
  }

  /** A list in this widget now shows this answer. */
  list(id: string, ask: ListAsk, answer: ListAnswer): void {
    const widget = this.widget(id);
    this.answer(id, widget, () => {
      const due = listRead((widget.list ??= noReads()), ask, answer);
      // What changed is taken over here, so only this says that a mark is still due.
      if (due) widget.unseen = true;
      return due;
    });
  }

  /** A list in this widget has these fields, under the rules with this hash. */
  fields(id: string, fields: string, rules: string): void {
    const widget = this.widget(id);
    this.answer(id, widget, () => {
      this.show(id, "fields", fields, widget.list?.rules.includes(rules));
      return false;
    });
  }

  /**
   * A conversation in this widget now shows these messages. It is quiet when every difference was
   * made here. `slides`: it shows only the newest few, so older ones leave as new ones come.
   */
  items(id: string, part: string, items: Items, slides = false): void {
    const widget = this.widget(id);
    this.answer(id, widget, () => {
      const last = widget.items.get(part);
      widget.items.set(part, items);
      const value = hash(JSON.stringify(Object.entries(items).sort()));
      const came = Object.keys(items).filter((key) => items[key] !== last?.[key]);
      const gone = Object.keys(last ?? {}).filter((key) => !(key in items));
      const changed = slides && came.length ? came : [...came, ...gone];
      const names = changed.map((key) => [key, key.split("/")[0]!, items[key] ?? ""]);
      const own =
        !!last && !!names.length && names.every((all) => all.some((n) => widget.mine.has(n)));
      if (last) for (const name of names.flat()) widget.mine.delete(name);
      // An earlier change that has not been on screen yet stays due.
      if (own && widget.next.has(part)) widget.next.set(part, value);
      else this.show(id, part, value, own);
      return false;
    });
  }

  /** This widget is changing these messages, named by their id or their fingerprint. */
  mine(id: string, names: readonly string[]): void {
    const { mine } = this.widget(id);
    for (const name of names) mine.add(name);
  }

  /** A list in this widget started a write. Call what this returns once it ends, with what it saved. */
  writing(id: string): (saved: readonly ListWrite[]) => void {
    const widget = this.widget(id);
    const write = crypto.randomUUID();
    widget.writes.add(write);
    return (saved) =>
      this.wrote(id, widget, write, () => {
        if (saved.length) listWrote((widget.list ??= noReads()), saved);
      });
  }

  private answer(id: string, widget: Widget, compare: () => boolean) {
    widget.held.push({ compare, waits: new Set(widget.writes) });
    this.compare(id, widget);
  }

  private wrote(id: string, widget: Widget, write: string, take: () => void) {
    widget.writes.delete(write);
    take();
    for (const { waits } of widget.held) waits.delete(write);
    this.compare(id, widget);
  }

  /** The app started again, so nobody says how the writes it had out ended. */
  private restarted(id: string, widget: Widget) {
    if (widget.writes.size === 0) return;
    widget.writes.clear();
    for (const { waits } of widget.held) waits.clear();
    this.compare(id, widget);
  }

  private compare(id: string, widget: Widget) {
    let due = false;
    // In the order they came.
    while (widget.held[0]?.waits.size === 0) due = widget.held.shift()!.compare() || due;
    this.save(id, widget, APP_SAVE_MS);
    if (due) this.due(id, widget);
  }

  /** The files of the app this widget runs. Other files ask other questions, so its answers start over. */
  private appFiles(id: string, digest: string): void {
    const widget = this.widget(id);
    this.restarted(id, widget);
    const known = widget.next.get("files") ?? widget.shown.files;
    if (known !== undefined && known !== digest) {
      delete widget.app;
      widget.held = [];
    }
    this.show(id, "files", digest);
  }

  /** The mark for everything now due has been on screen. */
  seen(id: string): void {
    const widget = this.widget(id);
    if (!widget.beat) return;
    for (const [part, value] of widget.next) widget.shown[part] = value;
    widget.next.clear();
    delete widget.unseen;
    if (widget.app) readsShown(widget.app);
    this.write(id, widget);
    this.settle(id, widget);
  }

  /** Drops what is kept for widgets no longer on this canvas. */
  keep(ids: ReadonlySet<string>): void {
    for (const id of this.widgets.keys()) if (!ids.has(id)) this.widgets.delete(id);
    forget((key) => key.startsWith(this.prefix) && !ids.has(key.slice(this.prefix.length)));
  }

  beat = (id: string): number => this.widget(id).beat;

  subscribe(id: string, listener: () => void): () => void {
    const all = this.listeners.get(id) ?? new Set();
    this.listeners.set(id, all.add(listener));
    return () => void all.delete(listener);
  }

  private widget(id: string): Widget {
    let widget = this.widgets.get(id);
    if (!widget) {
      const kept = read(this.prefix + id);
      widget = {
        shown: { ...kept?.shown },
        ...(kept?.unseen ? { unseen: true as const } : {}),
        ...(kept?.app ? { app: kept.app } : {}),
        ...(kept?.list ? { list: kept.list } : {}),
        next: new Map(),
        beat: kept?.unseen || (kept?.app && readsDue(kept.app)) ? ++beats : 0,
        saving: false,
        writes: new Set(),
        held: [],
        items: new Map(),
        mine: new Set(),
        editors: 0,
        reports: false,
      };
      this.widgets.set(id, widget);
    }
    return widget;
  }

  private due(id: string, widget: Widget) {
    widget.beat = ++beats;
    this.tell(id);
  }

  private settle(id: string, widget: Widget) {
    if (widget.next.size > 0 || widget.unseen || (widget.app && readsDue(widget.app))) return;
    if (!widget.beat) return;
    widget.beat = 0;
    this.tell(id);
  }

  private tell(id: string) {
    for (const listener of this.listeners.get(id) ?? []) listener();
  }

  // Many parts can load together, so they share one write. An app's answers are more to write, and
  // keep coming, so they wait a little longer. Losing the last of them only repeats a comparison.
  private save(id: string, widget: Widget, ms = 0) {
    if (widget.saving) return;
    widget.saving = true;
    const write = () => {
      if (widget.saving && this.widgets.get(id) === widget) this.write(id, widget);
    };
    if (ms) setTimeout(write, ms);
    else queueMicrotask(write);
  }

  private write(id: string, widget: Widget) {
    widget.saving = false;
    const entry: Entry = {
      shown: widget.shown,
      ...(widget.unseen ? { unseen: true } : {}),
      ...(widget.app ? { app: widget.app } : {}),
      ...(widget.list ? { list: widget.list } : {}),
    };
    try {
      localStorage.setItem(this.prefix + id, JSON.stringify(entry));
    } catch {
      // Marks go on from memory. After a restart this widget compares with its last saved record.
    }
  }
}

function read(key: string): Entry | undefined {
  try {
    const value = localStorage.getItem(key);
    return value === null ? undefined : Entry.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}

function forget(gone: (key: string) => boolean) {
  try {
    for (const key of Object.keys(localStorage)) if (gone(key)) localStorage.removeItem(key);
  } catch {
    // Nothing kept, nothing to drop.
  }
}

/** Drops what is kept for canvases no longer in this home. */
export function keepSeenCanvases(home: string, canvases: ReadonlySet<string>): void {
  const prefix = `${PREFIX}${home}:`;
  forget((key) => key.startsWith(prefix) && !canvases.has(key.slice(prefix.length).split(":")[0]!));
}

/** Drops what is kept for homes and received shares no longer on this device. */
export function keepSeenHomes(homes: readonly string[]): void {
  const kept = homes.flatMap((home) => [`${PREFIX}${home}:`, `${PREFIX}${home}@`]);
  forget((key) => key.startsWith(PREFIX) && !kept.some((prefix) => key.startsWith(prefix)));
}

/** What a received share is kept under. Another account on this device starts its own. */
export const seenShare = (workspaceId: string, viewer: string | undefined) =>
  `${workspaceId}@${viewer ?? ""}`;

const canvases = new Map<string, SeenCanvas>();

/** The one record of a canvas in this window, whether or not it is on screen. */
export function seenCanvas(home: string, canvas: string): SeenCanvas {
  const key = JSON.stringify([home, canvas]);
  let seen = canvases.get(key);
  if (!seen) canvases.set(key, (seen = new SeenCanvas(home, canvas)));
  return seen;
}

export interface SeenWidget {
  show(part: string, value: string, own?: boolean): void;
  markUnseen(): void;
  app(event: AppData): void;
  list(ask: ListAsk, answer: ListAnswer): void;
  fields(fields: string, rules: string): void;
  writing(): (saved: readonly ListWrite[]) => void;
  items(part: string, items: Items, slides?: boolean): void;
  mine(...names: string[]): void;
  editing(): () => void;
  edited(here: boolean): void;
  /** Whether an edit made in this window was made in this widget: the person is in no other one. */
  here(): boolean;
  file(token: string): void;
  links(links: ReadonlyMap<string, NoteLink>): void;
  /** A picture inside this widget's note loaded with this token, or could not be shown. */
  picture(path: string, token: string): void;
}

/** The widget this component is drawn in. Null outside a canvas. */
export const SeenWidgetContext = createContext<SeenWidget | null>(null);
export const useSeenWidget = () => use(SeenWidgetContext);

/** Tells the widget this list is in which fields it shows, under the rules with this hash. */
export function useSeenFields(
  table: DatasetDescription["tables"][number] | undefined,
  rules: string | undefined,
): void {
  const widget = useSeenWidget();
  const fields = table && hash(JSON.stringify([table.name, table.fields]));
  useEffect(() => {
    if (fields && rules) widget?.fields(fields, rules);
  }, [widget, fields, rules]);
}
