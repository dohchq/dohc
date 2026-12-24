import type { SignIn } from "../server/account";
import { each, isFields, text } from "../server/api";
import type { KeptStore } from "../server/keptStore";

// Each page's edits its server hasn't confirmed, in kept.db, so they outlive the web view that holds them and the app.
// A row belongs to one web view's session. It goes once its edits are confirmed, or a later session has them in its own
// row, or they're discarded, or at Sign out. Its key names the file's object ID, so a rename keeps it.

const AGAIN_MS = 5_000;

export interface PageDraft {
  /** The page's path then, for a page that no longer opens and so has no object ID. */
  readonly path: string;
  /** The live document the edits were made on. They fit no other. */
  readonly lineage: string;
  /** The unconfirmed Yjs updates, in order, in base64. */
  readonly updates: readonly string[];
  /** What the page held then, those updates too: its Yjs snapshot, in base64. It tells what others changed since. */
  readonly seen: string;
  /** The page as it read with them, to copy when they can't go back. */
  readonly markdown: string;
  /** The edits can't go back by themselves: the server refused them, or the page changed under them. */
  readonly refused: boolean;
}
export interface KeptPage {
  readonly id: string;
  readonly draft: PageDraft;
}

/** One web view's hold on a page's kept edits, until `end`. */
export interface PageDraftSession {
  /** The page's kept edits that no other open session holds, which this one then does. */
  take(): Promise<readonly KeptPage[]>;
  /** Replaces what this session keeps. Null once everything is confirmed. `restored` are taken ones now in `draft`. */
  keep(draft: PageDraft | null, restored?: readonly string[]): void;
  /** Never offers a taken one to a page again, only to the person. */
  setAside(page: KeptPage): void;
  /** Deletes a taken one. */
  drop(id: string): void;
  /** Deletes what this session keeps, and keeps nothing more. */
  discard(): void;
  /** The web view has gone. The next session may take what this one held. */
  end(): void;
}

export interface PageDrafts {
  open(signIn: SignIn, workspaceId: string, objectId: string): PageDraftSession;
  /** What is kept for a page that doesn't open, by its object ID or else its path, and that no open session holds. */
  stranded(
    signIn: SignIn,
    workspaceId: string,
    page: { readonly objectId: string | null; readonly path: string },
  ): Promise<readonly KeptPage[]>;
  /** Deletes a stranded one. */
  drop(signIn: SignIn, workspaceId: string, id: string): void;
  /** How many pages Sign out would delete edits to. */
  count(signIn: SignIn): Promise<number>;
}

/** Null for a row this version can't read, which stays kept, and doesn't hide the others. */
function parse(row: unknown): PageDraft | null {
  let draft: unknown = null;
  try {
    draft = JSON.parse(String(row));
  } catch {}
  if (isFields(draft)) {
    const { path, lineage, seen, markdown, refused } = draft;
    const updates = each(draft.updates, (update) => (typeof update === "string" ? update : null));
    if (
      text(path, 4096) &&
      text(lineage, 256) &&
      updates &&
      typeof seen === "string" &&
      typeof markdown === "string" &&
      typeof refused === "boolean"
    )
      return { path, lineage, updates, seen, markdown, refused };
  }
  return null;
}

interface Write {
  readonly signIn: SignIn;
  readonly workspaceId: string;
  readonly id: string;
  /** Null deletes the row. */
  readonly page: { readonly objectId: string; readonly draft: PageDraft } | null;
  /** Rows whose edits `page` now has. */
  readonly drops: readonly string[];
}

