import { Directory, File, Paths } from "expo-file-system";
import { z } from "zod";
import type { SignIn } from "./account";
import { segment, type WorkspaceRole } from "./api";
import { MAX_WORKSPACE_UPLOAD_BYTES, safeCachedFileName } from "./binaryFiles";
import { ServerError } from "./client";
import { newFileRequestId } from "./fileWrites";
import { cacheScope } from "./workspaceData";

// Workspace pictures kept in the phone's cache folder, so a chat, page or file opened again shows them without
// downloading them again. The system may delete the folder at any time.
//
// Every open asks the server first, with the kept file's ETag. A 304 shows the kept file, and a 200 replaces it. A
// 404 or another refusal deletes it. When the server gives no usable answer (offline, busy), the kept file shows, as
// a kept page does. Files are keyed as the read cache's scopes are, by server, account, workspace and role, then by
// path. They are deleted when the read cache drops them for good (`ReadCache.leave`, `clear` and `savedList`).
//
// Each file is in a folder of its own, and `index.json` names the finished ones. A folder it doesn't name, as a
// download that never finished leaves, is deleted at the next launch and never shown.

export const PICTURE_CACHE_DIR = "dohc-pictures";
export const PICTURE_CACHE_BYTES = 200 * 1024 * 1024;
/** Keeps the index small when the pictures are. */
export const PICTURE_CACHE_FILES = 1000;
const INDEX_FILE = "index.json";
const SAVE_DELAY_MS = 1000;

const Kept = z.object({
  id: z.string(),
  scope: z.string(),
  path: z.string(),
  etag: z.string(),
  name: z.string(),
  bytes: z.number(),
  usedAt: z.number(),
});
type Kept = z.infer<typeof Kept>;

export interface OpenPicture {
  readonly uri: string;
  readonly file: File;
  readonly size: number;
  /** The screen no longer shows it, so it may be deleted to make room. */
  release(): void;
}

type PictureSignIn = Pick<SignIn, "client" | "isCurrent" | "origin" | "userId">;
type PictureWorkspace = { readonly workspaceId: string; readonly role: WorkspaceRole };

export type PictureFiles = ReturnType<typeof createPictureFiles>;

