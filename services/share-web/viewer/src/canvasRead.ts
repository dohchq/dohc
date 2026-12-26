import { BrowserCanvases } from "@dohc/workspace-contracts/canvas-view";
import { isCanvasFile, marker } from "@dohc/workspace-contracts/canvas";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchShareWeb } from "./apiVersion";
import type { FileAccumulator } from "./model";
import { accountUser, namedRequest } from "./namedRecipient";
import { RETRY_BUDGET_MS, RETRY_INITIAL_MS, RETRY_MAX_MS } from "./retry";
import {
  EpochFloorChangedError,
  loadLog,
  MAX_LOG_PAGES,
  VersionMismatchError,
  versionMismatch,
  VIEW_LOG_HOLD_MS,
  waitForRetry,
} from "./viewFiles";

class CanvasRefusedError extends Error {}
class TooManyCanvasesError extends Error {}

// A read costs the server every layout in the home, so a busy agent's writes share one.
const READ_EVERY_MS = 1_000;
// Any other file may be a list, an app or missing work this canvas names, which only a read can tell.
const ELSEWHERE_EVERY_MS = 30_000;

/** One canvas of a home this account owns: its layout, the home's other canvases and where each widget opens. */
export async function readCanvas(
  accountId: string,
  workspaceId: string,
  canvasId: string | null,
  signal: AbortSignal,
): Promise<BrowserCanvases> {
  const response = await fetchShareWeb("/api/named/canvases", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(RETRY_BUDGET_MS)]),
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ workspaceId, ...(canvasId ? { canvasId } : {}) }),
  });
  if (response.ok) {
    const answer = BrowserCanvases.parse(await response.json());
    if (answer.workspaceId !== workspaceId) throw Error("Unavailable");
    // Another account may have signed in since, and may own this home itself.
    if (answer.userId !== accountId) throw new CanvasRefusedError();
    return answer;
  }
  if ([401, 403, 404].includes(response.status)) throw new CanvasRefusedError();
  if (response.status === 413) {
    // The server names the limit and how far past it this home is.
    const { error } = (await response.json().catch(() => ({}))) as { error?: unknown };
    throw new TooManyCanvasesError(typeof error === "string" ? error : "");
  }
  throw (await versionMismatch(response)) ?? Error("Unavailable");
}

export type CanvasView =
  | { status: "loading" }
  /** The server gave no canvas, and the browser is asking who is signed in. */
  | { status: "checking" }
  /** `behind` while reads fail, so what shows may be out of date. */
  | { status: "ready"; answer: BrowserCanvases; behind: boolean; resetting?: boolean }
  | { status: "other-account"; name: string }
  | { status: "too-many"; limit: string }
  | { status: "refused" | "failed" | "version-mismatch" };

/** The files an answer shows, which the log then moves on. */
function shownFiles({ canvas }: BrowserCanvases): FileAccumulator {
  const files: FileAccumulator = new Map();
  if (!canvas) return files;
  const path = marker(canvas.layout.id);
  files.set(path, {
    path,
    objectId: canvas.objectId,
    blobSha256: canvas.revision,
    contentKind: "text",
  });
  for (const to of Object.values(canvas.references))
    if (to.kind === "file")
      files.set(to.path, {
        path: to.path,
        objectId: to.objectId,
        blobSha256: to.blobSha256,
        contentKind: to.contentKind,
      });
  return files;
}

/** Whether the log moved a file this canvas shows, some canvas's layout, or only something else. */
function moved(answer: BrowserCanvases, files: FileAccumulator): "shown" | "elsewhere" | null {
  const before = shownFiles(answer);
  const differs = (path: string) => {
    const was = before.get(path),
      now = files.get(path);
    return was?.blobSha256 !== now?.blobSha256 || was?.objectId !== now?.objectId;
  };
  const paths = [...new Set([...before.keys(), ...files.keys()])].filter(differs);
  if (paths.some((path) => before.has(path) || (isCanvasFile(path) && path.endsWith(".json"))))
    return "shown";
  return paths.length ? "elsewhere" : null;
}

/**
 * Reads one canvas and keeps it current: it follows the home's log from the answer's own cursor and reads the
 * canvas again when a file it shows moves, now and then when others do, when the person returns to the tab and when `recheck` asks.
 * A hidden tab asks for nothing. A canvas opened before in this tab paints from memory first.
 */
