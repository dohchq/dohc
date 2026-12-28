import { createContext, use, useEffect, useLayoutEffect } from "react";
import { z } from "zod";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import type { AppData } from "../../ipc/bridgeContract";
import { isMain, type Source } from "../../canvasLayout";
import { textHash } from "../textHash";
import {
  answered,
  dropHalf,
  AppReads,
  ownWrite,
  restored,
  tops,
  readsDue,
  readsShown,
} from "./appReads";
import {
  listRead,
  listRestored,
  ListReads,
  listTop,
  listWrote,
  noReads,
  type ListAnswer,
  type ListAsk,
  type ListWrite,
} from "./listReads";
import type { Sparks } from "./sparks";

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
  // The records of a Collection of files, so one that can't be read still counts as what it was.
  records: z.array(z.tuple([z.string(), z.string()])).optional(),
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
  // The token of the file its editor read when it last said the file was changed elsewhere.
  read?: string;
  // A new token of its file that its live editors have not accounted for yet.
  waiting?: { token: string; since: number };
  // The newest revision it had of each of its app's Collections when that app started, and of its list
  // at each time that moved. What was asked for later never comes from before it, unless the
  // Collection was restored since.
  tops: Map<string, number>;
  listTops: { at: number; revision: number }[];
  // What its list shows as a whole now, and the revision that was first read at.
  look?: { name: string; from: number };
  // Ends what a closed editor left listening.
  leave?: () => void;
};

type Placed = { id: string; reference?: string };

/** How a link in a note looks, and the file it leads to. `own`: that is the note itself. */
export type NoteLink = { looks: string; file?: string | undefined; own: boolean };

/**
 * What a widget is kept under. Each version has its own copy of a file or app, and its own address
 * for a web page, so its own record too. Lists and conversations are the same in every version.
 */
export function seenAs(id: string, source: Source | undefined, version: string | undefined) {
  const shared =
    isMain(version) ||
    id.startsWith("thread:") ||
    source?.kind === "table" ||
    source?.kind === "room";
  return shared ? id : id + inVersion(version!);
}
const inVersion = (version: string) => "@" + hash(version);

/** Fingerprints by message id. What hangs from a message has its id and a slash in front. */
export type Items = Readonly<Record<string, string>>;

/** Items as they were read. Null: that one could not be read now, so it counts as what it last was. */
export type ItemsRead = Readonly<Record<string, string | null>>;

const APP_SAVE_MS = 250;
// Edits closer together than this are one change, such as a person typing on another computer.
export const RUN_MS = 2_000;
// How much of a light has to be on screen for what it stands for to count as shown.
export const SHOWN_MS = 300;

export const hash = (text: string) => textHash(text).toString(36);

const PREFIX = "dohc:seen:";
// Reserved alongside widget UUIDs and thread: ids. Main tabs can point
// back here without opening a widget. No paths, references or page text.
const RETURN = "$return";
const ReturnState = z.object({
  pending: z.boolean(),
  pages: z.array(z.tuple([z.string(), z.string(), z.string()])),
});
let beats = 0;

/** The widgets of one canvas. A damaged, full or unavailable store leaves marks working from memory. */
export class SeenCanvas {
  private readonly prefix: string;
  private readonly widgets = new Map<string, Widget>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private closed = false;
  private readonly pending = new Set<string>();
  private readonly changes = new Set<() => void>();
  private returning = false;
  // A token check is a hint, never a persisted unread change.
  private readonly hints = new Set<string>();
  private savingReturn = false;
  private pages: z.infer<typeof ReturnState>["pages"] = [];
  private visit = 0;

  /** Only pages shown on Main participate in the background comparison. */
  rememberPages(placements: readonly (Placed & { source: Source | null })[]) {
    if (this.early || this.closed) return;
    const pages: typeof this.pages = [];
    for (const { id, reference, source } of placements) {
      if (
        reference &&
        source?.kind === "file" &&
        fileKindForPath(source.path).displayKind === "markdown"
      )
        pages.push([id, hash(reference), hash(source.path)]);
    }
    if (JSON.stringify(this.pages) === JSON.stringify(pages)) return;
    this.pages = pages;
    this.saveReturn();
  }

