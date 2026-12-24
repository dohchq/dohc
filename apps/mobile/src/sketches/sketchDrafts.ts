import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import type { SignIn } from "../server/account";
import { each, isFields, text } from "../server/api";
import type { KeptStore, Row } from "../server/keptStore";
import { serverKey, type SketchDraft } from "./sketchDelta";

// Each sketch's unsaved changes, in kept.db, so they outlive the screen, a workspace switch and the app. A row goes when
// they're saved or discarded, or at Sign out. Its key is the file's object ID: a rename keeps the row, and another file
// at the same path never gets it.
//
// The same sketch can be open twice, one canvas over the other, and each writes its whole draft. A write sets aside the
// changes it would drop that its canvas never had. The next canvas to open with no other open is given them. They stay
// set aside until it changes them, so having them never makes it write over a draft that another canvas wrote.

const AGAIN_MS = 5_000;
const ROW =
  "SELECT draft FROM sketch_drafts WHERE origin = ? AND account_id = ? AND workspace_id = ? AND object_id = ?";

/** A sketch's draft, as its last write left it, and other canvases' changes to elements that the draft doesn't have. */
export interface KeptSketch extends SketchDraft {
  readonly aside?: SketchDraft;
}

/** What one web view has had of its sketch's row. Its writes keep this up to date. */
export interface CanvasDraft {
  /** The revisions it wrote, and those it was given and no longer has: saved, discarded, erased or changed. */
  readonly had: Set<string>;
  /** The revisions set aside that it was given, or changed since, and still has. */
  readonly given: Set<string>;
  /** The new strokes it was given. Until the server has them, its changes to them are set aside too, not its own. */
  readonly drawn: ReadonlySet<string>;
  /** Whether it had changes of its own at its last write, so having none now is written too. */
  owns: boolean;
}

export interface SketchDrafts {
  /** The sketch's unsaved changes, or null. Rejects when they can't be read, so nothing replaces them unread. */
  read(signIn: SignIn, workspaceId: string, objectId: string): Promise<KeptSketch | null>;
  /**
   * Replaces the sketch's draft with the canvas's own changes, trying again until it can. Null is none. A canvas that
   * only has what it was given from those set aside leaves the draft as it is.
   */
  write(
    signIn: SignIn,
    workspaceId: string,
    objectId: string,
    draft: SketchDraft | null,
    canvas: CanvasDraft,
  ): void;
  /**
   * `kept` with only the changes set aside that still count: none without room, and none as old as what the server
   * has. A canvas can load long after its read, so it asks again then.
   */
  current(signIn: SignIn, workspaceId: string, objectId: string, kept: KeptSketch): KeptSketch;
  /** Notes what the server holds of the sketch, so an old copy of a saved change isn't set aside. */
  onServer(
    signIn: SignIn,
    workspaceId: string,
    objectId: string,
    elements: readonly ElementSnapshot[],
  ): void;
  /** How many sketches Sign out would delete changes to. */
  count(signIn: SignIn): Promise<number>;
}

const NONE: KeptSketch = { elements: [], base: {} };
const isEmpty = (kept: KeptSketch) => !kept.elements.length && !kept.aside?.elements.length;
const isNew = (e: ElementSnapshot, { base }: SketchDraft) => (base[e.id] ?? null) === null;

function pick(draft: SketchDraft, keep: (e: ElementSnapshot) => boolean): SketchDraft {
  const elements = draft.elements.filter(keep);
  return {
    elements,
    base: Object.fromEntries(elements.map((e) => [e.id, draft.base[e.id] ?? null])),
  };
}

/** `first`, and `then` for the elements `first` doesn't have. */
function join(first: SketchDraft, then: SketchDraft): SketchDraft {
  const ids = new Set(first.elements.map((e) => e.id));
  const rest = pick(then, (e) => !ids.has(e.id));
  return {
    elements: [...first.elements, ...rest.elements],
    base: { ...first.base, ...rest.base },
  };
}

/** The draft to give a canvas: with what was set aside too when no other canvas of the sketch is open. */
export function draftFor(kept: KeptSketch | null, alone: boolean): SketchDraft | null {
  if (!kept) return null;
  const { elements, base } = join(kept, (alone && kept.aside) || NONE);
  return elements.length ? { elements, base } : null;
}

