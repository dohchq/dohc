import { isSafeRasterImage } from "./rasterImage";
import type { WorkspaceData } from "../server/workspaceData";
import type { WorkspaceFile } from "../server/workspaceReads";
import { views } from "../server/workspaceData";
import { resolvePageLink } from "./pageLinks";

/**
 * Images one page shows at most, by count and by their bytes together. Past either, an image shows its alt text. Each
 * file is at most 10 MiB already, the workspace's own limit for a binary file.
 */
export const PAGE_IMAGES = 200;
export const PAGE_IMAGE_BYTES = 128 * 1024 * 1024;

const TYPES = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
]);
const typeOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.includes(".")
    ? TYPES.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase())
    : undefined;
};

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1).toLowerCase();
const decodedName = (src: string) => {
  const target = src.trim().replace(/[?#].*/s, "");
  try {
    return nameOf(decodeURIComponent(target));
  } catch {
    return nameOf(target);
  }
};

/**
 * The workspace file an image in the page at `pagePath` shows, as a link resolves (`resolvePageLink`): a PNG, JPEG,
 * GIF, or WebP file the workspace lists, named as written up to case. A link may leave out a Page's extension; an
 * image may not, as on the desktop. A web address, any other scheme, or another kind of file shows nothing.
 */
export function resolvePageImage(
  src: string,
  pagePath: string,
  files: readonly WorkspaceFile[] | null,
): string | null {
  const link = resolvePageLink(src, pagePath, files, true);
  return link?.kind === "file" && typeOf(link.path) && nameOf(link.path) === decodedName(src)
    ? link.path
    : null;
}

/** An image's type and bytes for the page, or null for one it can't show. */
export type PageImageReply = {
  readonly token: string;
  readonly src: string;
} & ({ readonly type: string; readonly base64: string } | { readonly base64: null });

/** The byte length a padded base64 string decodes to, as `binaryFiles.ts` counts it (that module loads Expo's). */
const decodedBytes = (base64: string) =>
  (base64.length / 4) * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);

/**
 * Loads the images one page asks for, while its screen shows one workspace. The page asks with its token; a reply
 * reaches only the web view that asked (`reply` checks), and none once the store or sign-in has gone or `close` ran.
 * `read` gives a workspace file's bytes as base64 (`createPictureCache`, which queues, aborts and removes its files).
 */
export function createPageImages(input: {
  readonly path: string;
  readonly data: Pick<WorkspaceData, "isOpen" | "state" | "refresh">;
  readonly isCurrent: () => boolean;
  readonly read: (path: string) => Promise<string>;
  readonly reply: (mount: number, message: PageImageReply) => void;
}) {
  let closed = false;
  let shown = { mount: -1, count: 0, bytes: 0 };
  let filesRead: Promise<void> | null = null;
  const live = () => !closed && input.isCurrent() && input.data.isOpen();
  const find = (src: string) =>
    resolvePageImage(src, input.path, input.data.state(views.files).value);

  const resolve = async (src: string) => {
    const files = input.data.state(views.files);
    if (find(src) || (files.value !== null && !files.stale)) return find(src);
    filesRead ??= input.data.refresh(views.files).catch(() => undefined);
    await filesRead;
    return find(src);
  };

  const load = async (mount: number, src: string) => {
    const path = await resolve(src);
    const type = path && typeOf(path);
    if (!path || !type || !live() || shown.bytes >= PAGE_IMAGE_BYTES) return null;
    const base64 = await input.read(path);
    const head = Uint8Array.from(atob(base64.slice(0, 24)), (char) => char.charCodeAt(0));
    if (!isSafeRasterImage(type, head) || shown.mount !== mount) return null;
    const bytes = decodedBytes(base64);
    if (shown.bytes + bytes > PAGE_IMAGE_BYTES) return null;
    shown.bytes += bytes;
    return { type, base64 };
  };

  return {
    /** The page in web view `mount` asks for the image `src`. */
    ask(mount: number, token: string, src: string) {
      if (shown.mount !== mount) shown = { mount, count: 0, bytes: 0 };
      shown.count += 1;
      const loaded = shown.count > PAGE_IMAGES ? Promise.resolve(null) : load(mount, src);
      void loaded
        .catch(() => null)
        .then((image) => {
          if (live())
            input.reply(mount, image ? { token, src, ...image } : { token, src, base64: null });
        });
    },
    close() {
      closed = true;
    },
  };
}