export function createPictureFiles(
  options: {
    readonly maxBytes?: number;
    readonly maxFiles?: number;
    readonly now?: () => number;
  } = {},
) {
  const maxBytes = options.maxBytes ?? PICTURE_CACHE_BYTES;
  const maxFiles = options.maxFiles ?? PICTURE_CACHE_FILES;
  const now = options.now ?? Date.now;
  /** Null until first used. */
  let entries: Kept[] | null = null;
  /** How many screens show each file, by ID. One that `entries` no longer has is deleted at its last release. */
  const holders = new Map<string, number>();
  // As in the read cache: a deletion moves its scope's generation on, so a download it overtakes keeps nothing.
  let epoch = 0;
  const drops = new Map<string, number>();
  const generation = (scope: string) => `${epoch}.${drops.get(scope) ?? 0}`;
  let saving: ReturnType<typeof setTimeout> | null = null;

  const root = () => new Directory(Paths.cache, PICTURE_CACHE_DIR);
  const folderOf = (id: string) => new Directory(root(), id);
  const fileOf = (kept: Pick<Kept, "id" | "name">) => new File(folderOf(kept.id), kept.name);
  const erase = (folder: Directory) => {
    try {
      if (folder.exists) folder.delete();
    } catch {}
  };
  const intact = (kept: Kept) => {
    const file = fileOf(kept);
    return file.exists && file.size === kept.bytes;
  };

  function load(): Kept[] {
    if (entries) return entries;
    entries = [];
    try {
      const folder = root();
      if (!folder.exists) return entries;
      try {
        entries = z
          .array(Kept)
          .parse(JSON.parse(new File(folder, INDEX_FILE).textSync()) as unknown);
      } catch {}
      const named = new Set(entries.map((kept) => kept.id));
      const found = new Set<string>();
      for (const item of folder.list()) {
        if (!(item instanceof Directory)) continue;
        if (named.has(item.name)) found.add(item.name);
        else erase(item);
      }
      entries = entries.filter((kept) => found.has(kept.id));
    } catch {}
    return entries;
  }

  function save() {
    if (saving !== null) clearTimeout(saving);
    saving = null;
    try {
      const folder = root();
      if (entries && folder.exists) new File(folder, INDEX_FILE).writeSync(JSON.stringify(entries));
    } catch {}
  }
  const saveSoon = () => {
    saving ??= setTimeout(save, SAVE_DELAY_MS);
  };

  /** Deletes the entries `match` names, shown or not. */
  function remove(match: (kept: Kept) => boolean): boolean {
    const gone = load().filter(match);
    if (gone.length === 0) return false;
    entries = load().filter((kept) => !gone.includes(kept));
    for (const kept of gone) erase(folderOf(kept.id));
    saveSoon();
    return true;
  }
  const unheld = (kept: Kept) => !holders.has(kept.id);

  /** Deletes the files used least recently that no screen shows, until the rest fit. */
  function trim() {
    const all = load();
    let bytes = all.reduce((sum, kept) => sum + kept.bytes, 0);
    let files = all.length;
    if (bytes <= maxBytes && files <= maxFiles) return;
    const over = new Set<Kept>();
    for (const kept of [...all].sort((a, b) => a.usedAt - b.usedAt)) {
      if (bytes <= maxBytes && files <= maxFiles) break;
      if (!unheld(kept)) continue;
      over.add(kept);
      bytes -= kept.bytes;
      files -= 1;
    }
    remove((kept) => over.has(kept));
  }

  function hold(kept: Pick<Kept, "id" | "name" | "bytes">): OpenPicture {
    const { id } = kept;
    holders.set(id, (holders.get(id) ?? 0) + 1);
    const file = fileOf(kept);
    let released = false;
    return {
      uri: file.uri,
      file,
      size: kept.bytes,
      release() {
        if (released) return;
        released = true;
        const left = (holders.get(id) ?? 1) - 1;
        if (left > 0) return void holders.set(id, left);
        holders.delete(id);
        if (!load().some((each) => each.id === id)) erase(folderOf(id));
        trim();
      },
    };
  }

  async function write(id: string, name: string, bytes: Uint8Array) {
    const folder = folderOf(id);
    try {
      folder.create({ idempotent: true, intermediates: true });
      await fileOf({ id, name }).write(bytes);
    } catch (error) {
      erase(folder);
      throw error;
    }
  }

  return {
    /** The workspace's picture at `path`, once the server has answered for it. `release` it when it no longer shows. */
    async open(
      signIn: PictureSignIn,
      workspace: PictureWorkspace,
      path: string,
      request: {
        readonly signal?: AbortSignal;
        readonly maxBytes: number;
        /** Only the file with this object ID will do, as `downloadWorkspaceFile` asks. */
        readonly expectedObjectId?: string;
      },
    ): Promise<OpenPicture> {
      const scope = cacheScope(signIn, workspace.workspaceId, workspace.role);
      if (!drops.has(scope)) drops.set(scope, 0);
      const started = generation(scope);
      const check = () => {
        if (generation(scope) !== started || !signIn.isCurrent())
          throw new ServerError("cancelled");
      };
      const read = (ifNoneMatch: string | null) =>
        signIn.client.bytesConditional(
          "GET",
          `/sync/${segment(workspace.workspaceId)}/ops/fileBytes?path=${encodeURIComponent(path)}` +
            (request.expectedObjectId === undefined
              ? ""
              : `&expectedObjectId=${encodeURIComponent(request.expectedObjectId)}`),
          undefined,
          {
            signal: request.signal,
            maxBytes: request.maxBytes,
            ifNoneMatch,
            // With a file to fall back on, a server that doesn't answer is given up on sooner.
            ...(ifNoneMatch === null ? { timeoutMs: 60_000 } : {}),
          },
        );
      const here = (kept: Kept) => kept.scope === scope && kept.path === path;
      const show = (kept: Kept) => {
        kept.usedAt = now();
        saveSoon();
        return hold(kept);
      };

      remove((kept) => here(kept) && !intact(kept));
      const kept = load().find(here) ?? null;
      // Held while the server answers, so making room for another picture doesn't delete it.
      const waiting = kept && hold(kept);
      try {
        let answer = await read(kept?.etag ?? null).catch((error: unknown) => {
          check();
          if (!kept || !(error instanceof ServerError)) throw error;
          if (error.problem === "not-found" || error.problem === "refused")
            remove((each) => each.id === kept.id);
          else if ((error.problem === "offline" || error.problem === "server-busy") && intact(kept))
            return { notModified: true as const, etag: kept.etag };
          throw error;
        });
        check();
        if (answer.notModified) {
          if (kept && intact(kept)) return show(kept);
          // The system deleted it meanwhile.
          answer = await read(null);
          check();
          if (answer.notModified) throw new ServerError("invalid", 304);
        }
        const { value, etag } = answer;
        // iOS answers a small file's 304 from its own cache, as a 200 with the same ETag.
        const same = load().find((each) => here(each) && each.etag === etag);
        if (same && intact(same)) return show(same);

        const fresh = { id: newFileRequestId(), name: safeCachedFileName(path) };
        try {
          await write(fresh.id, fresh.name, value);
        } catch (error) {
          check();
          // The disk may be full of kept pictures.
          if (!remove(unheld)) throw error;
          await write(fresh.id, fresh.name, value);
        }
        try {
          check();
        } catch (error) {
          erase(folderOf(fresh.id));
          throw error;
        }
        const shown = hold({ ...fresh, bytes: value.byteLength });
        // A screen still showing the last version keeps its file until it closes.
        const last = load().filter(here);
        entries = load().filter((each) => !here(each));
        for (const each of last) if (unheld(each)) erase(folderOf(each.id));
        // Without an ETag it can't be checked again, so it goes when the screen does.
        if (etag !== null)
          entries.push({
            ...fresh,
            scope,
            path,
            etag,
            bytes: value.byteLength,
            usedAt: now(),
          });
        trim();
        saveSoon();
        return shown;
      } finally {
        waiting?.release();
      }
    },
    /** Deletes one workspace's pictures. */
    drop(scope: string) {
      drops.set(scope, (drops.get(scope) ?? 0) + 1);
      remove((kept) => kept.scope === scope);
    },
    /** Deletes every picture but those of `scopes`. */
    keep(scopes: ReadonlySet<string>) {
      for (const scope of drops.keys())
        if (!scopes.has(scope)) drops.set(scope, (drops.get(scope) ?? 0) + 1);
      remove((kept) => !scopes.has(kept.scope));
    },
    /** Deletes every picture. */
    clear() {
      epoch += 1;
      entries = [];
      erase(root());
      // Where the delete failed, an empty index has the next launch delete them.
      save();
    },
    /** Saves the index now, as when the app goes to the background. */
    flush() {
      if (saving !== null) save();
    },
  };
}