  /** A late read must never put back a mark after a visit or a repoint. */
  closedPages(cards: readonly Placed[], changed?: ReadonlySet<string>) {
    if (!this.pages.length || this.returning || this.pending.size) return [];
    if (changed && !this.pages.some(([, , path]) => changed.has(path))) return [];
    const links = new Map(cards.map((card) => [card.id, card.reference]));
    const visit = this.visit;
    return this.pages.flatMap(([id, link, path]) => {
      if (changed && !changed.has(path)) return [];
      const reference = links.get(id);
      if (!reference || hash(reference) !== link) return [];
      const shown = this.widgets.get(id)?.shown.file ?? read(this.prefix + id)?.shown.file;
      if (!shown) return [];
      return [
        {
          path,
          compare: (token: string) => {
            if (this.closed || visit !== this.visit) return;
            const before = this.changed();
            if (token === shown) this.hints.delete(id);
            else this.hints.add(id);
            if (before !== this.changed()) for (const listener of this.changes) listener();
          },
        },
      ];
    });
  }

  changed = () => this.returning || this.pending.size > 0 || this.hints.size > 0;
  onChange = (listener: () => void) => {
    this.changes.add(listener);
    return () => void this.changes.delete(listener);
  };

  private changedSince(before: boolean) {
    if (this.closed || this.early || before === this.changed()) return;
    this.saveReturn();
    for (const listener of this.changes) listener();
  }

  private saveReturn() {
    if (!this.savingReturn) {
      this.savingReturn = true;
      queueMicrotask(() => {
        this.savingReturn = false;
        if (this.closed) return;
        const key = this.prefix + RETURN;
        const pending = this.returning || this.pending.size > 0;
        if (pending || this.pages.length)
          keepEntry(key, JSON.stringify({ pending, pages: this.pages }));
        else dropEntry(key);
      });
    }
  }
  // What lists and apps said before it was known whose record this is.
  private early: { say: (seen: SeenCanvas) => void; keep: boolean }[] | null;
  private heir?: SeenCanvas;
  /**
   * The Collections here are this computer's own, so an answer that goes back to an earlier revision
   * comes from a restored one. Anywhere else it can come from a copy that is behind.
   */
  local = false;
  /** Hears which saves apps made here, and which revisions changed what lists show. */
  sparks?: Pick<Sparks, "saved" | "changed" | "restored" | "listRestored">;

  /** Without a home nothing is compared, saved or lit, until `takeOver` hands on what it heard. */
  constructor(home: string | null, canvas: string) {
    this.prefix = `${PREFIX}${home}:${canvas}:`;
    this.early = home === null ? [] : null;
    try {
      const value = !this.early && localStorage.getItem(this.prefix + RETURN);
      if (value) {
        const saved = ReturnState.parse(JSON.parse(value));
        this.returning = saved.pending;
        this.pages = saved.pages;
      }
    } catch {
      // In memory only.
    }
  }

  /**
   * Takes what `early` heard, and what it still hears from a read or write that began with it.
   * Everything else a widget shows is said again to its new record.
   */
  takeOver(early: SeenCanvas): void {
    early.heir = this;
    for (const { say } of early.early?.splice(0) ?? []) say(this);
  }

  /**
   * Keeps what was said for later. False once it is known whose record this is. `keep`: nothing says
   * it again, so it is not among those dropped when there are too many.
   */
  private later(say: (seen: SeenCanvas) => void, keep = false): boolean {
    if (!this.early) return false;
    if (this.heir) {
      say(this.heir);
      return true;
    }
    this.early.push({ say, keep });
    if (this.early.length > MAX_EARLY) {
      const oldest = this.early.findIndex((each) => !each.keep);
      if (oldest >= 0) this.early.splice(oldest, 1);
    }
    return true;
  }

  /**
   * A widget has loaded `value` for one part of what it shows. The first value ever is taken quietly.
   * `own`: the whole difference is a change made in this widget.
   */
  show(id: string, part: string, value: string, own = false): void {
    const widget = this.widget(id);
    // Content again, where this widget said its source was missing.
    if (
      part !== "source" &&
      value !== "gone" &&
      (widget.next.get("source") ?? widget.shown.source) === "gone"
    )
      this.show(id, "source", "here");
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
    if (this.later((seen) => seen.markUnseen(id))) return;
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
    // A returning editor inherits the last save before its first file read.
    if (leave) widget.typed = Date.now();
    delete widget.leave;
    leave?.();
    return () => {
      widget.editors -= 1;
      if (widget.editors === 0) {
        delete widget.leave;
        widget.reports = false;
      }
    };
  }

  /** Whether this widget was typed in so lately that its file may not be saved yet. */
  typed(id: string): boolean {
    const widget = this.widget(id);
    return !!widget.leave || Date.now() - widget.typed < RUN_MS;
  }