/** What a canvas has once it's given `draftFor(kept, alone)`. */
export const canvasFor = (kept: KeptSketch | null, alone: boolean): CanvasDraft => ({
  had: new Set(kept?.elements.map(serverKey)),
  given: new Set(alone ? kept?.aside?.elements.map(serverKey) : []),
  drawn: new Set(
    alone ? kept?.aside?.elements.flatMap((e) => (isNew(e, kept.aside!) ? [e.id] : [])) : [],
  ),
  owns: !!kept?.elements.length,
});

/** What `before` becomes once `next` is written over it. */
function merge(before: KeptSketch, { kept, had, replaces }: Waiting): KeptSketch {
  const { aside: older = NONE, ...draft } = before;
  const { aside: newer = NONE, ...written } = kept;
  const own = replaces ? written : draft;
  const others = pick(replaces ? join(older, draft) : older, (e) => !had.has(serverKey(e)));
  const all = join(newer, others);
  const ids = new Set(own.elements.map((e) => e.id));
  // One drawn and erased again without a Save leaves nothing to keep.
  const aside = pick(all, (e) => !ids.has(e.id) && !(e.isDeleted && isNew(e, all)));
  return aside.elements.length ? { ...own, aside } : own;
}

const parseElements = (value: unknown) =>
  each(value, (e) =>
    isFields(e) &&
    text(e.id, 256) &&
    text(e.type, 64) &&
    Number.isSafeInteger(e.version) &&
    Number.isSafeInteger(e.versionNonce)
      ? (e as unknown as ElementSnapshot)
      : null,
  );

function parseDraft(draft: unknown): SketchDraft | null {
  const elements = isFields(draft) ? parseElements(draft.elements) : null;
  const base = isFields(draft) ? draft.base : null;
  return elements &&
    isFields(base) &&
    Object.values(base).every((from) => from === null || typeof from === "string")
    ? { elements, base: base as SketchDraft["base"] }
    : null;
}

function parse(row: unknown): KeptSketch {
  const value: unknown = typeof row === "string" ? JSON.parse(row) : null;
  const draft = parseDraft(value);
  if (!draft) throw new Error("dohc could not read a sketch's unsaved changes.");
  const aside = isFields(value) ? parseDraft(value.aside) : null;
  return aside?.elements.length ? { ...draft, aside } : draft;
}

/** The row under a write, or null for none or one that can't be read. */
function readable(row: Row | undefined): KeptSketch | null {
  try {
    return row ? parse(row.draft) : null;
  } catch {
    return null;
  }
}

/** A write that isn't in kept.db yet. */
interface Waiting {
  readonly signIn: SignIn;
  readonly key: readonly string[];
  readonly kept: KeptSketch;
  readonly had: ReadonlySet<string>;
  /** Whether it replaces the row's draft, and not only what the row has set aside. */
  readonly replaces: boolean;
}

