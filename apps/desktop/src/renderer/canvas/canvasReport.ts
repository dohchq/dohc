import { useCallback, useContext, useState } from "react";
import { withErrorWords } from "../../ipc/errorWords";
import { basenameOf } from "../path";
import { ShellErrorReporter } from "../shell/useShellError";
import type { Report, Source } from "./types";

/**
 * How a canvas part reports a failure: a toast, and a row in Notices. The
 * toast says what failed, then why, when the error says why in words.
 */
export function useCanvasReport(): Report {
  const errors = useContext(ShellErrorReporter);
  return useCallback<Report>(
    (message, cause, retry, identity, details, action) =>
      errors?.({
        message: cause === undefined ? message : withErrorWords(message, cause),
        cause,
        retry,
        ...(identity ? { identity } : {}),
        ...(details?.length ? { details } : {}),
        ...(action ? { action } : {}),
      }),
    [errors],
  );
}

/** What a widget is called until it reads its own title, and in a failure to add it. */
export const sourceName = (source: Source) =>
  source.kind === "room"
    ? "Room"
    : source.kind === "browser"
      ? (source.title ?? new URL(source.url).host)
      : source.kind === "table" && source.recordId !== undefined
        ? source.name || "Record"
        : (source.kind === "table" && source.name) || basenameOf(source.path);

/**
 * A widget's heading: the title it read, or what it is called until then. A list
 * or app whose name isn't known yet shows none, not its dataset.json or folder.
 */
export const widgetHeading = (source: Source, title: string | undefined) =>
  title ||
  (source.kind === "table" ? (source.name ?? "") : source.kind === "app" ? "" : sourceName(source));

/** Adding the same thing again, from Try again or the Library, replaces its failure. */
export function addNoticeIdentity(canvas: string, source: Source): string {
  if (source.kind === "room" || source.kind === "browser")
    return `canvas-add:${canvas}:${source.kind}`;
  const table = source.kind === "table" ? JSON.stringify([source.tableId, source.recordId]) : "";
  return `canvas-add:${canvas}:${source.kind}:${source.path}${table}`;
}

/**
 * Whether a widget without a source is still opening. The first answer after the
 * widgets change can miss a source that is still loading, so a missing widget
 * says Unavailable only once a later answer misses it too, or the lookup fails.
 * Later rechecks keep an Unavailable widget steady.
 */
export function useSourcesOpening(
  key: string,
  lookup: { value: unknown; pending: boolean; error: unknown },
) {
  const [first, setFirst] = useState<{ key: string; value: unknown }>({ key, value: undefined });
  if (first.key !== key || (first.value === undefined && lookup.value !== undefined))
    setFirst({ key, value: lookup.value });
  return (
    (lookup.pending && first.value === undefined) ||
    (lookup.error === null && lookup.value === first.value)
  );
}
