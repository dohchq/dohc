import {
  APP_BACKEND_UPLOAD_BYTES,
  appBackendFileSignatureMatches,
} from "@dohc/security-contract/app-backend";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import { workspaceNameError } from "@dohc/workspace-contracts/workspace-paths";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { Directory, File, FileMode, Paths } from "expo-file-system";
import type { Account, AccountState } from "./account";
import { segment } from "./api";
import type { ServerClient } from "./client";
import { newFileRequestId } from "./fileWrites";

export const MAX_WORKSPACE_UPLOAD_BYTES = MAX_VERSIONED_BINARY_FILE_BYTES;
export const MAX_ATTACHMENT_UPLOAD_BYTES = APP_BACKEND_UPLOAD_BYTES;
/** The largest workspace file the server sends, read whole for its preview. */
export const MAX_WORKSPACE_DOWNLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
export const BINARY_CACHE_DIR = "dohc-files";

const IMAGE_EXTS = new Set("png jpg jpeg gif webp heic heif bmp avif".split(" "));
const NON_TEXT_EXTS = new Set("html htm xhtml svg svgz pdf".split(" "));
const TEXT_EXTS = new Set(
  "txt csv tsv json yaml yml xml log ini toml sh js ts tsx jsx css py rs go java c h cpp sql md markdown".split(
    " ",
  ),
);
const RESERVED_UPLOAD_NAMES = new Set(
  "collection.yaml dataset.json schema.sql operations.js automations.yaml".split(" "),
);
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const BINARY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u;

export type FilePreview =
  | { readonly kind: "image" }
  | { readonly kind: "pdf" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "csv"; readonly text: string; readonly delimiter: "," | "\t" }
  | { readonly kind: "other"; readonly reason?: "too-large" };

export const isPdfMagic = (b: Uint8Array): boolean =>
  b.byteLength >= 5 && appBackendFileSignatureMatches("application/pdf", b);

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
};

/** `bytes` may be only the first ones of a file of `size` past the text preview's limit. */
export function classifyFilePreview(
  name: string,
  bytes: Uint8Array,
  size = bytes.byteLength,
): FilePreview {
  const ext = extensionOf(name);
  if (IMAGE_EXTS.has(ext)) return { kind: "image" };
  if (ext === "pdf") return isPdfMagic(bytes) ? { kind: "pdf" } : { kind: "other" };
  if (NON_TEXT_EXTS.has(ext)) return { kind: "other" };
  if (size > MAX_TEXT_PREVIEW_BYTES)
    return TEXT_EXTS.has(ext) ? { kind: "other", reason: "too-large" } : { kind: "other" };
  if (bytes.includes(0)) return { kind: "other" };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (BINARY_CONTROL_RE.test(text)) return { kind: "other" };
    if (ext === "csv" || ext === "tsv")
      return { kind: "csv", text, delimiter: ext === "tsv" ? "\t" : "," };
    if (TEXT_EXTS.has(ext) || text.length > 0) return { kind: "text", text };
  } catch {}
  return { kind: "other" };
}

/** Bytes in hand as base64. A picked file reads as base64 natively instead; see `pickDocument`. */
export function encodeBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += 0x8000)
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  return btoa(chunks.join(""));
}

export function safeUploadContentType(mimeType: string | undefined, bytes: Uint8Array): string {
  const raw = mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!raw || raw.length > 127 || !MIME_RE.test(raw)) return "application/octet-stream";
  return appBackendFileSignatureMatches(raw, bytes) ? raw : "application/octet-stream";
}

