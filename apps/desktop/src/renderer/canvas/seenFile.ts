import { useEffect, useEffectEvent, useRef, type RefObject } from "react";
import { SKETCH_SAVE_DELAY_MS } from "@dohc/workspace-contracts/save-state";
import type * as Y from "yjs";
import { MAX_FILE_TOKENS } from "../../ipc/bridgeConstants";
import { bridge } from "../bridge";
import { ENGINE_SOURCED_ORIGIN } from "../collab/engineYDocProvider";
import { hash, RUN_MS, useSeenWidget, type SeenCanvas } from "./seen";

const RETRY_MS = 2_000;

/** On return or a named save, compare previously visible pages against this home's
 * current listing. A hint never writes a widget fingerprint or marks it read.
 * The widget checks its actual reference again when the person opens it. */
export async function compareClosedPages(
  workspaceId: string,
  files: readonly { kind: string; path: string }[],
  canvases: readonly { seen: SeenCanvas; cards: Parameters<SeenCanvas["closedPages"]>[0] }[],
  signal: AbortSignal,
  named = false,
) {
  const changed = named ? new Set(files.map(({ path }) => hash(path))) : undefined;
  const wanted = new Map<string, ((token: string) => void)[]>();
  for (const { seen, cards } of canvases)
    for (const { path, compare } of seen.closedPages(cards, changed)) {
      const checks = wanted.get(path) ?? [];
      checks.push(compare);
      wanted.set(path, checks);
    }
  if (!wanted.size) return;
  const pages = files.filter((file) => file.kind === "file" && wanted.has(hash(file.path)));
  for (let start = 0; start < pages.length && !signal.aborted; start += MAX_FILE_TOKENS) {
    const paths = pages.slice(start, start + MAX_FILE_TOKENS).map((file) => file.path);
    const answer = await bridge()
      .fileTokens({ workspaceId, paths })
      .catch(() => null);
    if (!answer) continue;
    const { tokens } = answer;
    if (signal.aborted) return;
    paths.forEach((path, i) => {
      const token = tokens[i];
      if (token && token !== "gone") for (const check of wanted.get(hash(path))!) check(token);
    });
  }
}

/** Compares the file a widget shows with what it showed last. `revision` moves when the file may have changed. */
export function useSeenFile(workspaceId: string, path: string | null, revision: unknown): void {
  const seen = useSeenWidget();
  // Until the first token comes, whether the file on disk was all that could have changed it.
  const opened = useRef<{ seen: unknown; path: string; first: boolean }>(null);
  useEffect(() => {
    if (!seen || path === null) return;
    if (opened.current?.seen !== seen || opened.current.path !== path)
      opened.current = { seen, path, first: !seen.typed() };
    const since = opened.current;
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
          if (!token) return failed();
          seen.file(token, since.first);
          since.first = false;
        }, failed);
    };
    check(true);
    return () => {
      current = false;
      clearTimeout(retry);
    };
  }, [seen, workspaceId, path, revision]);
}

/**
 * Compares a Collection of files by its rules and each of its records. An edit made in the widget
 * names the file it changed with `seenRecord`.
 */
export function SeenFolder(props: {
  workspaceId: string;
  schemaPath: string;
  files: readonly { path: string }[];
  revision: unknown;
}): null {
  const { workspaceId, schemaPath, files, revision } = props;
  const seen = useSeenWidget();
  useEffect(() => {
    if (!seen) return;
    const folder = schemaPath.slice(0, schemaPath.lastIndexOf("/") + 1);
    const isRecord = (path: string) =>
      path.startsWith(folder) && /\.md$/i.test(path) && !path.includes("/", folder.length);
    const paths = [schemaPath, ...files.map((file) => file.path).filter(isRecord)];
    let current = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const check = async (again: boolean) => {
      const items: Record<string, string | null> = {};
      try {
        for (let at = 0; at < paths.length && current; at += MAX_FILE_TOKENS) {
          const some = paths.slice(at, at + MAX_FILE_TOKENS);
          const { tokens } = await bridge().fileTokens({ workspaceId, paths: some });
          // A file that can't be read is asked for once more. Then the rest is compared without it.
          if (again && tokens.includes(null)) throw new Error("A file could not be read.");
          some.forEach((path, index) => {
            const token = tokens[index]!;
            if (token !== "gone") items[seenRecord(path)] = token && hash(token);
          });
        }
      } catch {
        if (current && again) retry = setTimeout(() => void check(false), RETRY_MS);
        return;
      }
      if (current) seen.items("records", items);
    };
    void check(true);
    return () => {
      current = false;
      clearTimeout(retry);
    };
  }, [seen, workspaceId, schemaPath, files, revision]);
  return null;
}
export const seenRecord = hash;

