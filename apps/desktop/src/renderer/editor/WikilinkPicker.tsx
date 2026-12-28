import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { defaultDisplayName, type AutocompleteState, type WikilinkFile } from "./wikilinkPlugin";
import {
  anchorAt,
  FLOATING_LIST_MIN_HEIGHT,
  floatingMenuBounds,
  resolveFloatingMenuPosition,
  useCloseOnScrollAway,
} from "./floatingMenuPosition";
import { dismissTrigger } from "./triggerPlugin";
import { basenameOf } from "../path";
import {
  MENU_ACTIVE_OPTION,
  MENU_EMPTY,
  MENU_ENTER,
  MENU_FRAME,
  MENU_ROW,
  MENU_ROW_TONE,
  menuEnterFrom,
  movedPointer,
  moveInMenu,
  revealMenuRow,
} from "../ui/Menu";
import { Ref } from "../ui/Ref";
import { queryMatcher } from "../workbench/quick-open-rank";

/** How a picked file gets written into the doc.
 *  - "text" — the `[[` picker's original behavior: insert literal
 *    `[[path]]` text. The wikilink pill comes later, from either the
 *    decoration plugin (wikilinkPlugin.ts) or a markdown round-trip.
 *  - "node" — the `@`-mention picker: insert the real `wikilink`
 *    atom node directly, with a `label` attr set to the file's
 *    display name, so it reads like a Notion mention pill
 *    immediately (no decoration/round-trip needed). */
type WikilinkInsertMode = "text" | "node";

type Props = {
  state: AutocompleteState;
  files: ReadonlyArray<WikilinkFile>;
  view: EditorView | null;
  /** @default "text" */
  insertMode?: WikilinkInsertMode;
  onDismiss: () => void;
};

/** The picker-list display name for a file: its title, falling back
 *  to the leaf segment of its path. Shared between the list render
 *  and the "node" insert mode's `label` attr so they never drift. */
/** An option's accessible name: its display name, then its path without
 *  `.md` (or its folder in words) unless that is the same words. */
function optionName(file: WikilinkFile): string {
  const display = defaultDisplayName(file);
  const subpath =
    file.where !== undefined
      ? [file.where, file.path.slice(file.path.lastIndexOf("/") + 1)]
          .filter(Boolean)
          .join("/")
          .replace(/\.md$/i, "")
      : file.path.replace(/\.md$/i, "");
  return subpath === display ? display : `${display} ${subpath}`;
}

/** Replace the `from..cursor` range with the picked file, either as
 *  literal `[[path]]` text or as a real `wikilink` node. Exported
 *  standalone (not a closure inside the component) so it's directly
 *  testable against a real Editor without rendering React. */
export function applyWikilinkPick(
  view: EditorView,
  from: number,
  file: WikilinkFile,
  insertMode: WikilinkInsertMode = "text",
): void {
  const cursorPos = view.state.selection.from;
  const pathNoExt = file.link ?? file.path.replace(/\.md$/i, "");
  let content: ProseMirrorNode;
  let insertedSize: number;
  if (insertMode === "node") {
    const wikilinkNodeType = view.state.schema.nodes.wikilink;
    if (!wikilinkNodeType) return; // schema doesn't have the node — no-op, not a throw.
    content = wikilinkNodeType.create({
      target: pathNoExt,
      label: defaultDisplayName(file),
    });
    insertedSize = 1; // atom nodes occupy a single doc position.
  } else {
    const insert = `[[${pathNoExt}]]`;
    content = view.state.schema.text(insert);
    insertedSize = insert.length;
  }
  const tr = view.state.tr.replaceWith(from, cursorPos, content);
  const afterInsert = from + insertedSize;
  tr.setSelection(TextSelection.near(tr.doc.resolve(afterInsert)));
  view.dispatch(tr);
  view.focus();
}

const RESULT_LIMIT = 12;

function prepareWikilinkSearch(ordered: readonly WikilinkFile[]) {
  const entries = ordered.map((file) => {
    const path = file.path.replace(/\.md$/i, "").toLowerCase();
    return { file, path, leaf: basenameOf(path), title: (file.title ?? "").toLowerCase() };
  });
  const hasTitles = entries.some((entry) => entry.title);

  return (q: string) => {
    // In path order, a full list of the best possible matches is final.
    // Even one title could outrank every leaf prefix, including a late title.
    const prefixes: WikilinkFile[] = [];
    for (const entry of entries) {
      if ((hasTitles ? entry.title : entry.leaf).startsWith(q)) {
        prefixes.push(entry.file);
        if (prefixes.length === RESULT_LIMIT) return prefixes;
      }
    }

    const match = queryMatcher(q, { scattered: false });
    const scored = [];
    for (const { file, path, leaf, title } of entries) {
      let score;
      if (title.startsWith(q)) score = 0;
      else if (leaf.startsWith(q)) score = 1;
      else if (title.includes(q)) score = 2;
      else if (leaf.includes(q)) score = 3;
      else if (path.includes(q)) score = 4;
      else score = 5 + Math.min(match(title) ?? Infinity, match(path, leaf) ?? Infinity);
      if (Number.isFinite(score)) scored.push({ file, score });
    }
    // Stable sort keeps path order within a score.
    return scored
      .sort((a, b) => a.score - b.score)
      .slice(0, RESULT_LIMIT)
      .map(({ file }) => file);
  };
}

