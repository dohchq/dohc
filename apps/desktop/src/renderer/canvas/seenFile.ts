import { useEffect, type RefObject } from "react";
import type * as Y from "yjs";
import { bridge } from "../bridge";
import { ENGINE_SOURCED_ORIGIN } from "../collab/engineYDocProvider";
import { useSeenWidget } from "./seen";

const RETRY_MS = 2_000;

/** Compares the file a widget shows with what it showed last. `revision` moves when the file may have changed. */
export function useSeenFile(workspaceId: string, path: string, revision: unknown): void {
  const seen = useSeenWidget();
  useEffect(() => {
    if (!seen) return;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let current = true;
    const check = (again: boolean) => {
      const failed = () => {
        if (current && again) retry = setTimeout(check, RETRY_MS, false);
      };
      bridge()
        .fileTokens({ workspaceId, paths: [path] })
        .then(({ tokens: [token] }) => {
          if (!current) return;
          if (token) seen.file(token);
          else failed();
        }, failed);
    };
    check(true);
    return () => {
      current = false;
      clearTimeout(retry);
    };
  }, [seen, workspaceId, path, revision]);
}

/** The same, for a widget whose content is drawn by something that is also used off the canvas. */
export function SeenFile(props: { workspaceId: string; path: string; revision: unknown }): null {
  useSeenFile(props.workspaceId, props.path, props.revision);
  return null;
}

/** A widget's source is missing, which it says in place of its content. */
export function SeenGone(): null {
  const seen = useSeenWidget();
  useEffect(() => seen?.file("gone"), [seen]);
  return null;
}

/**
 * Reports the edits a live document takes. One from the engine was made outside this window. Any
 * other was made here, in this widget unless the person is working in another one.
 */
export function useSeenDoc(doc: Y.Doc | null): void {
  const seen = useSeenWidget();
  useEffect(() => {
    if (!seen || !doc) return;
    const stop = seen.editing();
    const meta = doc.getMap("meta");
    const onTransaction = (transaction: Y.Transaction) => {
      // What the engine notes about the file is not part of what it shows.
      const shown = [...transaction.changedParentTypes.keys()].some(
        (type) => type._item === null && type !== (meta as unknown),
      );
      if (shown) seen.edited(transaction.origin !== ENGINE_SOURCED_ORIGIN && seen.here());
    };
    doc.on("afterTransaction", onTransaction);
    return () => {
      doc.off("afterTransaction", onTransaction);
      stop();
    };
  }, [seen, doc]);
}

/**
 * Compares each picture a note shows with what it showed last. An open note keeps a picture until it
 * is drawn again, so it is compared as it loads or fails, not when its file changes.
 */
export function useSeenPictures(workspaceId: string, note: RefObject<HTMLElement | null>): void {
  const seen = useSeenWidget();
  useEffect(() => {
    if (!seen) return;
    const home = `dohc-file://${workspaceId}/`;
    let current = true;
    const take = (image: EventTarget | null, failed: boolean) => {
      if (!(image instanceof HTMLImageElement) || !note.current?.contains(image)) return;
      const src = image.getAttribute("src");
      if (!src?.startsWith(home)) return;
      const path = src.slice(home.length).split("/").map(decodeURIComponent).join("/");
      if (failed) return seen.picture(path, "gone");
      bridge()
        .fileTokens({ workspaceId, paths: [path] })
        .then(
          ({ tokens: [token] }) => {
            // Deleted since it loaded: the picture is still on screen.
            if (current && token && token !== "gone") seen.picture(path, token);
          },
          () => {
            // Compared the next time it loads.
          },
        );
    };
    const loaded = (event: Event) => take(event.target, event.type === "error");
    // Neither event bubbles, so they are heard on their way down.
    document.addEventListener("load", loaded, true);
    document.addEventListener("error", loaded, true);
    for (const image of note.current?.querySelectorAll("img") ?? [])
      if (image.complete) take(image, image.naturalWidth === 0);
    return () => {
      current = false;
      document.removeEventListener("load", loaded, true);
      document.removeEventListener("error", loaded, true);
    };
  }, [seen, workspaceId, note]);
}
