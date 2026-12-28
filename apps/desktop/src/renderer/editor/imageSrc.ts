import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";

// Resolving a workspace-relative image src → a servable URL, desktop-only.
//
// The canonical image node attr stays the original relative path (e.g.
// `assets/pic.png`, relative to the document) so the markdown round-trips
// losslessly. Only at render time does the desktop editor rewrite that path to
// the privileged `dohc-file://` scheme the main process serves bytes from —
// keeping the ydoc-projection copy (which never paints to a screen) pure.

export type ImageSrcContext = {
  workspaceId: string;
  // The current document's workspace-relative path (e.g. `notes/plan.md`).
  // Relative image srcs resolve against this document's folder.
  docPath: string;
  // Browser-hosted consumers can provide an in-memory asset URL while the
  // desktop app keeps using its privileged dohc-file protocol.
  resolveWorkspaceAssetUrl?: (workspacePath: string) => string | null;
};

// True when `src` is a plain path relative to the document — no URI scheme, not
// protocol-relative, not root-absolute. Anything else (http(s), and defensively
// any leftover scheme) is left untouched so the browser loads it directly.
export function isWorkspaceRelativeSrc(src: string): boolean {
  const trimmed = src.trim();
  if (trimmed.length === 0) return false;
  const compact = trimmed.replace(/[\u0000-\u001F\u007F\s]+/g, "");
  if (/^[a-z][a-z\d+.-]*:/i.test(compact)) return false;
  const forCheck = compact.replace(/\\/g, "/");
  if (forCheck.startsWith("/")) return false;
  return true;
}

// The document's folder as a workspace-relative prefix, with a trailing slash
// (or "" when the document sits at the workspace root). Exported so the
// attachment write path (imagePaste) computes targets against the same notion
// of "the document's folder" the resolver uses.
export function documentDir(docPath: string): string {
  const normalized = docPath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  return lastSlash === -1 ? "" : normalized.slice(0, lastSlash + 1);
}

