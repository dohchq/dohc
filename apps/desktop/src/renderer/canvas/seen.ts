import { createContext, use, useEffect } from "react";
import { z } from "zod";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import type { AppData } from "../../ipc/bridgeContract";
import { textHash } from "../textHash";
import { answered, AppReads, ownWrite, readsDue, readsShown } from "./appReads";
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
  held: { compare(): boolean; waits: Set<string>; part?: string | undefined }[];
  // The messages each conversation here showed last, and what this widget did to them since.
  items: Map<string, Items>;
  mine: Set<string>;
  // Its live editors. One that has reported an edit reports all of them.
  editors: number;
  reports: boolean;
  // When it last took an edit made in this widget, and one made anywhere else.
  typed: number;
  elsewhere?: { at: number; later?: ReturnType<typeof setTimeout> };
  // A new token of its file that its live editors have not accounted for yet.
  waiting?: { token: string; since: number };
  // Ends what a closed editor left listening.
  leave?: () => void;
};

/** How a link in a note looks, and the file it leads to. `own`: that is the note itself. */
export type NoteLink = { looks: string; file?: string | undefined; own: boolean };

/** Fingerprints by message id. What hangs from a message has its id and a slash in front. */
export type Items = Readonly<Record<string, string>>;

const APP_SAVE_MS = 250;
// Edits closer together than this are one change, such as a person typing on another computer.
export const RUN_MS = 2_000;
// How much of a light has to be on screen for what it stands for to count as shown.
export const SHOWN_MS = 300;

export const hash = (text: string) => textHash(text).toString(36);

const PREFIX = "dohc:seen:";
let beats = 0;