/** The app's one store. */
export const pictureFiles = createPictureFiles();

const PICTURE_DOWNLOADS = 3;
let picturesLoading = 0;
const pictureQueue: (() => void)[] = [];

async function picturesTurn<T>(run: () => Promise<T>): Promise<T> {
  if (picturesLoading >= PICTURE_DOWNLOADS)
    await new Promise<void>((resolve) => pictureQueue.push(resolve));
  picturesLoading += 1;
  try {
    return await run();
  } finally {
    picturesLoading -= 1;
    pictureQueue.shift()?.();
  }
}

export interface PictureCache {
  picture(path: string): Promise<string>;
  close(): void;
}

/** One screen's pictures: each is checked with the server once, and may be deleted once the screen closes. */
export function createPictureCache(
  signIn: PictureSignIn,
  workspace: PictureWorkspace,
  files: Pick<PictureFiles, "open"> = pictureFiles,
): PictureCache {
  const controller = new AbortController();
  const { signal } = controller;
  const pictures = new Map<string, Promise<string>>();
  const releases: (() => void)[] = [];
  return {
    picture(path) {
      const kept = pictures.get(path);
      if (kept) return kept;
      const loading = picturesTurn(async () => {
        signal.throwIfAborted();
        const opened = await files.open(signIn, workspace, path, {
          signal,
          maxBytes: MAX_WORKSPACE_UPLOAD_BYTES,
        });
        if (signal.aborted) {
          opened.release();
          throw signal.reason;
        }
        releases.push(opened.release);
        return opened.uri;
      });
      pictures.set(path, loading);
      loading.catch(() => {
        if (pictures.get(path) === loading) pictures.delete(path);
      });
      return loading;
    },
    close() {
      controller.abort();
      pictures.clear();
      for (const release of releases.splice(0)) release();
    },
  };
}