export function sanitizeUploadFileName(rawName: string): string | null {
  const base = rawName.split(/[\\/]/u).at(-1)?.trim() ?? "";
  const lower = base.toLowerCase();
  if (
    !base ||
    base.startsWith(".") ||
    base.length > 255 ||
    workspaceNameError(base, "win32") !== null ||
    /\.(md|markdown|excalidraw)$/i.test(lower) ||
    RESERVED_UPLOAD_NAMES.has(lower)
  )
    return null;
  return base;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export const cacheDirectory = () => new Directory(Paths.cache, BINARY_CACHE_DIR);
let cacheGeneration = 0;

export function clearBinaryFileCache(): void {
  cacheGeneration += 1;
  try {
    const dir = cacheDirectory();
    if (dir.exists) dir.delete();
  } catch {}
}

export function clearBinaryCacheOnSignInChange(
  account: Pick<Account, "state" | "subscribe">,
  clear: () => void = clearBinaryFileCache,
): () => void {
  const key = (s: AccountState) =>
    s.status === "signed-in" ? `${s.signIn.origin}\0${s.signIn.userId}` : null;
  let last = key(account.state());
  return account.subscribe(() => {
    const next = key(account.state());
    if (next !== last) {
      last = next;
      clear();
    }
  });
}

const SAFE_CACHE_CHAR_RE = /[\u0000-\u001f\u007f<>:"/\\|?*]/gu;
const MAX_CACHED_FILE_NAME_BYTES = 180;

function truncateUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

/** Safe cache basename so external viewers see the file's real name (e.g. `brochure.pdf`) inside its own UUID folder. */
export function safeCachedFileName(rawName: string): string {
  const base = (rawName.split(/[\\/]/u).at(-1)?.trim() ?? "")
    .replace(SAFE_CACHE_CHAR_RE, "_")
    .replace(/^\.+/u, "")
    .trim();
  const ext = extensionOf(base);
  const safeExt = /^[a-z0-9]{1,10}$/.test(ext) ? ext : "";
  const stemBudget = MAX_CACHED_FILE_NAME_BYTES - (safeExt ? safeExt.length + 1 : 0);
  const stem = truncateUtf8(safeExt ? base.slice(0, -(safeExt.length + 1)) : base, stemBudget)
    .replace(/\.+$/u, "")
    .trim();
  const candidate = stem ? (safeExt ? `${stem}.${safeExt}` : stem) : "";
  if (candidate && workspaceNameError(candidate, "win32") === null) return candidate;
  return safeExt ? `file.${safeExt}` : "file";
}

/** A new file in its own cache folder, and whether the cache was cleared since. */
function cacheSlot(name: string) {
  const gen = cacheGeneration;
  const dir = cacheDirectory();
  dir.create({ idempotent: true, intermediates: true });
  const slot = new Directory(dir, newFileRequestId());
  slot.create({ idempotent: true, intermediates: true });
  const file = new File(slot, safeCachedFileName(name));
  const remove = () => {
    try {
      if (slot.exists) slot.delete();
      else if (file.exists) file.delete();
    } catch {}
  };
  return { file, remove, cleared: () => cacheGeneration !== gen };
}

export async function writeCachedBinary(
  name: string,
  bytes: Uint8Array,
): Promise<{ readonly uri: string; readonly file: File; remove(): void } | null> {
  const { file, remove, cleared } = cacheSlot(name);
  try {
    await file.write(bytes);
  } catch (error) {
    remove();
    throw error;
  }
  if (cleared()) {
    remove();
    return null;
  }
  return { uri: file.uri, file, remove };
}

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

export function createPictureCache(client: ServerClient, workspaceId: string): PictureCache {
  const controller = new AbortController();
  const pictures = new Map<string, Promise<string>>();
  const removers: (() => void)[] = [];
  return {
    picture(path) {
      const kept = pictures.get(path);
      if (kept) return kept;
      const loading = picturesTurn(async () => {
        controller.signal.throwIfAborted();
        const bytes = await client.bytes(
          "GET",
          `/sync/${segment(workspaceId)}/ops/fileBytes?path=${encodeURIComponent(path)}`,
          undefined,
          { signal: controller.signal, timeoutMs: 60_000, maxBytes: MAX_WORKSPACE_UPLOAD_BYTES },
        );
        const cached = await writeCachedBinary(path, bytes);
        if (!cached) throw new Error("The file cache was cleared.");
        if (controller.signal.aborted) {
          cached.remove();
          throw controller.signal.reason;
        }
        removers.push(cached.remove);
        return cached.uri;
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
      for (const remove of removers.splice(0)) remove();
    },
  };
}

export const downloadWorkspaceFile = (
  client: ServerClient,
  workspaceId: string,
  path: string,
  signal?: AbortSignal,
  expectedObjectId?: string,
) =>
  client.bytes(
    "GET",
    `/sync/${segment(workspaceId)}/ops/fileBytes?path=${encodeURIComponent(path)}` +
      (expectedObjectId === undefined
        ? ""
        : `&expectedObjectId=${encodeURIComponent(expectedObjectId)}`),
    undefined,
    { signal, timeoutMs: 60_000, maxBytes: MAX_WORKSPACE_DOWNLOAD_BYTES },
  );

/**
 * A Collection file written to the cache as it arrives, so it is never whole in JS, and its preview read from its
 * first bytes alone unless it is small enough to show as text. Null once the cache was cleared.
 */
export async function downloadCollectionAttachment(
  client: ServerClient,
  workspaceId: string,
  input: {
    readonly datasetId: string;
    readonly tableId: string;
    readonly recordId: string | number;
    readonly fieldId: string;
    readonly fileId: string;
  },
  name: string,
  signal?: AbortSignal,
) {
  const { file, remove, cleared } = cacheSlot(name);
  let size = 0,
    preview: FilePreview;
  try {
    file.create();
    const writing = file.open(FileMode.WriteOnly);
    try {
      await client.bytes(
        "POST",
        `/sync/${segment(workspaceId)}/ops/collectionAttachmentRead`,
        input,
        {
          signal,
          timeoutMs: 60_000,
          maxBytes: MAX_ATTACHMENT_UPLOAD_BYTES,
          onChunk: async (chunk) => {
            await writing.writeBytes(chunk);
            size += chunk.byteLength;
          },
        },
      );
    } finally {
      writing.close();
    }
    const reading = file.open(FileMode.ReadOnly);
    try {
      const head = await reading.readBytes(size > MAX_TEXT_PREVIEW_BYTES ? SIGNATURE_BYTES : size);
      preview = classifyFilePreview(name, head, size);
    } finally {
      reading.close();
    }
  } catch (error) {
    remove();
    throw error;
  }
  if (cleared()) {
    remove();
    return null;
  }
  return { uri: file.uri, file, remove, size, preview };
}

export type PickedDocument =
  | {
      readonly ok: true;
      readonly name: string;
      readonly mimeType: string;
      /** The file's bytes as base64, kept by the caller so Try again sends the same bytes. */
      readonly bytesBase64: string;
    }
  | {
      readonly ok: false;
      readonly reason: "too-large";
      readonly name: string;
      readonly size: number;
    }
  | { readonly ok: false; readonly reason: "canceled" | "empty" | "unreadable" };

/** Enough leading bytes for every signature `appBackendFileSignatureMatches` checks. */
const SIGNATURE_BYTES = 16;

/** The byte length a padded base64 string decodes to. */
export const base64ByteLength = (base64: string): number =>
  (base64.length / 4) * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);

/** A file picked to attach in a Collection, left in the picker's copy for the upload to send from disk. */
export type PickedAttachment =
  | {
      readonly ok: true;
      readonly name: string;
      readonly mimeType: string;
      /** The caller deletes it once the upload is done with it. */
      readonly file: File;
      readonly size: number;
    }
  | Exclude<PickedDocument, { readonly ok: true }>;

/** Only the first bytes are read, to decide the content type. */
export async function pickAttachment(maxBytes: number): Promise<PickedAttachment> {
  let temp: File | null = null;
  try {
    const result = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (result.canceled || !result.assets?.[0]) return { ok: false, reason: "canceled" };
    const asset = result.assets[0];
    const name = asset.name || "file";
    temp = new File(asset.uri);
    const size = temp.size ?? 0;
    if (size === 0) return { ok: false, reason: "empty" };
    if (size > maxBytes) return { ok: false, reason: "too-large", name, size };
    const handle = temp.open(FileMode.ReadOnly);
    let header: Uint8Array;
    try {
      header = await handle.readBytes(SIGNATURE_BYTES);
    } finally {
      handle.close();
    }
    const picked = {
      ok: true as const,
      name,
      mimeType: safeUploadContentType(asset.mimeType, header),
      file: temp,
      size,
    };
    temp = null;
    return picked;
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    try {
      if (temp?.exists) temp.delete();
    } catch {}
  }
}

/** A workspace upload's file as base64, the native side encoding it so it never passes through a JS-thread loop. */
export async function pickDocument(maxBytes: number): Promise<PickedDocument> {
  const picked = await pickAttachment(maxBytes);
  if (!picked.ok) return picked;
  try {
    const bytesBase64 = await picked.file.base64();
    const size = base64ByteLength(bytesBase64);
    if (size === 0) return { ok: false, reason: "empty" };
    if (size > maxBytes) return { ok: false, reason: "too-large", name: picked.name, size };
    return { ok: true, name: picked.name, mimeType: picked.mimeType, bytesBase64 };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    try {
      if (picked.file.exists) picked.file.delete();
    } catch {}
  }
}

/** A file picked to add to a message, still in the picker's copy. */
export interface PickedChatFile {
  readonly name: string;
  readonly uri: string;
  readonly size: number | null;
  readonly picture: boolean;
}

const PICKS = 10;

/** Photos and videos from the system's photo picker. A picture iOS keeps as HEIC comes as a JPEG, which every reader draws. */
export async function pickChatMedia(): Promise<readonly PickedChatFile[]> {
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images", "videos"],
    allowsMultipleSelection: true,
    selectionLimit: PICKS,
    preferredAssetRepresentationMode:
      ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
  });
  if (result.canceled) return [];
  return result.assets.map((asset) => {
    const picture = asset.type !== "video";
    const ext = extensionOf(asset.uri) || (picture ? "jpg" : "mp4");
    return {
      name:
        asset.fileName ||
        `${picture ? "image" : "video"}-${newFileRequestId().slice(0, 12)}.${ext}`,
      uri: asset.uri,
      size: typeof asset.fileSize === "number" ? asset.fileSize : null,
      picture,
    };
  });
}

/** Files from the system's document picker. */
export async function pickChatDocuments(): Promise<readonly PickedChatFile[]> {
  const result = await DocumentPicker.getDocumentAsync({
    copyToCacheDirectory: true,
    multiple: true,
  });
  if (result.canceled) return [];
  return result.assets.map((asset) => ({
    name: asset.name || "file",
    uri: asset.uri,
    size: typeof asset.size === "number" ? asset.size : null,
    picture: IMAGE_EXTS.has(extensionOf(asset.name ?? "")),
  }));
}