/** The widgets of one canvas. A damaged, full or unavailable store leaves marks working from memory. */
export class SeenCanvas {
  private readonly prefix: string;
  private readonly widgets = new Map<string, Widget>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private closed = false;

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
    // An earlier change that has not been on screen yet stays due.
    if (own && widget.next.has(part) && last !== value) return void widget.next.set(part, value);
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
    // Counted first, so the one that ends here passes on what it reported.
    widget.editors += 1;
    const { leave } = widget;
    delete widget.leave;
    leave?.();
    return () => {
      widget.editors -= 1;
      if (widget.editors === 0) widget.reports = false;
    };
  }

  /** Whether this widget was typed in so lately that its file may not be saved yet. */
  typed(id: string): boolean {
    return Date.now() - this.widget(id).typed < RUN_MS;
  }

  /** An editor closed here still listens for its last save. Another one that opens calls `end`. */
  leaving(id: string, end: () => void): void {
    this.widget(id).leave = end;
  }

  /** A live editor took an edit made in this widget, or anywhere else. */
  edited(id: string, here: boolean): void {
    const widget = this.widget(id);
    widget.reports = true;
    if (here) {
      widget.typed = Date.now();
      return;
    }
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
   * token can come before the editor's own report, so it gets a moment. `first`: it was read as the
   * widget opened, so nothing done in the editor since can be what changed it.
   */
  file(id: string, token: string, first = false): void {
    const widget = this.widget(id);
    if (widget.waiting) return void (widget.waiting.token = token);
    const reported = widget.editors > 0 && widget.reports && !first;
    const last = widget.shown.file;
    if (last === undefined || last === token || widget.editors === 0 || reported)
      return this.show(id, "file", token, reported);
    const waiting = (widget.waiting = { token, since: Date.now() });
    setTimeout(() => {
      if (this.widgets.get(id) !== widget) return;
      delete widget.waiting;
      const told = first
        ? (widget.elsewhere?.at ?? 0) >= waiting.since
        : widget.editors > 0 && widget.reports;
      this.show(id, "file", waiting.token, told);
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
    // Newer messages take the place of ones still waiting for a write.
    widget.held = widget.held.filter((each) => each.part !== part);
    const compare = () => {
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
      this.show(id, part, value, own);
      return false;
    };
    this.answer(id, widget, compare, part);
  }

  /** A conversation is at work the first time it is on screen here, so what it ends with is news. */
  begin(id: string, part: string): void {
    const widget = this.widget(id);
    if (widget.shown[part] === undefined) this.items(id, part, {});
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

  private answer(id: string, widget: Widget, compare: () => boolean, part?: string) {
    widget.held.push({ compare, waits: new Set(widget.writes), part });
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
    this.cover(widget);
    // Nothing came after the light could be noticed, so it covered the whole run of edits.
    const { elsewhere } = widget;
    if (elsewhere && Date.now() - elsewhere.at >= SHOWN_MS) clearTimeout(elsewhere.later);
    this.write(id, widget);
    this.settle(id, widget);
  }

  private cover(widget: Widget) {
    for (const [part, value] of widget.next) widget.shown[part] = value;
    widget.next.clear();
    delete widget.unseen;
    if (widget.app) readsShown(widget.app);
  }

  /** Drops what is kept for widgets no longer on this canvas. */
  keep(ids: ReadonlySet<string>): void {
    for (const id of this.widgets.keys()) if (!ids.has(id)) this.widgets.delete(id);
    forget((key) => key.startsWith(this.prefix) && !ids.has(key.slice(this.prefix.length)));
  }

  /** Another person looks at this canvas now. What its widgets show is where they start from. */
  startOver(): void {
    for (const [id, widget] of this.widgets) {
      this.cover(widget);
      this.write(id, widget);
      this.settle(id, widget);
    }
  }

  /** The canvas is gone. What is still open on it saves nothing more. */
  close(): void {
    this.closed = true;
    this.widgets.clear();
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
        typed: 0,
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
    if (this.closed) return;
    const entry: Entry = {
      shown: widget.shown,
      ...(widget.unseen ? { unseen: true } : {}),
      ...(widget.app ? { app: widget.app } : {}),
      ...(widget.list ? { list: widget.list } : {}),
    };
    keepEntry(this.prefix + id, JSON.stringify(entry));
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

// Every record together, in characters. The store is shared with the rest of the app and holds about
// five million. A widget at every limit takes about 60 thousand.
const MAX_KEPT = 2_000_000;
// The size of each record, least recently saved first.
let sizes: Map<string, number> | undefined;

function keepEntry(key: string, text: string) {
  try {
    sizes ??= new Map(
      Object.keys(localStorage)
        .filter((each) => each.startsWith(PREFIX))
        .map((each) => [each, localStorage.getItem(each)?.length ?? 0]),
    );
    sizes.delete(key);
    let total = text.length;
    for (const size of sizes.values()) total += size;
    for (const [old, size] of sizes) {
      if (total <= MAX_KEPT) break;
      total -= size;
      sizes.delete(old);
      localStorage.removeItem(old);
    }
    localStorage.setItem(key, text);
    sizes.set(key, text.length);
  } catch {
    // Marks go on from memory. After a restart this widget compares with its last saved record.
  }
}

function forget(gone: (key: string) => boolean) {
  try {
    for (const key of Object.keys(localStorage))
      if (gone(key)) {
        localStorage.removeItem(key);
        sizes?.delete(key);
      }
  } catch {
    // Nothing kept, nothing to drop.
  }
}

/** Closes the canvases whose home and id `gone` picks, and drops what is kept for them. */
function closeCanvases(gone: (home: string, canvas: string) => boolean) {
  for (const [key, seen] of canvases) {
    const [home, canvas] = JSON.parse(key) as [string, string];
    if (!gone(home, canvas)) continue;
    seen.close();
    canvases.delete(key);
  }
}

/** Drops what is kept for canvases no longer in this home. */
export function keepSeenCanvases(home: string, kept: ReadonlySet<string>): void {
  const prefix = `${PREFIX}${home}:`;
  closeCanvases((each, canvas) => each === home && !kept.has(canvas));
  forget((key) => key.startsWith(prefix) && !kept.has(key.slice(prefix.length).split(":")[0]!));
}

/** Drops what is kept for homes and received shares no longer on this device. */
export function keepSeenHomes(homes: readonly string[]): void {
  const kept = new Set(homes);
  closeCanvases((home) => !kept.has(home.split("@")[0]!));
  const prefixes = homes.flatMap((home) => [`${PREFIX}${home}:`, `${PREFIX}${home}@`]);
  forget((key) => key.startsWith(PREFIX) && !prefixes.some((prefix) => key.startsWith(prefix)));
}

/** Who is signed in to this connected home. For someone else than last time, its canvases start over. */
export function seenBy(home: string, account: string): void {
  const key = `${PREFIX}${home}@by`;
  const who = hash(account);
  try {
    const last = localStorage.getItem(key);
    if (last === who) return;
    localStorage.setItem(key, who);
    if (last === null) return;
  } catch {
    return;
  }
  forget((each) => each.startsWith(`${PREFIX}${home}:`));
  for (const [each, seen] of canvases)
    if ((JSON.parse(each) as [string])[0] === home) seen.startOver();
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
  typed(): boolean;
  leaving(end: () => void): void;
  begin(part: string): void;
  file(token: string, first?: boolean): void;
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
