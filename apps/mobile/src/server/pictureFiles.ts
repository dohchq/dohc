import { Directory, File, Paths } from "expo-file-system";
import { z } from "zod";
import type { SignIn } from "./account";
import { segment } from "./api";
import { MAX_WORKSPACE_UPLOAD_BYTES, safeCachedFileName } from "./binaryFiles";
import { ServerError } from "./client";
import { newFileRequestId } from "./fileWrites";
import { cacheScope, type WorkspaceData } from "./workspaceData";

// Workspace pictures kept in the phone's cache folder, so a chat, page or file opened again shows them without
// downloading them again. The system may delete the folder at any time.
//
// Every open asks the server first, with the kept file's ETag. A 304 shows the kept file, and a 200 replaces it. A
// 404 or another refusal forgets it. When no answer comes, or a 5xx does, the kept file shows, as a kept page does.
// Files are keyed as the read cache's scopes are, by server, account, workspace and role, then by path. They go
// whenever the read cache drops their scope (workspaceData.ts).
//
// Each file is in a folder of its own, and `index.json` names the finished ones. A folder it doesn't name is deleted
// at the next launch and never shown. So the index is written before any file is deleted: a deletion that fails, or
// that the app's end cuts short, can't bring a picture back.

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
  /** The object the server last confirmed it for, when a screen asked for one. */
  objectId: z.string().optional(),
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
type PictureWorkspace = Pick<WorkspaceData, "workspaceId" | "role" | "isOpen">;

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
  const holders = new Map<string, { readonly scope: string; count: number }>();
  // As in the read cache: a deletion moves its scope's generation on, so a download it overtakes keeps nothing.
  let epoch = 0;
  const drops = new Map<string, number>();
  // Each open takes the next number. `latest` has the newest the server has answered for each picture, by scope and
  // path, and a refusal takes a number of its own. A download that either overtakes shows, but isn't kept.
  let opens = 0;
  const latest = new Map<string, number>();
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
    const folder = root();
    const index = new File(folder, INDEX_FILE);
    try {
      if (entries && folder.exists) index.writeSync(JSON.stringify(entries));
    } catch {
      // The last index may name a file that has to go.
      try {
        if (index.exists) index.delete();
      } catch {}
    }
  }
  const saveSoon = () => {
    saving ??= setTimeout(save, SAVE_DELAY_MS);
  };

  const unheld = (kept: Pick<Kept, "id">) => !holders.has(kept.id);
  /** Forgets the entries `match` names. Their files go now, or once no screen shows them. */
  function remove(match: (kept: Kept) => boolean): boolean {
    const gone = load().filter(match);
    if (gone.length === 0) return false;
    entries = load().filter((kept) => !gone.includes(kept));
    save();
    for (const kept of gone) if (unheld(kept)) erase(folderOf(kept.id));
    return true;
  }
  /** Deletes every file of the scopes `match` names, shown or not, and has downloads on their way keep nothing. */
  function removeScopes(match: (scope: string) => boolean) {
    for (const [scope, count] of drops) if (match(scope)) drops.set(scope, count + 1);
    remove((kept) => match(kept.scope));
    for (const [id, { scope }] of holders) if (match(scope)) erase(folderOf(id));
  }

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

  function hold(kept: Pick<Kept, "id" | "scope" | "name" | "bytes">): OpenPicture {
    const { id } = kept;
    const holder = holders.get(id) ?? { scope: kept.scope, count: 0 };
    holder.count += 1;
    holders.set(id, holder);
    const file = fileOf(kept);
    let released = false;
    return {
      uri: file.uri,
      file,
      size: kept.bytes,
      release() {
        if (released) return;
        released = true;
        holder.count -= 1;
        if (holder.count > 0) return;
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
      const file = fileOf({ id, name });
      await file.write(bytes);
      // Android can write only part of it without saying so.
      if (file.size !== bytes.byteLength) throw new Error("The picture was only partly written.");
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
        if (generation(scope) !== started || !signIn.isCurrent() || !workspace.isOpen())
          throw new ServerError("cancelled");
      };
      // A picture can wait its turn past the end of its workspace.
      check();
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
      const key = JSON.stringify([scope, path]);
      let own = ++opens;
      const answered = () => {
        check();
        latest.set(key, Math.max(own, latest.get(key) ?? 0));
      };
      const show = (kept: Kept) => {
        kept.usedAt = now();
        if (request.expectedObjectId !== undefined) kept.objectId = request.expectedObjectId;
        saveSoon();
        return hold(kept);
      };

      remove((kept) => here(kept) && !intact(kept));
      const kept = load().find((each) => here(each) && each.bytes <= request.maxBytes) ?? null;
      // Held while the server answers, so making room for another picture doesn't delete it.
      const waiting = kept && hold(kept);
      try {
        let answer: Awaited<ReturnType<typeof read>>;
        try {
          answer = await read(kept?.etag ?? null);
          answered();
          if (answer.notModified) {
            if (kept && intact(kept)) return show(kept);
            // The system deleted it meanwhile. This asks later than any open that has answered since.
            own = ++opens;
            answer = await read(null);
            answered();
            if (answer.notModified) throw new ServerError("invalid", 304);
          }
        } catch (error) {
          if (!(error instanceof ServerError)) throw error;
          const { problem, status } = error;
          // A picture past this screen's own limit says nothing of one kept for a screen with a higher limit.
          if (problem === "not-found" || (problem === "refused" && (kept || status !== 413))) {
            latest.set(key, ++opens);
            remove(here);
          }
          // After the refusal, which counts even when this screen's workspace is no longer the open one.
          check();
          // Not at a 429, nor once a download began: either can mean that the file has changed.
          const unanswered =
            (problem === "offline" && status === null) ||
            (problem === "server-busy" && status !== 429);
          if (
            kept &&
            unanswered &&
            load().includes(kept) &&
            intact(kept) &&
            (request.expectedObjectId === undefined || kept.objectId === request.expectedObjectId)
          )
            return show(kept);
          throw error;
        }
        const { value, etag } = answer;
        // iOS answers a small file's 304 from its own cache, as a 200 with the same ETag.
        const same = load().find((each) => here(each) && each.etag === etag);
        if (same && intact(same)) return show(same);

        const fresh = {
          id: newFileRequestId(),
          scope,
          name: safeCachedFileName(path),
          bytes: value.byteLength,
        };
        // The server has replaced it, so it may go to make room.
        waiting?.release();
        try {
          await write(fresh.id, fresh.name, value);
        } catch (error) {
          check();
          // The disk may be full of kept pictures. The one this replaces goes even while a screen shows it.
          const replaced = (each: Kept) => here(each) && latest.get(key) === own;
          if (!remove((each) => replaced(each) || unheld(each))) throw error;
          await write(fresh.id, fresh.name, value);
        }
        try {
          check();
        } catch (error) {
          erase(folderOf(fresh.id));
          throw error;
        }
        const shown = hold(fresh);
        // Without an ETag it can't be checked again, so it goes when the screen does.
        if (etag !== null && latest.get(key) === own) {
          const last = load().filter(here);
          entries = load().filter((each) => !here(each));
          entries.push({
            ...fresh,
            path,
            etag,
            objectId: request.expectedObjectId,
            usedAt: now(),
          });
          save();
          // A screen still showing the last version keeps its file until it closes.
          for (const each of last) if (unheld(each)) erase(folderOf(each.id));
          trim();
        }
        return shown;
      } finally {
        waiting?.release();
      }
    },
    /** Deletes one workspace's pictures. */
    drop: (scope: string) => removeScopes((each) => each === scope),
    /** Deletes every picture but those of `scopes`. */
    keep: (scopes: ReadonlySet<string>) => removeScopes((each) => !scopes.has(each)),
    /** Deletes every picture. */
    clear() {
      epoch += 1;
      entries = [];
      save();
      erase(root());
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
  /** With `objectId`, only while that object is at `path`. */
  picture(path: string, objectId?: string): Promise<string>;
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
    picture(path, objectId) {
      const key = JSON.stringify([path, objectId]);
      const kept = pictures.get(key);
      if (kept) return kept;
      const loading = picturesTurn(async () => {
        signal.throwIfAborted();
        const opened = await files.open(signIn, workspace, path, {
          signal,
          maxBytes: MAX_WORKSPACE_UPLOAD_BYTES,
          expectedObjectId: objectId,
        });
        if (signal.aborted) {
          opened.release();
          throw signal.reason;
        }
        releases.push(opened.release);
        return opened.uri;
      });
      pictures.set(key, loading);
      loading.catch(() => {
        if (pictures.get(key) === loading) pictures.delete(key);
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
