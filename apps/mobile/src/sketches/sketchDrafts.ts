import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import type { SignIn } from "../server/account";
import { each, isFields, text } from "../server/api";
import type { KeptStore, Row } from "../server/keptStore";
import type { SketchDraft } from "./sketchDelta";

// Each sketch's unsaved changes, in kept.db, so they outlive the screen, a workspace switch and the app. A row goes when
// they're saved or discarded, or at Sign out. Its key is the file's object ID: a rename keeps the row, and another file
// at the same path never gets it.
//
// The same sketch can be open twice, one canvas over the other, and each writes its whole draft. A write sets aside the
// new strokes it would drop that its canvas never had. The next canvas to open with no other open gets them.

const AGAIN_MS = 5_000;
const ROW =
  "SELECT draft FROM sketch_drafts WHERE origin = ? AND account_id = ? AND workspace_id = ? AND object_id = ?";

/** A sketch's draft, as its last write left it, and the new strokes of other canvases that the draft doesn't have. */
export interface KeptSketch extends SketchDraft {
  readonly aside?: readonly ElementSnapshot[];
}

export interface SketchDrafts {
  /** The sketch's unsaved changes, or null. Rejects when they can't be read, so nothing replaces them unread. */
  read(signIn: SignIn, workspaceId: string, objectId: string): Promise<KeptSketch | null>;
  /**
   * Replaces the sketch's draft, trying again until it can. Null, or a draft with no elements, deletes it. `had` is
   * every stroke the canvas was given unsaved or has written, so one it no longer has was erased, discarded or saved.
   */
  write(
    signIn: SignIn,
    workspaceId: string,
    objectId: string,
    draft: SketchDraft | null,
    had: ReadonlySet<string>,
  ): void;
  /**
   * `kept` with only the strokes set aside that still count: none without room, and none seen on the server. A canvas
   * can load long after its read, so it asks again then.
   */
  current(signIn: SignIn, workspaceId: string, objectId: string, kept: KeptSketch): KeptSketch;
  /** Notes what the server holds of the sketch, so an old copy of a saved stroke isn't set aside. */
  onServer(
    signIn: SignIn,
    workspaceId: string,
    objectId: string,
    elements: readonly ElementSnapshot[],
  ): void;
  /** How many sketches Sign out would delete changes to. */
  count(signIn: SignIn): Promise<number>;
}

/** The draft to give a canvas: with the strokes set aside too when no other canvas of the sketch is open. */
export function draftFor(kept: KeptSketch | null, alone: boolean): SketchDraft | null {
  if (!kept) return null;
  const aside = alone ? (kept.aside ?? []) : [];
  const elements = [...kept.elements, ...aside];
  const base = { ...kept.base, ...Object.fromEntries(aside.map((e) => [e.id, null])) };
  return elements.length ? { elements, base } : null;
}

const isEmpty = (kept: KeptSketch) => !kept.elements.length && !kept.aside?.length;

/** The new strokes in `kept` that a canvas which had `had` never had. */
const othersIn = ({ elements, base, aside = [] }: KeptSketch, had: ReadonlySet<string>) =>
  [...aside, ...elements.filter((e) => base[e.id] === null && !e.isDeleted)].filter(
    (e) => !had.has(e.id),
  );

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

function parse(row: unknown): KeptSketch {
  const draft: unknown = typeof row === "string" ? JSON.parse(row) : null;
  const elements = isFields(draft) ? parseElements(draft.elements) : null;
  const base = isFields(draft) ? draft.base : null;
  if (
    !elements ||
    !isFields(base) ||
    !Object.values(base).every((from) => from === null || typeof from === "string")
  )
    throw new Error("dohc could not read a sketch's unsaved changes.");
  const aside = isFields(draft) ? parseElements(draft.aside) : null;
  return { elements, base: base as SketchDraft["base"], ...(aside?.length ? { aside } : {}) };
}

/** The row under a write, or null for one that can't be read, which the write replaces. */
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
}

export function createSketchDrafts({
  store,
  held,
  hasRoom,
}: {
  readonly store: KeptStore;
  /** Whether a Sign out holds kept.db, so nothing is added after its delete. */
  readonly held: () => boolean;
  /** Whether the phone has room to set strokes aside. Without it a write keeps its own draft and nothing more. */
  readonly hasRoom: () => boolean;
}): SketchDrafts {
  /** Each sketch's newest write that isn't in kept.db yet. */
  const waiting = new Map<string, Waiting>();
  /** Each sketch's strokes that this sign-in has seen on the server. */
  const saved = new WeakMap<SignIn, Map<string, Set<string>>>();
  let again: ReturnType<typeof setTimeout> | undefined;

  function current(signIn: SignIn, id: string, { aside = [], ...draft }: KeptSketch): KeptSketch {
    const onServer = saved.get(signIn)?.get(id);
    const left = aside.filter((e) => !onServer?.has(e.id));
    return left.length && hasRoom() ? { ...draft, aside: left } : draft;
  }

  /** What the row becomes once `newest` is written over `row`. */
  function over(row: KeptSketch | null, id: string, { signIn, kept, had }: Waiting): KeptSketch {
    const aside = [...(kept.aside ?? []), ...(row ? othersIn(row, had) : [])];
    return current(signIn, id, { ...kept, aside });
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
          const [row] = await sql.all(ROW, key).catch(() => []);
          const kept = over(readable(row), id, newest);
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
      let kept = newest?.signIn === signIn ? newest.kept : null;
      if (!kept) {
        const [row] = await store.read(ROW, key);
        if (!row) return null;
        kept = parse(row.draft);
      }
      const now = current(signIn, id, kept);
      return isEmpty(now) ? null : now;
    },
    current: (signIn, workspaceId, objectId, kept) =>
      current(signIn, JSON.stringify([signIn.origin, signIn.userId, workspaceId, objectId]), kept),
    write(signIn, workspaceId, objectId, draft, had) {
      const key = [signIn.origin, signIn.userId, workspaceId, objectId];
      const id = JSON.stringify(key);
      const { elements, base } = draft ?? { elements: [], base: {} };
      const mine = new Set([...had, ...elements.map((e) => e.id)]);
      // The write before this one may never have reached kept.db, so this one takes over what it held.
      const before = waiting.get(id);
      const same = before?.signIn === signIn ? before : null;
      const aside = same ? othersIn(same.kept, mine) : [];
      waiting.set(id, {
        signIn,
        key,
        kept: { elements, base, aside },
        had: new Set([...mine, ...(same?.had ?? [])]),
      });
      void save(id);
    },
    onServer(signIn, workspaceId, objectId, elements) {
      const id = JSON.stringify([signIn.origin, signIn.userId, workspaceId, objectId]);
      const sketches = saved.get(signIn) ?? new Map<string, Set<string>>();
      saved.set(signIn, sketches);
      const ids = sketches.get(id) ?? new Set();
      sketches.set(id, ids);
      for (const e of elements) ids.add(e.id);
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
      const counted = new Set(sketches.keys());
      for (const [id, newest] of waiting) {
        if (newest.signIn !== signIn) continue;
        if (isEmpty(over(readable(sketches.get(id)), id, newest))) counted.delete(id);
        else counted.add(id);
      }
      return counted.size;
    },
  };
}