export function WikilinkPicker({ state, files, view, insertMode = "text", onDismiss }: Props) {
  const [activeIdx, setActiveIdx] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  // Stable per-instance prefix for option ids so aria-activedescendant can
  // point at the active option — the editor keeps DOM focus (onMouseDown
  // preventDefault), so this is how AT learns which file is highlighted.
  const listId = useId();
  const optionId = (index: number) => `${listId}-opt-${index}`;

  useEffect(() => {
    setActiveIdx(0);
  }, [state.active ? state.query : ""]);

  // Only the list scrolls to show the active option; scrollIntoView would
  // scroll the editor pane under it too.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (state.active && list) revealMenuRow(list, itemRefs.current[activeIdx]);
  }, [activeIdx, state.active]);

  const ordered = useMemo(
    () => (state.active ? files.toSorted((a, b) => a.path.localeCompare(b.path)) : []),
    [state.active, files],
  );
  const query = state.active ? state.query.toLowerCase().trim() : "";
  const searchable = query ? ordered : null;
  const search = useMemo(() => searchable && prepareWikilinkSearch(searchable), [searchable]);
  const matches = useMemo(
    () => (search ? search(query) : ordered.slice(0, RESULT_LIMIT)),
    [search, query, ordered],
  );

  function commit(file: WikilinkFile) {
    if (!view || !state.active) return;
    applyWikilinkPick(view, state.from, file, insertMode);
    onDismiss();
  }

  useEffect(() => {
    if (!state.active) return;
    function onKey(e: KeyboardEvent) {
      // During IME composition, Enter, Escape and the arrows work the
      // candidate list. Some platforms mark those keys only with keyCode 229.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (view && state.active) dismissTrigger(view, state.from);
        onDismiss();
        return;
      }
      if (matches.length === 0) return;
      // The editor keeps the typed keys, Home and End for the query, so only
      // the arrows move the active option.
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const next = moveInMenu(
          e,
          activeIdx,
          matches.map((file) => file.path),
        );
        if (next !== null) setActiveIdx(next);
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        const selected = matches[activeIdx];
        if (selected) commit(selected);
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [state.active, matches, activeIdx, onDismiss, view, state]);

  const coords = state.active && view ? anchorAt(view, state.from) : null;

  useCloseOnScrollAway(listRef, view, state.active && coords ? state.from : null, () => {
    if (view && state.active) dismissTrigger(view, state.from);
    onDismiss();
  });

  if (!state.active || !view || !coords) return null;
  const position = resolveFloatingMenuPosition({
    cursorRect: coords,
    bounds: floatingMenuBounds(view.dom),
    menuWidth: 360,
    menuMaxHeight: 260,
    menuMinHeight: FLOATING_LIST_MIN_HEIGHT,
    gap: 4,
  });

  return (
    <div
      ref={listRef}
      className={`dohc-wikilink-picker ${MENU_FRAME} ${MENU_ENTER}`}
      data-placement={position.placement}
      style={{
        position: "fixed",
        left: position.x,
        ...(position.placement === "above" && position.bottom !== undefined
          ? { bottom: position.bottom }
          : { top: position.y }),
        maxHeight: position.maxHeight,
        maxWidth: position.maxWidth,
        zIndex: 60,
        ...menuEnterFrom(position.placement),
      }}
      role="listbox"
      aria-label="Page links"
      aria-activedescendant={matches.length > 0 ? optionId(activeIdx) : undefined}
      onMouseDown={(e) => e.preventDefault()}
    >
      {matches.length === 0 ? (
        <div className={MENU_EMPTY}>No files match "{state.query}".</div>
      ) : (
        <div>
          {matches.map((f, i) => (
            <button
              key={f.path}
              id={optionId(i)}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={i === activeIdx}
              data-active={i === activeIdx || undefined}
              aria-label={optionName(f)}
              className={`${MENU_ROW} ${MENU_ACTIVE_OPTION} ${MENU_ROW_TONE.rest}`}
              // Only a pointer that moves picks the active option, so a
              // list that opens or scrolls under a still pointer keeps the
              // keys' choice.
              onMouseMove={(event) => {
                if (movedPointer(event) && i !== activeIdx) setActiveIdx(i);
              }}
              onClick={() => commit(f)}
            >
              <Ref
                path={f.path}
                title={f.title?.trim() || undefined}
                folder
                {...(f.where !== undefined ? { folderLabel: f.where } : {})}
              />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
