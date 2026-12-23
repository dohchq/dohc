import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import type { SignIn } from "../server/account";
import { each, isFields, text } from "../server/api";
import type { KeptStore } from "../server/keptStore";
import type { SketchDraft } from "./sketchDelta";

// Each sketch's unsaved changes, in kept.db, so they outlive the screen, a workspace switch and the app. A row goes when
// they're saved or discarded, or at Sign out. Its key is the file's object ID: a rename keeps the row, and another file
// at the same path never gets it.

const AGAIN_MS = 5_000;

export interface SketchDrafts {
  /**
   * One canvas at a time changes a sketch's draft. This asks the canvas that has it to keep what it shows and stop, by
   * the `give` it passed here. `given` settles once it has, after any handover already under way, and rejects when that
   * canvas goes on. `end` ends this one's turn.
   */
  take(
    signIn: SignIn,
    workspaceId: string,
    objectId: string,
    give: () => Promise<void>,
  ): { readonly given: Promise<void>; end(): void };
  /** The sketch's unsaved changes, or null. Rejects when they can't be read, so nothing replaces them unread. */
  read(signIn: SignIn, workspaceId: string, objectId: string): Promise<SketchDraft | null>;
  /** Replaces the sketch's unsaved changes, trying again until it can. Null, or a draft with no elements, deletes them. */
  write(signIn: SignIn, workspaceId: string, objectId: string, draft: SketchDraft | null): void;
  /** How many sketches Sign out would delete changes to. */
  count(signIn: SignIn): Promise<number>;
}

interface Holder {
  readonly give: () => Promise<void>;
  readonly before: Holder | undefined;
  done: boolean;
}

function parse(row: unknown): SketchDraft {
  const draft: unknown = typeof row === "string" ? JSON.parse(row) : null;
  const elements = isFields(draft)
    ? each(draft.elements, (e) =>
        isFields(e) &&
        text(e.id, 256) &&
        text(e.type, 64) &&
        Number.isSafeInteger(e.version) &&
        Number.isSafeInteger(e.versionNonce)
          ? (e as unknown as ElementSnapshot)
          : null,
      )
    : null;
  const base = isFields(draft) ? draft.base : null;
  if (
    !elements ||
    !isFields(base) ||
    !Object.values(base).every((from) => from === null || typeof from === "string")
  )
    throw new Error("dohc could not read a sketch's unsaved changes.");
  return { elements, base: base as SketchDraft["base"] };
}

export function createSketchDrafts({
  store,
  held,
}: {
  readonly store: KeptStore;
  /** Whether a Sign out holds kept.db, so nothing is added after its delete. */
  readonly held: () => boolean;
}): SketchDrafts {
  /** Each sketch's newest draft that isn't in kept.db yet. */
  const waiting = new Map<
    string,
    { readonly signIn: SignIn; readonly key: readonly string[]; readonly draft: SketchDraft | null }
  >();
  let again: ReturnType<typeof setTimeout> | undefined;
  /** The canvas that last asked for each sketch's draft, over those before it, and the handover to it. */
  const holders = new Map<string, Holder>();
  const handing = new Map<string, Promise<void>>();

  async function ask(holder: Holder | undefined) {
    while (holder?.done) holder = holder.before;
    if (!holder) return;
    await holder.give();
    holder.done = true;
  }

  /** Writes the sketch's newest, whichever call asks, so a slow disk skips the ones before it. */
  async function save(id: string) {
    try {
      await store
        .transaction(async (sql) => {
          const newest = waiting.get(id);
          if (!newest?.signIn.isCurrent()) return;
          if (held()) throw new Error("This account is signing out.");
          const { key, draft } = newest;
          await (draft?.elements.length
            ? sql.run(
                "INSERT INTO sketch_drafts (origin, account_id, workspace_id, object_id, draft) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET draft = excluded.draft",
                [...key, JSON.stringify(draft)],
              )
            : sql.run(
                "DELETE FROM sketch_drafts WHERE origin = ? AND account_id = ? AND workspace_id = ? AND object_id = ?",
                key,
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
    take(signIn, workspaceId, objectId, give) {
      const id = JSON.stringify([signIn.origin, signIn.userId, workspaceId, objectId]);
      const mine: Holder = { give, before: holders.get(id), done: false };
      holders.set(id, mine);
      const end = () => {
        mine.done = true;
        let last = holders.get(id);
        while (last?.done) last = last.before;
        if (last) holders.set(id, last);
        else holders.delete(id);
      };
      const given = (handing.get(id) ?? Promise.resolve()).then(() =>
        mine.done ? undefined : ask(mine.before),
      );
      const settled = given.catch(end).finally(() => {
        if (handing.get(id) === settled) handing.delete(id);
      });
      handing.set(id, settled);
      return { given, end };
    },
    async read(signIn, workspaceId, objectId) {
      const key = [signIn.origin, signIn.userId, workspaceId, objectId];
      const newest = waiting.get(JSON.stringify(key));
      if (newest?.signIn === signIn) return newest.draft;
      const [row] = await store.read(
        "SELECT draft FROM sketch_drafts WHERE origin = ? AND account_id = ? AND workspace_id = ? AND object_id = ?",
        key,
      );
      return row ? parse(row.draft) : null;
    },
    write(signIn, workspaceId, objectId, draft) {
      const key = [signIn.origin, signIn.userId, workspaceId, objectId];
      const id = JSON.stringify(key);
      waiting.set(id, { signIn, key, draft });
      void save(id);
    },
    async count(signIn) {
      const account = [signIn.origin, signIn.userId];
      const rows = await store.read(
        "SELECT workspace_id, object_id FROM sketch_drafts WHERE origin = ? AND account_id = ?",
        account,
      );
      const sketches = new Set(
        rows.map((row) => JSON.stringify([...account, row.workspace_id, row.object_id])),
      );
      for (const [id, newest] of waiting) {
        if (newest.signIn !== signIn) continue;
        if (newest.draft?.elements.length) sketches.add(id);
        else sketches.delete(id);
      }
      return sketches.size;
    },
  };
}