  /** An editor closed here still listens for its last save. Another one that opens calls `end`. */
  leaving(id: string, end: () => void): void {
    this.widget(id).leave = end;
  }

  /**
   * A live editor took an edit made in this widget, or anywhere else. `sha256`: that of the file it
   * read the edit from.
   */
  edited(id: string, here: boolean, sha256?: string | null): void {
    const widget = this.widget(id);
    widget.reports = true;
    if (here) {
      widget.typed = Date.now();
      return;
    }
    // A token is the first half of it. One that came first has been compared already.
    const read = sha256?.slice(0, 32);
    if (read === (widget.next.get("file") ?? widget.shown.file)) delete widget.read;
    else if (read) widget.read = read;
    const last = widget.elsewhere;
    clearTimeout(last?.later);
    const now = Date.now();
    widget.elsewhere = { at: now };
    if (!last || now - last.at >= RUN_MS) return this.markUnseen(id);
    // A run of edits lights the widget as it starts, and once more when it is over. It is saved as
    // unseen until then, in case dohc closes first.
    const run = widget.elsewhere;
    run.later = setTimeout(() => {
      delete run.later;
      if (this.widgets.get(id) === widget) this.markUnseen(id);
    }, RUN_MS);
    this.save(id, widget);
  }

  /**
   * The token of the file this widget shows. A live editor has already reported what changed it. The
   * token can come before the editor's own report, so it gets a moment. An edit made here is reported
   * before it is saved, so only one from elsewhere can explain a token that came first. `first`: it
   * was read as the widget opened, so nothing done in the editor since can be what changed it.
   */
  file(id: string, token: string, first = false): void {
    const widget = this.widget(id);
    if (widget.waiting) return void (widget.waiting.token = token);
    // An editor can close and open again for an edit it has just reported.
    const reported =
      this.reported(widget, token) || (widget.editors > 0 && widget.reports && !first);
    const last = widget.shown.file;
    if (last === undefined || last === token || widget.editors === 0 || reported)
      return this.show(id, "file", token, reported);
    const waiting = (widget.waiting = { token, since: Date.now() });
    setTimeout(() => {
      if (this.widgets.get(id) !== widget) return;
      delete widget.waiting;
      const reported =
        this.reported(widget, waiting.token) || (widget.elsewhere?.at ?? 0) >= waiting.since;
      this.show(id, "file", waiting.token, reported);
    }, RUN_MS);
  }

  /** Whether its editor said it read this very file. It explains only the next one, not a later return to it. */
  private reported(widget: Widget, token: string): boolean {
    const { read } = widget;
    if (token !== widget.shown.file) delete widget.read;
    return token === read;
  }

  /** This widget's source is missing. News only where it has shown content. */
  gone(id: string): void {
    const widget = this.widget(id);
    if (widget.shown.file !== undefined) return this.file(id, "gone");
    if (Object.keys(widget.shown).length > 0 || widget.app || widget.list)
      widget.shown.source ??= "here";
    this.show(id, "source", "gone");
  }

  /** The person pointed this widget at another source, so what it shows next is where it starts. */
  restart(id: string): void {
    if (this.later((seen) => seen.restart(id), true)) return;
    this.visit++;
    clearTimeout(this.widgets.get(id)?.elsewhere?.later);
    this.widgets.delete(id);
    forget((key) => key === this.prefix + id);
    this.tell(id);
  }

  /** An Undo or Redo of that restarts the widget too. */
  repointed(
    before: readonly Placed[],
    after: readonly Placed[],
    as: (card: Placed) => string = ({ id }) => id,
  ): void {
    const was = new Map(before.map((card) => [card.id, card.reference]));
    for (const card of after)
      if (was.has(card.id) && was.get(card.id) !== card.reference) this.restart(as(card));
  }

  /**
   * The agent's run that failed in this conversation, or null while none has. One that goes away says
   * nothing, since it is tried again or answered.
   */
  failed(id: string, part: string, run: string | null): void {
    const name = `failed:${part}`;
    if (run !== null || this.widget(id).shown[name] === undefined)
      this.show(id, name, run ?? "none");
  }