/**
 * A widget's source is missing, which it says in place of its content. A source that is being moved
 * or is still loading can be missing for a moment, so only one that stays missing is news.
 */
export function SeenGone(): null {
  const seen = useSeenWidget();
  useEffect(() => {
    if (!seen) return;
    const timer = setTimeout(() => seen.gone(), RUN_MS);
    return () => clearTimeout(timer);
  }, [seen]);
  return null;
}

const notes = new Set<{ workspaceId: string; leave: () => Promise<void> }>();

/**
 * Before the version changes, once edits are saved: notes typed in just now read their files a last
 * time. After it, the same path is the other version's file.
 */
export async function leaveSeenNotes(workspaceId: string): Promise<void> {
  const here = [...notes].filter((note) => note.workspaceId === workspaceId);
  await Promise.all(here.map((note) => note.leave()));
}

/**
 * Reports the edits a live document takes. One from the engine was made outside this window. Any
 * other was made here, in this widget unless the person is working in another one.
 */
export function useSeenDoc(
  doc: Y.Doc | null,
  workspaceId: string,
  path: string,
  savingSketch = false,
): void {
  const seen = useSeenWidget();
  const stillSaving = useEffectEvent(() => savingSketch);
  useEffect(() => {
    if (!seen || !doc) return;
    const stop = seen.editing();
    const meta = doc.getMap("meta");
    let open = true;
    let editedHere = seen.typed();
    const waitingForSketch = () => editedHere && stillSaving();
    const onTransaction = (transaction: Y.Transaction) => {
      // What the engine notes about the file is not part of what it shows.
      const shown = [...transaction.changedParentTypes.keys()].some(
        (type) => type._item === null && type !== (meta as unknown),
      );
      if (!shown) return;
      const here = open && transaction.origin !== ENGINE_SOURCED_ORIGIN && seen.here();
      editedHere ||= here;
      seen.edited(here);
    };
    doc.on("afterTransaction", onTransaction);
    let ended = false;
    let late: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(late);
      doc.off("afterTransaction", onTransaction);
      doc.off("destroy", saved);
      notes.delete(note);
      stop();
    };
    const read = (last: boolean) =>
      bridge()
        .fileTokens({ workspaceId, paths: [path] })
        .then(({ tokens: [token] }) => {
          if (!ended && (last || !left) && token) seen.file(token);
        })
        .catch(() => {
          // Compared the next time it opens.
        });
    // The document closes once its last edits are saved, or stays open for another page of it.
    const saved = () => {
      if (!ended) void read(false).finally(() => left ?? end());
    };
    let left: Promise<void> | undefined;
    const note = {
      workspaceId,
      leave: () => {
        clearTimeout(late);
        doc.off("destroy", saved);
        // Its file is written a moment after the last edit, which is too late here. When that is
        // refused, the file can be someone else's, so it is compared the next time it opens.
        left ??=
          open && !seen.typed() && !waitingForSketch()
            ? Promise.resolve()
            : bridge()
                .retryEngineYDocSave({ workspaceId, path })
                .then(
                  () => read(true),
                  () => {},
                );
        return open ? left : left.finally(end);
      },
    };
    notes.add(note);
    return () => {
      open = false;
      if (left) return void left.finally(end);
      const sketch = waitingForSketch();
      if (!seen.typed() && !sketch) return end();
      // Another view can keep this document open past the usual two-second wait.
      late = setTimeout(saved, RUN_MS + (sketch ? SKETCH_SAVE_DELAY_MS : 0));
      // Until then it still says what others change, so only this widget's own typing goes quietly.
      seen.leaving(end);
      doc.on("destroy", saved);
    };
  }, [seen, doc, workspaceId, path]);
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
      let path: string;
      try {
        path = src.slice(home.length).split("/").map(decodeURIComponent).join("/");
      } catch {
        // Not a path the app wrote, so no file of this home's.
        return;
      }
      bridge()
        .fileTokens({ workspaceId, paths: [path] })
        .then(
          ({ tokens: [token] }) => {
            if (!current || !token) return;
            // One that failed for now has the file it had. One deleted since it loaded is still on
            // screen.
            if (failed || token !== "gone") seen.picture(path, token);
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