export function createPageDrafts({
  store,
  held,
}: {
  readonly store: KeptStore;
  /** Whether a Sign out holds kept.db, so nothing is added after its delete. */
  readonly held: () => boolean;
}): PageDrafts {
  /** Each session's newest that isn't in kept.db yet, by its ID. */
  const waiting = new Map<string, Write>();
  /** The rows each open session holds: its own, and those it took. */
  const holds = new Map<object, Set<string>>();
  let again: ReturnType<typeof setTimeout> | undefined;

  const isHeld = (id: string) => [...holds.values()].some((ids) => ids.has(id));

  /** Writes the session's newest, whichever call asks, so a slow disk skips the ones before it. */
  async function save(id: string) {
    try {
      const written = await store.transaction(async (sql) => {
        const newest = waiting.get(id);
        if (!newest?.signIn.isCurrent()) return newest;
        if (held()) throw new Error("This account is signing out.");
        const { signIn, workspaceId, page, drops } = newest;
        const at = [signIn.origin, signIn.userId, workspaceId];
        if (page)
          await sql.run(
            "INSERT INTO page_drafts (origin, account_id, workspace_id, session_id, object_id, draft) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET draft = excluded.draft",
            [...at, id, page.objectId, JSON.stringify(page.draft)],
          );
        for (const gone of page ? drops : [...drops, id])
          await sql.run(
            "DELETE FROM page_drafts WHERE origin = ? AND account_id = ? AND workspace_id = ? AND session_id = ?",
            [...at, gone],
          );
        return newest;
      });
      if (written && waiting.get(id) === written) waiting.delete(id);
    } catch {
      clearTimeout(again);
      again = setTimeout(() => {
        for (const each of waiting.keys()) void save(each);
      }, AGAIN_MS);
    }
  }
  function write(next: Write) {
    // It has the edits of the rows it drops, so a save of theirs that failed isn't tried again: what that dropped goes
    // with this one.
    const drops = [next.id, ...next.drops].flatMap((id) => waiting.get(id)?.drops ?? []);
    for (const gone of next.drops) waiting.delete(gone);
    waiting.set(next.id, { ...next, drops: [...drops, ...next.drops] });
    void save(next.id);
  }

  /** The account's rows as they will be once every write is through. */
  const rows = (signIn: SignIn) =>
    store.transaction(async (sql) => {
      const found = new Map(
        (
          await sql.all(
            "SELECT workspace_id, session_id, object_id, draft FROM page_drafts WHERE origin = ? AND account_id = ? ORDER BY rowid",
            [signIn.origin, signIn.userId],
          )
        ).map((row) => [
          String(row.session_id),
          {
            workspaceId: String(row.workspace_id),
            objectId: String(row.object_id),
            draft: parse(row.draft),
          },
        ]),
      );
      for (const { id, page, drops, ...at } of waiting.values()) {
        if (at.signIn !== signIn) continue;
        for (const gone of drops) found.delete(gone);
        if (page)
          found.set(id, {
            workspaceId: at.workspaceId,
            objectId: page.objectId,
            draft: page.draft,
          });
        else found.delete(id);
      }
      return [...found].map(([id, row]) => ({ id, ...row }));
    });

  return {
    open(signIn, workspaceId, objectId) {
      const id: string = crypto.randomUUID();
      const holder = {};
      const mine = new Set([id]);
      holds.set(holder, mine);
      let closed = false;
      const put = (at: string, draft: PageDraft | null, drops: readonly string[] = []) =>
        write({ signIn, workspaceId, id: at, page: draft && { objectId, draft }, drops });
      return {
        async take() {
          const kept = await rows(signIn);
          if (!holds.has(holder)) return [];
          const taken = kept.flatMap((row) =>
            row.draft &&
            row.workspaceId === workspaceId &&
            row.objectId === objectId &&
            !isHeld(row.id)
              ? [{ id: row.id, draft: row.draft }]
              : [],
          );
          for (const row of taken) mine.add(row.id);
          return taken;
        },
        keep(draft, restored = []) {
          if (closed) return;
          put(
            id,
            draft,
            restored.filter((each) => mine.has(each) && each !== id),
          );
        },
        setAside: (page) => mine.has(page.id) && put(page.id, { ...page.draft, refused: true }),
        drop: (gone) => mine.has(gone) && put(gone, null),
        discard() {
          closed = true;
          put(id, null);
        },
        end: () => void holds.delete(holder),
      };
    },
    async stranded(signIn, workspaceId, { objectId, path }) {
      return (await rows(signIn)).flatMap(({ id, draft, ...row }) =>
        draft &&
        row.workspaceId === workspaceId &&
        !isHeld(id) &&
        (objectId === null ? draft.path === path : row.objectId === objectId)
          ? [{ id, draft }]
          : [],
      );
    },
    drop: (signIn, workspaceId, id) => write({ signIn, workspaceId, id, page: null, drops: [] }),
    async count(signIn) {
      return new Set(
        (await rows(signIn)).map((row) => JSON.stringify([row.workspaceId, row.objectId])),
      ).size;
    },
  };
}