  /**
   * An app in this widget read or wrote. An answer that came while a write of its own was out says
   * nothing until that write has ended, since the write may be what changed it.
   */
  app(id: string, event: AppData): void {
    if (this.later((seen) => seen.app(id, event))) return;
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
        if (!saved) return;
        if (!saved.replayed) this.appBack(widget, saved, true);
        ownWrite((widget.app ??= {}), saved.dataset, saved.revision);
        if (!saved.replayed) this.sparks?.saved(id, saved.dataset, saved.revision);
      });
    } else {
      const read = "token" in event ? event : { ...event, back: this.appBack(widget, event) };
      this.answer(id, widget, () => answered((widget.app ??= {}), read));
    }
  }

  /** A list in this widget now shows this answer. */
  list(id: string, ask: ListAsk, answer: ListAnswer): void {
    if (this.later((seen) => seen.list(id, ask, answer))) return;
    const widget = this.widget(id);
    const back = this.listBack(id, answer.revision, answer.asked);
    this.answer(id, widget, () => {
      let since = answer.revision;
      const due = listRead((widget.list ??= noReads()), ask, answer, back, (last) => {
        since = Math.min(since, last);
      });
      const { look } = ask;
      if (look !== undefined) {
        const from = look === widget.look?.name ? widget.look.from : answer.revision;
        widget.look = { name: look, from: Math.min(from, answer.revision) };
      }
      // One that waited for a write while the Collection was restored is from before that. And what
      // changed while the list showed something else could be from anyone.
      const top = widget.listTops.at(-1)?.revision ?? -1;
      if (due && answer.revision <= top && since >= (widget.look?.from ?? -1))
        this.sparks?.changed(id, since, answer.revision);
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
  items(id: string, part: string, read: ItemsRead, slides = false): void {
    const widget = this.widget(id);
    // Newer messages take the place of ones still waiting for a write.
    widget.held = widget.held.filter((each) => each.part !== part);
    const compare = () => {
      const kept = part === "records" ? widget.records : undefined;
      const last = widget.items.get(part) ?? (kept && Object.fromEntries(kept));
      const items: Items = Object.fromEntries(
        Object.entries(read).map(([key, value]) => [key, value ?? last?.[key] ?? "unreadable"]),
      );
      widget.items.set(part, items);
      if (part === "records") widget.records = Object.entries(items);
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
    this.failed(id, part, null);
  }

  /** This widget is changing these messages, named by their id or their fingerprint. */
  mine(id: string, names: readonly string[]): void {
    if (this.later((seen) => seen.mine(id, names))) return;
    const { mine } = this.widget(id);
    for (const name of names) mine.add(name);
  }

  /** A list in this widget started a write. Call what this returns once it ends, with what it saved. */
  writing(id: string): (saved: readonly ListWrite[]) => void {
    let ended: readonly ListWrite[] | undefined;
    let end: ((saved: readonly ListWrite[]) => void) | undefined;
    const early = this.later((seen) => {
      end = seen.writing(id);
      if (ended) end(ended);
    });
    if (early)
      return (saved) => {
        ended = saved;
        end?.(saved);
      };
    const widget = this.widget(id);
    const write = crypto.randomUUID();
    const asked = performance.now();
    widget.writes.add(write);
    return (saved) =>
      this.wrote(id, widget, write, () => {
        if (saved.length === 0) return;
        // A retry gets the revision of the write it repeats.
        const fresh = saved.filter(({ replayed }) => !replayed).map(({ revision }) => revision);
        if (fresh.length) this.listBack(id, Math.min(...fresh), asked, true);
        listWrote((widget.list ??= noReads()), saved);
      });
  }

  /** Whether an app's Collection was restored before this answer or write, which starts its reads over. */
  private appBack(
    widget: Widget,
    { dataset, revision, back }: { dataset: string; revision: number; back?: boolean | undefined },
    write = false,
  ): boolean {
    const top = widget.tops.get(dataset) ?? -1;
    if (!this.local || !(back || revision < top || (write && revision === top))) return false;
    widget.tops.delete(dataset);
    restored((widget.app ??= {}), dataset);
    this.sparks?.restored(dataset);
    return true;
  }

  /** The same for its list. What was asked for before the answer that showed it is no sign of another. */
  private listBack(id: string, revision: number, asked = 0, write = false): boolean {
    const widget = this.widget(id);
    const at = performance.now();
    const top = widget.listTops.findLast((each) => each.at < asked)?.revision ?? -1;
    if (this.local && (revision < top || (write && revision === top))) {
      widget.listTops = [{ at, revision }];
      delete widget.look;
      listRestored((widget.list ??= noReads()));
      this.sparks?.listRestored(id);
      return true;
    }
    if (revision > (widget.listTops.at(-1)?.revision ?? -1))
      widget.listTops = [...widget.listTops, { at, revision }].slice(-MAX_TOPS);
    return false;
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
    widget.tops = tops(widget.app ?? {});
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
    // Nothing came after the light could be noticed, so it covered the whole run of edits.
    const { elsewhere } = widget;
    if (elsewhere && Date.now() - elsewhere.at >= SHOWN_MS) {
      clearTimeout(elsewhere.later);
      delete elsewhere.later;
    }
    this.write(id, widget);
    this.settle(id, widget);
  }

  /** Drops what is kept for widgets no longer on this canvas, as `version` has it. */
  keep(ids: ReadonlySet<string>, version?: string): void {
    const gone = (id: string) =>
      !ids.has(id) && (isMain(version) ? !id.includes("@") : id.endsWith(inVersion(version!)));
    const before = this.changed();
    // Once visibly back, only actual differences count. Returning never acknowledges a widget.
    if (isMain(version)) {
      this.visit++;
      this.hints.clear();
      this.returning = false;
    }
    for (const id of this.widgets.keys())
      if (gone(id)) {
        this.widgets.delete(id);
        this.pending.delete(id);
      }
    this.changedSince(before);
    forget(
      (key) =>
        key.startsWith(this.prefix) &&
        key !== this.prefix + RETURN &&
        gone(key.slice(this.prefix.length)),
    );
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
      const kept = this.early ? undefined : read(this.prefix + id);
      widget = {
        shown: { ...kept?.shown },
        ...(kept?.unseen ? { unseen: true as const } : {}),
        ...(kept?.app ? { app: kept.app } : {}),
        ...(kept?.list ? { list: kept.list } : {}),
        ...(kept?.records ? { records: kept.records } : {}),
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
        tops: tops(kept?.app ?? {}),
        listTops: kept?.list ? [{ at: 0, revision: listTop(kept.list) }] : [],
      };
      this.widgets.set(id, widget);
      if (widget.beat && !id.includes("@")) this.pending.add(id);
    }
    return widget;
  }

  private due(id: string, widget: Widget) {
    if (this.early) return;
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
    if (!id.includes("@")) {
      const before = this.changed();
      this.hints.delete(id);
      if (this.widgets.get(id)?.beat) this.pending.add(id);
      else this.pending.delete(id);
      this.changedSince(before);
    }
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
    if (this.closed || this.early) return;
    const entry: Entry = {
      shown: widget.shown,
      ...(widget.unseen || widget.elsewhere?.later ? { unseen: true } : {}),
      ...(widget.app ? { app: widget.app } : {}),
      ...(widget.list ? { list: widget.list } : {}),
      ...(widget.records ? { records: widget.records } : {}),
    };
    // Each read of an app can name many times.
    const { app } = widget;
    while (app && JSON.stringify(app).length > MAX_APP && dropHalf(app));
    let text = JSON.stringify(entry);
    // The records are the one part without a limit, and only help with a file that can't be read.
    if (text.length > MAX_KEPT) text = JSON.stringify({ ...entry, records: undefined });
    keepEntry(this.prefix + id, text);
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
// five million. A widget at every limit takes about 60 thousand, and a list of files 50 more for each file.
const MAX_KEPT = 2_000_000;
// What one app may take of it. A full one with ordinary questions takes 23 thousand.
const MAX_APP = 100_000;
const MAX_EARLY = 200;
// How far back it is known what a list had when something was asked for.
const MAX_TOPS = 64;
// The size of each record, least recently saved first.
let sizes: Map<string, number> | undefined;

function keepEntry(key: string, text: string) {
  try {
    sizes ??= new Map(
      Object.keys(localStorage)
        .filter((each) => each.startsWith(PREFIX) && !each.endsWith(FIRST))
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

function dropEntry(key: string) {
  try {
    localStorage.removeItem(key);
    sizes?.delete(key);
  } catch {
    // In memory only.
  }
}

function forget(gone: (key: string) => boolean) {
  try {
    for (const key of Object.keys(localStorage)) if (gone(key)) dropEntry(key);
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

/**
 * Drops what is kept for canvases no longer in this home, for everyone who has opened it here. A
 * version can still have one that Main has not.
 */
export function keepSeenCanvases(home: string, kept: ReadonlySet<string>): void {
  closeCanvases((each, canvas) => each.split("@")[0] === home && !kept.has(canvas));
  forget((key) => {
    if (!key.startsWith(PREFIX) || key.endsWith(FIRST)) return false;
    const [each, canvas, ...id] = key.slice(PREFIX.length).split(":");
    return each!.split("@")[0] === home && !kept.has(canvas!) && !id.join(":").includes("@");
  });
}

/** Drops what is kept for homes and received shares no longer on this device. */
export function keepSeenHomes(homes: readonly string[]): void {
  const kept = new Set(homes);
  closeCanvases((home) => !kept.has(home.split("@")[0]!));
  const prefixes = homes.flatMap((home) => [`${PREFIX}${home}:`, `${PREFIX}${home}@`]);
  forget((key) => key.startsWith(PREFIX) && !prefixes.some((prefix) => key.startsWith(prefix)));
}

const FIRST = "@by";
const firsts = new Map<string, string>();

/**
 * What a home of this person's own is kept under. Its first account shares the home's own record, so
 * connecting it or signing out starts nothing over. Any other account has one of its own.
 */
export function seenHome(home: string, account: string | null): string {
  if (account === null) return home;
  const who = hash(account);
  let first = firsts.get(home);
  if (first === undefined) {
    const key = PREFIX + home + FIRST;
    try {
      first = localStorage.getItem(key) ?? undefined;
      if (first === undefined) localStorage.setItem(key, who);
    } catch {
      // Known until dohc closes.
    }
    firsts.set(home, (first ??= who));
  }
  return first === who ? home : `${home}@${who}`;
}

/** What a received share is kept under. Another account on this device starts its own. */
export const seenShare = (workspaceId: string, viewer: string | undefined) =>
  `${workspaceId}@${viewer === undefined ? "" : hash(viewer)}`;

const canvases = new Map<string, SeenCanvas>();

/** The one record of a canvas in this window, whether or not it is on screen. */
export function seenCanvas(home: string, canvas: string): SeenCanvas {
  const key = JSON.stringify([home, canvas]);
  let seen = canvases.get(key);
  if (!seen) canvases.set(key, (seen = new SeenCanvas(home, canvas)));
  return seen;
}

// By workspace and canvas, what stands in for a record until it is known who looks, on screen or not.
const standIns = new Map<string, Map<string, SeenCanvas>>();

/** The record of a canvas, or while `home` is null the one that lights nothing and stands in for it. */
export function seenOrStandIn(workspace: string, home: string | null, canvas: string): SeenCanvas {
  if (home !== null) return seenCanvas(home, canvas);
  let here = standIns.get(workspace);
  if (!here) standIns.set(workspace, (here = new Map()));
  let seen = here.get(canvas);
  if (!seen) here.set(canvas, (seen = new SeenCanvas(null, canvas)));
  return seen;
}

/** Hands on what stood in for the record of `canvas`. */
function handOn(workspace: string, home: string, canvas: string): void {
  const early = standIns.get(workspace)?.get(canvas);
  if (!early) return;
  seenCanvas(home, canvas).takeOver(early);
  standIns.get(workspace)!.delete(canvas);
}

/** The record of the canvas on this page. `local`: its Collections are this computer's own. */
export function useSeenCanvas(
  workspace: string,
  home: string | null,
  canvas: string,
  local = false,
): SeenCanvas {
  const seen = seenOrStandIn(workspace, home, canvas);
  useLayoutEffect(() => {
    seen.local = local;
    // Before this page says anything else to it.
    if (home !== null) handOn(workspace, home, canvas);
  }, [seen, workspace, home, canvas, local]);
  return seen;
}

/** For the page that holds a workspace's canvases: those off screen are handed on as well. */
export function useStandIns(workspace: string, home: string | null): void {
  useLayoutEffect(() => {
    if (home === null) return;
    for (const canvas of [...(standIns.get(workspace)?.keys() ?? [])])
      handOn(workspace, home, canvas);
  }, [workspace, home]);
  // Whoever opens it next may be someone else.
  useLayoutEffect(() => () => void standIns.delete(workspace), [workspace]);
}

export interface SeenWidget {
  show(part: string, value: string, own?: boolean): void;
  markUnseen(): void;
  app(event: AppData): void;
  list(ask: ListAsk, answer: ListAnswer): void;
  fields(fields: string, rules: string): void;
  writing(): (saved: readonly ListWrite[]) => void;
  items(part: string, items: ItemsRead, slides?: boolean): void;
  failed(part: string, run: string | null): void;
  gone(): void;
  mine(...names: string[]): void;
  editing(): () => void;
  edited(here: boolean, sha256?: string | null): void;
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