export function createSketchDrafts({
  store,
  held,
  hasRoom,
}: {
  readonly store: KeptStore;
  /** Whether a Sign out holds kept.db, so nothing is added after its delete. */
  readonly held: () => boolean;
  /** Whether the phone has room to set changes aside. Without it a write keeps its own draft and nothing more. */
  readonly hasRoom: () => boolean;
}): SketchDrafts {
  /** Each sketch's newest write that isn't in kept.db yet. */
  const waiting = new Map<string, Waiting>();
  /** The newest version of each sketch's elements that this sign-in has seen on the server. */
  const saved = new WeakMap<SignIn, Map<string, Map<string, number>>>();
  let again: ReturnType<typeof setTimeout> | undefined;

  function current(signIn: SignIn, id: string, { aside, ...draft }: KeptSketch): KeptSketch {
    if (!aside) return draft;
    const onServer = saved.get(signIn)?.get(id);
    const left = pick(aside, (e) => e.version > (onServer?.get(e.id) ?? -Infinity));
    return left.elements.length && hasRoom() ? { ...draft, aside: left } : draft;
  }

  /** Writes the sketch's newest, whichever call asks, so a slow disk skips the ones before it. */
  async function save(id: string) {
    try {
      await store
        .transaction(async (sql) => {
          const newest = waiting.get(id);
          if (!newest?.signIn.isCurrent()) return;
          if (held()) throw new Error("This account is signing out.");
          const { key } = newest;
          const [row] = await sql.all(ROW, key).catch((err: unknown) => {
            if (newest.replaces) return [];
            throw err;
          });
          const before = readable(row);
          // Only the row has the draft that this write leaves as it is.
          if (row && !before && !newest.replaces) return newest;
          const kept = current(newest.signIn, id, merge(before ?? NONE, newest));
          await (isEmpty(kept)
            ? sql.run(
                "DELETE FROM sketch_drafts WHERE origin = ? AND account_id = ? AND workspace_id = ? AND object_id = ?",
                key,
              )
            : sql.run(
                "INSERT INTO sketch_drafts (origin, account_id, workspace_id, object_id, draft) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET draft = excluded.draft",
                [...key, JSON.stringify(kept)],
              ));
          return newest;
        })
        .then((written) => {
          const newest = waiting.get(id);
          if (newest && (newest === written || !newest.signIn.isCurrent())) waiting.delete(id);
        });
    } catch {
      clearTimeout(again);
      again = setTimeout(() => {
        for (const each of waiting.keys()) void save(each);
      }, AGAIN_MS);
    }
  }

  return {
    async read(signIn, workspaceId, objectId) {
      const key = [signIn.origin, signIn.userId, workspaceId, objectId];
      const id = JSON.stringify(key);
      const newest = waiting.get(id);
      const mine = newest?.signIn === signIn ? newest : null;
      let kept = mine?.kept;
      if (!mine?.replaces) {
        const [row] = await store.read(ROW, key);
        const before = row ? parse(row.draft) : NONE;
        kept = mine ? merge(before, mine) : before;
      }
      const now = current(signIn, id, kept ?? NONE);
      return isEmpty(now) ? null : now;
    },
    current: (signIn, workspaceId, objectId, kept) =>
      current(signIn, JSON.stringify([signIn.origin, signIn.userId, workspaceId, objectId]), kept),
    write(signIn, workspaceId, objectId, draft, canvas) {
      const key = [signIn.origin, signIn.userId, workspaceId, objectId];
      const id = JSON.stringify(key);
      const { had, given, drawn, owns } = canvas;
      const has = new Set(draft?.elements.map(serverKey));
      const gone = [...given].filter((revision) => !has.has(revision));
      for (const revision of gone) {
        given.delete(revision);
        had.add(revision);
      }
      const changed = pick(draft ?? NONE, (e) => !given.has(serverKey(e)));
      const onServer = saved.get(signIn)?.get(id);
      const isAside = (e: ElementSnapshot) =>
        drawn.has(e.id) && isNew(e, changed) && !onServer?.has(e.id);
      const own = pick(changed, (e) => !isAside(e));
      const aside = pick(changed, isAside);
      for (const e of own.elements) had.add(serverKey(e));
      for (const e of aside.elements) given.add(serverKey(e));
      canvas.owns = own.elements.length > 0;
      const replaces = owns || canvas.owns;
      if (!replaces && !gone.length && !aside.elements.length) return;
      const next = { signIn, key, kept: { ...own, aside }, had: new Set(had), replaces };
      // The write before this one may never have reached kept.db, so this one takes over what it held.
      const before = waiting.get(id);
      waiting.set(
        id,
        before?.signIn === signIn
          ? {
              ...next,
              kept: merge(before.kept, next),
              had: new Set([...had, ...before.had]),
              replaces: replaces || before.replaces,
            }
          : next,
      );
      void save(id);
    },
    onServer(signIn, workspaceId, objectId, elements) {
      const id = JSON.stringify([signIn.origin, signIn.userId, workspaceId, objectId]);
      const sketches = saved.get(signIn) ?? new Map<string, Map<string, number>>();
      saved.set(signIn, sketches);
      const versions = sketches.get(id) ?? new Map<string, number>();
      sketches.set(id, versions);
      for (const e of elements) {
        // The server can send an element without a version.
        if (Number.isSafeInteger(e.version))
          versions.set(e.id, Math.max(e.version, versions.get(e.id) ?? -Infinity));
      }
    },
    async count(signIn) {
      const account = [signIn.origin, signIn.userId];
      const rows = await store.read(
        "SELECT workspace_id, object_id, draft FROM sketch_drafts WHERE origin = ? AND account_id = ?",
        account,
      );
      const sketches = new Map(
        rows.map((row) => [JSON.stringify([...account, row.workspace_id, row.object_id]), row]),
      );
      const mine = new Map([...waiting].filter(([, newest]) => newest.signIn === signIn));
      return [...new Set([...sketches.keys(), ...mine.keys()])].filter((id) => {
        const row = readable(sketches.get(id));
        const newest = mine.get(id);
        if (!row && sketches.has(id) && !newest?.replaces) return true;
        const kept = newest ? merge(row ?? NONE, newest) : row;
        return !!kept && !isEmpty(current(signIn, id, kept));
      }).length;
    },
  };
}