export function joinWorkspacePath(docPath: string, src: string): string {
  const combined = documentDir(docPath) + src.replace(/\\/g, "/");
  const segments: string[] = [];
  for (const segment of combined.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      const last = segments[segments.length - 1];
      if (segments.length > 0 && last !== "..") {
        segments.pop();
      } else {
        // Underflow: nothing left to pop (or only prior escapes) — keep the
        // `..` so the result is recognizably outside the workspace root.
        segments.push("..");
      }
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

// True when a normalized workspace path escapes the workspace root — i.e. it is
// (or begins with) a leftover `..` segment. Such a path must never be minted
// into a dohc-file:// URL.
function escapesWorkspaceRoot(workspacePath: string): boolean {
  return workspacePath === ".." || workspacePath.startsWith("../");
}

export function assetUrl(workspaceId: string, workspacePath: string, objectId?: string): string {
  const encoded = workspacePath.split("/").map(encodeURIComponent).join("/");
  const url = `dohc-file://${workspaceId}/${encoded}`;
  return objectId === undefined ? url : `${url}?objectId=${encodeURIComponent(objectId)}`;
}

// The resolver's "serve nothing" answer, and the only safe one for a src we
// refuse to serve. Handing the raw relative path back to the browser is not
// containment: the renderer document is itself loaded from a real URL (file://
// in a packaged app, the dev server otherwise), so `../../build/icon.png` would
// resolve against the APP's own page — outside the workspace entirely — and
// Chromium would happily decode it. The node view drops the src attribute for
// this value, so a blocked image issues no request at all.
export const BLOCKED_IMAGE_SRC = "";

// Maps an image node's stored src to the URL the renderer should actually load:
// workspace-relative → dohc-file://…; http(s) is passed through untouched; a
// src that cannot be served safely → BLOCKED_IMAGE_SRC (no request at all).
export function resolveWorkspaceImageSrc(context: ImageSrcContext, src: string): string {
  if (!isWorkspaceRelativeSrc(src)) return src;
  // Decode a Markdown destination once for display. Leave the stored source alone.
  let decoded = src;
  if (src.includes("%")) {
    try {
      decoded = decodeURIComponent(src);
    } catch {
      // A literal percent sign is also valid in a file name.
    }
    if (!isWorkspaceRelativeSrc(decoded)) return BLOCKED_IMAGE_SRC;
  }
  return resolveRelativeImage(context, decoded);
}

function resolveRelativeImage(context: ImageSrcContext, path: string) {
  const workspacePath = joinWorkspacePath(context.docPath, path.trim());
  // Containment: refuse to mint a privileged dohc-file:// URL for a path that
  // normalizes to nothing or climbs out of the workspace root — and refuse to
  // hand the raw path back to the browser either (see BLOCKED_IMAGE_SRC). The
  // escaping link renders as its alt text and reaches nothing. (readOwnedWorkspaceAsset
  // / the dohc-file handler also re-check real-path containment; this is the
  // first, purely-lexical gate.)
  if (workspacePath.length === 0 || escapesWorkspaceRoot(workspacePath)) {
    return BLOCKED_IMAGE_SRC;
  }
  const consumerUrl = context.resolveWorkspaceAssetUrl?.(workspacePath);
  if (consumerUrl) return consumerUrl;
  return assetUrl(context.workspaceId, workspacePath);
}

// A ProseMirror NodeView (registered through the image extension's
// addNodeView — TipTap 3.x ignores editorProps.nodeViews) that renders the
// image node with a render-time-resolved src while leaving the node's attrs —
// the canonical, round-tripped markdown path — untouched.
//
// `getContext` may return null (serialization / non-desktop consumers that have
// no workspace/document context): the src then renders as the raw stored path,
// exactly as the default renderHTML would, so nothing breaks off the desktop.
//
// An image that fails to load, or that the resolver blocks, shows a placeholder
// naming the path as the page writes it, instead of the browser's broken-image
// icon, so the person can see which file to restore or which link to fix.
export function makeImageNodeView(
  getContext: () => ImageSrcContext | null,
): (node: ProseMirrorNode) => NodeView {
  return (node) => {
    const dom = document.createElement("span");
    dom.className = "dohc-editor-image";
    const img = document.createElement("img");
    const missing = document.createElement("span");
    missing.className = "dohc-editor-image-missing";
    const reason = document.createElement("span");
    const path = document.createElement("span");
    path.className = "dohc-editor-image-path";
    missing.append(reason, path);
    dom.append(img);

    const show = (why: string | null): void => {
      if (why === null) {
        missing.remove();
        img.hidden = false;
        return;
      }
      reason.textContent = why;
      img.hidden = true;
      dom.append(missing);
    };
    img.addEventListener("load", () => show(null));
    let primary = "";
    let literalPath: (() => string) | undefined;
    img.addEventListener("error", () => {
      const fallback = literalPath?.();
      literalPath = undefined;
      if (fallback && fallback !== primary) img.setAttribute("src", fallback);
      else show("dohc could not load this image");
    });

    const apply = (current: ProseMirrorNode): void => {
      const src = String(current.attrs.src ?? "");
      const context = getContext();
      const resolved = context ? resolveWorkspaceImageSrc(context, src) : src;
      const changed = path.textContent !== src || primary !== resolved;
      path.textContent = src;
      primary = resolved;
      // A blocked (or empty) src means NO src attribute — not `src=""`, which
      // browsers resolve to the page's own URL and re-request. Nothing is
      // fetched; the node's attrs (the canonical markdown path) are untouched,
      // so the escaping link still round-trips losslessly into the .md.
      if (resolved.length === 0) {
        literalPath = undefined;
        img.removeAttribute("src");
        show(
          src.trim().length === 0
            ? "This image has no path"
            : "This image is outside the workspace",
        );
      } else if (changed) {
        // Older pastes used the attachment folder name verbatim, even for
        // names like "My%20Images". Try that spelling only if decoding failed to load.
        literalPath =
          context && src.includes("%") && isWorkspaceRelativeSrc(src)
            ? () => resolveRelativeImage(context, src)
            : undefined;
        img.setAttribute("src", resolved);
        show(null);
      }
      img.setAttribute("alt", String(current.attrs.alt ?? ""));
      const title = current.attrs.title;
      if (typeof title === "string" && title.length > 0) {
        img.setAttribute("title", title);
      } else {
        img.removeAttribute("title");
      }
    };

    apply(node);

    return {
      dom,
      update(updated) {
        if (updated.type.name !== "image") return false;
        apply(updated);
        return true;
      },
      // The DOM is entirely author-managed: we set src/alt/title and the
      // placeholder in `apply`, and the browser mutates the <img> further while
      // decoding. Without this, ProseMirror's DOM observer treats those
      // mutations as user edits and tries to read them back into the atom —
      // which resets the selection or throws (no editor-level error boundary →
      // a white-screen "crash"). The sibling math node view guards the same way.
      ignoreMutation() {
        return true;
      },
    };
  };
}