export function useCanvas(
  workspaceId: string,
  canvasId: string | null,
  accountId: string,
  onSignedOut: () => void,
) {
  const [view, setView] = useState<CanvasView>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;
  const opened = useRef(new Map<string, BrowserCanvases>());
  // Set as each reply arrives. A render can skip a view that another replaced at once.
  const accountKnown = useRef(true);
  const wake = useRef<(() => void) | null>(null);
  // Either the log or a page's linked-file list may see a restore first.
  // Keep the layout mounted for live editors and unsaved list rows.
  const invalidatePreviews = useCallback(() => {
    opened.current.clear();
    setView((old) => (old.status === "ready" ? { ...old, resetting: true } : old));
  }, []);
  const waiting = useRef<Array<(answer: BrowserCanvases | null) => void>>([]),
    reading = useRef(false);
  useEffect(() => {
    const controller = new AbortController(),
      { signal } = controller;
    let answer = canvasId ? opened.current.get(canvasId) : undefined;
    const arrived = (now: BrowserCanvases | null) => {
      for (const done of waiting.current.splice(0)) done(now);
    };
    setView(answer ? { status: "ready", answer, behind: false } : { status: "loading" });
    let onlyChecked = false;
    // A canvas that can't show may only mean the account signed out, or that another one signed in.
    const checked = async (mine: CanvasView, asking: AbortSignal): Promise<boolean> => {
      try {
        const user = accountUser(await namedRequest("/api/account/session", asking));
        if (asking.aborted) return false;
        if (user === null) signedOut.current();
        else {
          accountKnown.current = onlyChecked = user.id === accountId;
          setView(accountKnown.current ? mine : { status: "other-account", name: user.name });
        }
        return true;
      } catch {
        return false;
      }
    };
    void (async () => {
      let delay = RETRY_INITIAL_MS,
        stale = true,
        elsewhere = false,
        readAt = 0,
        // With no canvas asked for, the first answer picks one, and later reads stay on it.
        current = canvasId;
      while (!signal.aborted) {
        const step = new AbortController(),
          stepSignal = AbortSignal.any([signal, step.signal]);
        const stop = () => {
          stale = true;
          step.abort();
        };
        wake.current = stop;
        try {
          // Coming back to the tab wakes this and reads again.
          if (answer && document.visibilityState === "hidden")
            await new Promise((_, reject) =>
              stepSignal.addEventListener("abort", reject, { once: true }),
            );
          if (stale || !answer) {
            reading.current = true;
            readAt = Date.now();
            answer = await readCanvas(accountId, workspaceId, current, stepSignal);
            stepSignal.throwIfAborted();
            accountKnown.current = true;
            stale = elsewhere = false;
            // A restore replaces the home, including canvases we might reopen from memory.
            const remembered = opened.current.values().next().value;
            if (remembered && remembered.epochLogFloor !== answer.epochLogFloor)
              opened.current.clear();
            if (answer.canvas) {
              current = answer.canvas.layout.id;
              opened.current.set(current, answer);
            } else if (current) opened.current.delete(current);
            setView({ status: "ready", answer, behind: false });
            reading.current = false;
            arrived(answer);
            // The tab may have been hidden all along.
            if (document.visibilityState === "hidden") continue;
          }
          const started = Date.now();
          const log = await loadLog(
            `owner.${workspaceId}`,
            answer.cursor,
            shownFiles(answer),
            MAX_LOG_PAGES,
            stepSignal,
            answer.epochLogFloor,
            VIEW_LOG_HOLD_MS,
          );
          delay = RETRY_INITIAL_MS;
          const change = moved(answer, log.fileAccumulator);
          elsewhere ||= change === "elsewhere";
          stale ||= change === "shown" || (elsewhere && Date.now() - readAt >= ELSEWHERE_EVERY_MS);
          const quiet = log.nextCursor === answer.cursor,
            elapsed = Date.now() - started;
          answer = { ...answer, cursor: log.nextCursor };
          if (stale)
            await waitForRetry(Math.max(0, readAt + READ_EVERY_MS - Date.now()), stepSignal);
          // A server that answers a held read at once must not be asked in a loop.
          else if (quiet && elapsed < VIEW_LOG_HOLD_MS)
            await waitForRetry(VIEW_LOG_HOLD_MS - elapsed, stepSignal);
        } catch (error) {
          if (signal.aborted) return;
          if (step.signal.aborted) continue;
          stale = true;
          arrived(null);
          if (error instanceof EpochFloorChangedError) {
            if (error.reason === "epoch") invalidatePreviews();
            if (delay === RETRY_INITIAL_MS) {
              delay *= 2;
              continue;
            }
          }
          if (error instanceof VersionMismatchError) return setView({ status: "version-mismatch" });
          const tooMany = error instanceof TooManyCanvasesError;
          if (tooMany || error instanceof CanvasRefusedError) {
            // Neither reply says it is for this account. Nothing of theirs may show from here,
            // however asking who is signed in goes.
            accountKnown.current = false;
            opened.current.clear();
            answer = undefined;
            setView({ status: "checking" });
            const mine: CanvasView = tooMany
              ? { status: "too-many", limit: error.message }
              : { status: "refused" };
            if (await checked(mine, stepSignal)) return;
          }
          if (signal.aborted) return;
          // The person came back while it asked, and someone else may have signed in meanwhile.
          if (step.signal.aborted) continue;
          if (!answer) return setView({ status: "failed" });
          setView((old) => (old.status === "ready" ? { ...old, behind: true } : old));
          await waitForRetry(delay, stepSignal).catch(() => {});
          delay = Math.min(delay * 2, RETRY_MAX_MS);
        } finally {
          if (!signal.aborted) reading.current = false;
          if (wake.current === stop) wake.current = null;
        }
      }
    })();
    // Leaving the tab ends the read it holds, and coming back starts a new one.
    const woken = () => {
      if (wake.current) return wake.current();
      if (document.visibilityState === "hidden") return;
      // The page had stopped asking. An account it only checked may have changed since.
      if (onlyChecked) accountKnown.current = false;
      setAttempt((value) => value + 1);
    };
    document.addEventListener("visibilitychange", woken);
    window.addEventListener("online", woken);
    return () => {
      controller.abort();
      arrived(null);
      reading.current = false;
      document.removeEventListener("visibilitychange", woken);
      window.removeEventListener("online", woken);
    };
  }, [workspaceId, canvasId, accountId, attempt, invalidatePreviews]);
  return {
    view,
    /** False from a refusal until this account is known to be signed in again. */
    accountKnown: accountKnown.current,
    recheck: useCallback(() => wake.current?.(), []),
    restored: useCallback(() => {
      invalidatePreviews();
      wake.current?.();
    }, [invalidatePreviews]),
    /** The next answer, or null when the read fails. Widgets that ask together share one read. */
    latest: useCallback(
      () =>
        new Promise<BrowserCanvases | null>((resolve) => {
          waiting.current.push(resolve);
          if (!reading.current) wake.current?.();
        }),
      [],
    ),
    retry: useCallback(() => setAttempt((value) => value + 1), []),
  };
}
