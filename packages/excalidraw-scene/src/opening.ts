/** What showing a drawing needs from Excalidraw, passed in so that only the canvases load it. */
export interface ExcalidrawRestore<Source, Restored extends Source> {
  restoreElements(
    elements: readonly Source[],
    existing: null,
    options?: { repairBindings: true },
  ): readonly Restored[];
  isInvisiblySmallElement(element: Source): boolean;
}

type Revised = { id?: unknown; version?: unknown; versionNonce?: unknown; updated?: unknown };

/**
 * The elements to mount, already restored, so opening a drawing never counts as editing it.
 *
 * On mount Excalidraw deletes what it can't draw, puts a label right after its shape and fills in missing order keys, and
 * gives each element it touches a new revision. Here the first is left out and the others are done beforehand under the
 * element's own revision, which leaves Excalidraw nothing to change.
 */
export function openElements<Source extends object, Restored extends Source>(
  elements: readonly Source[],
  excalidraw: ExcalidrawRestore<Source, Restored>,
): Restored[] {
  // Excalidraw works out a missing size and converts old element types before it judges what is too small to see.
  const drawable = keepRevisions(elements, excalidraw.restoreElements(elements, null)).filter(
    (e) => !isEmptyText(e) && !excalidraw.isInvisiblySmallElement(e),
  );
  return restoreUpdate(drawable, excalidraw);
}

/** The elements to show in an open canvas, which Excalidraw takes as they are: an arrow from 0.18.1 must be converted. */
export function restoreUpdate<Source extends object, Restored extends Source>(
  elements: readonly Source[],
  { restoreElements }: Pick<ExcalidrawRestore<Source, Restored>, "restoreElements">,
): Restored[] {
  return keepRevisions(elements, restoreElements(elements, null, { repairBindings: true }));
}

function keepRevisions<Restored extends object>(
  elements: readonly object[],
  restored: readonly Restored[],
): Restored[] {
  const sources = new Map<unknown, Revised>();
  for (const source of elements as readonly Revised[]) {
    // Of elements that share an id, Excalidraw renames all but the first.
    if (!sources.has(source.id)) sources.set(source.id, source);
  }
  return restored.map((element) => {
    const { version, versionNonce, updated } = sources.get((element as Revised).id) ?? {};
    // Excalidraw replaces a revision that isn't valid, so that one is not worth keeping.
    if (typeof version !== "number" || version < 1 || typeof versionNonce !== "number")
      return element;
    return {
      ...element,
      version,
      versionNonce,
      ...(typeof updated === "number" ? { updated } : {}),
    };
  });
}

function isEmptyText(element: { type?: unknown; text?: unknown; isDeleted?: unknown }): boolean {
  return element.type === "text" && !element.text && element.isDeleted !== true;
}
