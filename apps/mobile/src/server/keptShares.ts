import type { SharedFields, SharedItem, SharedTextStore } from "../home/sharedText";
import type { AccountState, SignIn } from "./account";
import { newFileRequestId } from "./fileWrites";
import type { KeptStore, Sql } from "./keptStore";

// Text and links the iPhone's share extension kept, until the person adds each to a home (QuickCaptureSheet.tsx).
//
// The extension can't know who is signed in, so the app leaves it a random name to file shares under: the account's
// `generation`, which only kept.db ties to an account. It is there only while that account is signed in. After a 401, at
// Sign out, or once kept.db is found damaged it goes, and the extension then asks the person to sign in and keeps
// nothing. The account keeps its name through a 401, so what it shared before is still its own. With the name goes how
// many more files fit beside the account's rows.
//
// Each file becomes a row, and is offered only once its file is confirmed gone, so none comes back after its row does.
// Add takes the row in the commit that keeps the capture (captureQueue.ts). One account's files and rows are never
// offered to another or deleted by it. A file goes as nobody's only after kept.db was read and has no such name: a
// locked, failed or damaged kept.db leaves every file alone.

export interface ShareFile {
  readonly id: string;
  /** Null for a file that can't be read. */
  readonly generation: string | null;
  readonly text: string;
  readonly title: string;
}

/** The app group's folder, which the extension writes to. Each call holds the lock the extension's last step takes. */
export interface ShareFolder {
  /**
   * Leaves the extension this name and how many files it may hold, or none, and deletes the files that became rows, in
   * one hold of the lock. Resolves once that is flushed.
   */
  publish(generation: string | null, room: number, imported: readonly string[]): Promise<void>;
  /** Oldest first. */
  files(): Promise<readonly ShareFile[]>;
  /** Resolves once the files are gone and their folder is flushed. */
  remove(ids: readonly string[]): Promise<void>;
}

/** The most one account keeps, rows and files together. ShareViewController.swift says it. */
export const MAX_KEPT_SHARES = 50;

export interface KeptShares extends SharedTextStore {
  /** Reads the folder again, as when the app comes to the front. */
  refresh(): void;
  /** Stops keeping shares, once any call finds kept.db damaged, until a purge follows its delete. */
  foundDamaged(): void;
  /** Takes the name away, before what it stands for is deleted. */
  withdraw(): Promise<void>;
  /** Deletes every file whose name no account has now, then reads again. */
  purge(): Promise<void>;
  /** How many wait for the signed-in account, or null when they can't be counted. */
  count(): Promise<number | null>;
}

/** A share's row, as JSON. */
export const encodeShare = ({ text, title, link }: SharedFields) =>
  JSON.stringify({ text, title, ...(link ? { link } : {}) });

function decodeShare(payload: unknown): SharedFields | null {
  if (typeof payload !== "string") return null;
  try {
    const { text, title, link } = JSON.parse(payload) as Record<string, unknown>;
    if (typeof text !== "string" || typeof title !== "string") return null;
    return { text, title, ...(typeof link === "string" ? { link } : {}) };
  } catch {
    return null;
  }
}

export function createKeptShares(options: {
  readonly store: KeptStore;
  readonly folder: ShareFolder;
  /** Whether Sign out holds kept.db. No name stands meanwhile. */
  readonly held: () => boolean;
  /** Whether a capture still in memory was made from this share, after a commit that may have taken its row. */
  readonly claimed?: (id: string) => boolean;
}): KeptShares {
  const { store, folder } = options;
  /** kept.db was found damaged. Nothing can say whose a share is until the file has gone. */
  let damaged = false;
  const held = () => damaged || options.held();
  let account: { state(): AccountState } | null = null;
  let signIn: SignIn | null = null;
  /** What the folder holds, and for whom, or undefined when that isn't known, as at launch. */
  let published: { owner: SignIn; generation: string; room: number } | null | undefined;
  /** Every file removed this run is confirmed gone. An earlier run may not have confirmed its last. */
  let flushed = false;
  let items: readonly SharedItem[] = [];
  /** Offered once this run, so closing the form doesn't ask again. */
  const offered = new Set<string>();
  /** In a form that hasn't settled it. Its row can go and come back meanwhile, so it keeps its place in the limit. */
  const open = new Set<string>();
  const listeners = new Set<() => void>();
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const out = queue.then(run);
    queue = out.catch(() => undefined);
    return out;
  };
  const set = (next: readonly SharedItem[]) => {
    items = next;
    for (const listener of listeners) listener();
  };
  const withdraw = async () => {
    if (published === null) return;
    published = undefined;
    await folder.publish(null, 0, []);
    published = null;
  };
  const publish = async (
    owner: SignIn,
    generation: string,
    kept: ReadonlySet<unknown>,
    imported: readonly ShareFile[] = [],
  ) => {
    const room = Math.max(0, MAX_KEPT_SHARES - new Set([...kept, ...open]).size);
    const same = published?.generation === generation && published.room === room;
    if (same && flushed && imported.length === 0) return;
    published = undefined;
    flushed = false;
    await folder.publish(
      generation,
      room,
      imported.map((file) => file.id),
    );
    flushed = true;
    published = { owner, generation, room };
  };
  /** Deletes every file whose name no account has now. */
  const sweep = async (files: readonly ShareFile[]) => {
    const names = new Set(
      (await store.read("SELECT generation FROM share_inbox", [])).map((row) => row.generation),
    );
    const strays = files.filter((file) => file.generation === null || !names.has(file.generation));
    if (strays.length === 0) return;
    flushed = false;
    await folder.remove(strays.map((file) => file.id));
  };

  async function read(owner: SignIn) {
    const key = [owner.origin, owner.userId] as const;
    const current = () => signIn === owner && owner.isCurrent() && !held();
    // A name not known to be this account's goes before its own takes its place.
    if (published?.owner !== owner) await withdraw();
    // A form can put its share's row back, and let go of its place, after the rows are read below.
    const places = [...open];
    const generation = await store.transaction(async (sql) => {
      await sql.run(
        "INSERT INTO share_inbox (origin, account_id, generation) VALUES (?, ?, ?) ON CONFLICT (origin, account_id) DO NOTHING",
        [...key, newFileRequestId()],
      );
      const [row] = await sql.all(
        "SELECT generation FROM share_inbox WHERE origin = ? AND account_id = ?",
        key,
      );
      if (typeof row?.generation !== "string") throw new Error("Could not name the share inbox.");
      return row.generation;
    });
    const rows = () =>
      store.read(
        "SELECT id, payload FROM shares WHERE origin = ? AND account_id = ? ORDER BY sequence",
        key,
      );
    const have = new Set((await rows()).map((row) => row.id));
    if (!current()) return;
    await publish(owner, generation, new Set([...have, ...places]));
    const files = await folder.files();
    await sweep(files);
    const mine = files.filter((file) => file.generation === generation);
    const added = mine.filter((file) => !have.has(file.id));
    if (!current()) return;
    if (added.length > 0)
      await store.transaction(async (sql) => {
        if (!current()) throw new Error("The sign-in ended.");
        for (const { id, text, title } of added)
          await sql.run(
            "INSERT INTO shares (id, origin, account_id, payload) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
            [id, ...key, encodeShare({ text, title })],
          );
      });
    if (!current()) return;
    const kept = new Set([...have, ...places, ...added.map((file) => file.id)]);
    await publish(owner, generation, kept, mine);
    const waiting = await rows();
    if (!current()) return;
    set(
      waiting.flatMap((row) => {
        const fields = decodeShare(row.payload);
        if (typeof row.id !== "string" || !fields || options.claimed?.(row.id)) return [];
        return [{ id: row.id, ...fields, unclaimed: false, kept: true }];
      }),
    );
  }

  function refresh() {
    const state = account?.state();
    if (!state) return;
    const now = state.status === "signed-in" ? state.signIn : null;
    // Until the saved sign-in is read, whose anything is isn't known.
    const unknown = state.status === "loading" || state.status === "unreadable";
    if (!unknown && now !== signIn) {
      signIn = now;
      offered.clear();
      open.clear();
      set([]);
    }
    // A failure changes nothing it hasn't confirmed, and the next refresh tries again.
    void serial(async () => {
      if (held()) return withdraw();
      // A damaged kept.db can be why the sign-in can't be read, and this finds that.
      if (unknown) return void (await store.read("SELECT generation FROM share_inbox", []));
      if (signIn !== now) return;
      if (now) return read(now);
      await withdraw();
      // Any a purge couldn't delete.
      await sweep(await folder.files());
    }).catch(() => undefined);
  }

  /** Changes one of the account's rows, after any read under way, which could otherwise put back what it had. */
  const change = (id: string, run: (sql: Sql, owned: readonly string[]) => Promise<void>) => {
    const owner = signIn;
    if (!owner) return Promise.reject(new Error("The sign-in ended."));
    return serial(() =>
      store.transaction(async (sql) => {
        if (held() || signIn !== owner) throw new Error("The sign-in ended.");
        await run(sql, [id, owner.origin, owner.userId]);
      }),
    ).then(() => settled(id));
  };
  const settled = (id: string) => {
    open.delete(id);
    set(items.filter((item) => item.id !== id));
    refresh();
  };

  return {
    next: () => items.find((item) => !offered.has(item.id)) ?? null,
    subscribe: (listener) => (listeners.add(listener), () => void listeners.delete(listener)),
    get: (id) => items.find((item) => item.id === id) ?? null,
    hold(id) {
      offered.add(id);
      open.add(id);
      set(items);
    },
    discard: (id) =>
      change(id, (sql, owned) =>
        sql.run("DELETE FROM shares WHERE id = ? AND origin = ? AND account_id = ?", owned),
      ),
    // The row can have gone in a Discard whose commit went through and still reported a failure.
    keep: (id, fields) =>
      change(id, (sql, owned) =>
        sql.run(
          "INSERT INTO shares (id, origin, account_id, payload) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET payload = excluded.payload WHERE shares.origin = excluded.origin AND shares.account_id = excluded.account_id",
          [...owned, encodeShare(fields)],
        ),
      ),
    settled,
    refresh,
    foundDamaged() {
      damaged = true;
      refresh();
    },
    withdraw: () => serial(withdraw),
    purge: () =>
      serial(async () => {
        await withdraw();
        damaged = false;
        await sweep(await folder.files());
      }).then(refresh),
    count: () =>
      serial(async () => {
        const owner = signIn;
        if (!owner) return 0;
        const key = [owner.origin, owner.userId];
        const rows = await store.read(
          "SELECT id FROM shares WHERE origin = ? AND account_id = ?",
          key,
        );
        const [inbox] = await store.read(
          "SELECT generation FROM share_inbox WHERE origin = ? AND account_id = ?",
          key,
        );
        const ids = new Set(rows.map((row) => row.id));
        for (const file of await folder.files())
          if (inbox && file.generation === inbox.generation) ids.add(file.id);
        // The capture that may hold one is counted as a note.
        return [...ids].filter((id) => !options.claimed?.(String(id))).length;
      }).catch(() => null),
    follow(next) {
      account = next;
      refresh();
      const stop = next.subscribe(refresh);
      return () => {
        stop();
        account = null;
      };
    },
  };
}
