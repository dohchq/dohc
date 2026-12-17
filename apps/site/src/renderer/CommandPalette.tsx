import { matchShellShortcut, shortcutText } from "../../../desktop/src/shortcuts/shortcutRegistry";
import { shortcutName } from "../../../desktop/src/shortcuts/shortcutNames";
import { isComposingKey } from "../../../desktop/src/renderer/ui/keys";
import {
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Cloud,
  Code2,
  Columns2,
  Download,
  FilePlus2,
  Files,
  FolderOpen,
  FolderPlus,
  Gift,
  History,
  Inbox,
  Layers,
  MessageCircle,
  Palette,
  PanelLeft,
  PanelRight,
  PenTool,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Share2,
  SunMoon,
  Upload,
  Waypoints,
  X,
  ZoomIn,
  ZoomOut,
  type LucideIcon,
} from "lucide-react";
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { rendererMarks } from "../../../desktop/src/performance/rendererMarks";
import type { CommandIconId } from "../../../desktop/src/renderer/commands/commandRows";
import { foldCase, foldWithOrigins } from "../../../desktop/src/renderer/workbench/quick-open-rank";
import { dialogPanel, Overlay } from "../../../desktop/src/renderer/Overlay";
import { ROW_PRESS } from "../../../desktop/src/renderer/ui/controls";
import { MENU_ACTIVE_OPTION, movedPointer } from "../../../desktop/src/renderer/ui/Menu";
import { middleClick } from "../../../desktop/src/renderer/ui/middleClick";
import { OBJECT_GLYPHS } from "../../../desktop/src/renderer/ui/KindGlyph";
import { MiddleCutName } from "../../../desktop/src/renderer/ui/MiddleCutName";
import { FolderLabel } from "../../../desktop/src/renderer/ui/PathLine";
import { PendingState } from "../../../desktop/src/renderer/ui/PendingState";

const COMMAND_ICONS: Record<CommandIconId, LucideIcon> = {
  "file-plus": FilePlus2,
  "pen-tool": PenTool,
  "folder-plus": FolderPlus,
  inbox: Inbox,
  collection: OBJECT_GLYPHS.collection,
  search: Search,
  "folder-open": FolderOpen,
  upload: Upload,
  download: Download,
  "panel-left": PanelLeft,
  x: X,
  "arrow-right": ArrowRight,
  "arrow-left": ArrowLeft,
  columns: Columns2,
  code: Code2,
  share: Share2,
  "panel-right": PanelRight,
  files: Files,
  "message-circle": MessageCircle,
  waypoints: Waypoints,
  history: History,
  home: OBJECT_GLYPHS.home,
  layers: Layers,
  "app-window": AppWindow,
  cloud: Cloud,
  settings: Settings,
  palette: Palette,
  agent: OBJECT_GLYPHS.agent,
  refresh: RefreshCw,
  gift: Gift,
  "sun-moon": SunMoon,
  "zoom-in": ZoomIn,
  "zoom-out": ZoomOut,
  "rotate-ccw": RotateCcw,
};

export function renderCommandIcon(icon: CommandIconId): ReactNode {
  const Icon = COMMAND_ICONS[icon];
  return <Icon size={14} aria-hidden />;
}

export interface Command {
  id: string;
  label: string;
  run: () => void;
  openInTab?: () => void;
  icon?: ReactNode;
  folder?: string;
  badge?: ReactNode;
  group?: string;
  shortcut?: string;
  keywords?: readonly string[];
  ariaLabel?: string;
}

export const MAX_COMMAND_PALETTE_MATCHES = 50;

function isWordBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const previous = text[index - 1] ?? "";
  return (
    previous === " " || previous === ":" || previous === "/" || previous === "-" || previous === "_"
  );
}

function subsequenceScore(text: string, needle: string): number {
  let score = 0;
  let cursor = 0;
  let consecutive = 0;
  for (let i = 0; i < needle.length; i += 1) {
    const found = text.indexOf(needle[i]!, cursor);
    if (found < 0) return -1;
    if (found === cursor) {
      consecutive += 1;
      score += 8 + consecutive * 2;
    } else {
      consecutive = 0;
      score += isWordBoundary(text, found) ? 10 : 2;
    }
    cursor = found + 1;
  }
  return score - Math.min(text.length, 40) * 0.05;
}

function scoreField(text: string, needle: string, base: number): number {
  const lower = text.toLowerCase();
  const at = lower.indexOf(needle);
  if (at === 0) return base + 120 - Math.min(lower.length, 40) * 0.05;
  if (at > 0 && isWordBoundary(lower, at)) return base + 90 - at * 0.1;
  if (at > 0) return base + 60 - at * 0.1;
  const sub = subsequenceScore(lower, needle);
  return sub >= 0 ? base * 0.4 + sub : -1;
}

function scoreCommand(command: Command, needle: string): number {
  let best = scoreField(command.label, needle, 200);
  if (command.group) {
    best = Math.max(best, scoreField(command.group, needle, 80));
  }
  if (command.keywords) {
    for (const keyword of command.keywords) {
      best = Math.max(best, scoreField(keyword, needle, 130));
    }
  }
  return best;
}

function rankCommands(query: string, commands: Command[]): Command[] {
  if (query === "") return commands;
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    const raw = query.toLowerCase();
    return commands.filter((command) => command.label.toLowerCase().includes(raw));
  }
  const scored: Array<{ command: Command; score: number; index: number }> = [];
  for (let index = 0; index < commands.length; index += 1) {
    const command = commands[index]!;
    const score = scoreCommand(command, needle);
    if (score >= 0) scored.push({ command, score, index });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.command);
}

function matchPositions(label: string, query: string): Set<number> | undefined {
  const needle = foldCase(query.trim());
  if (!needle) return;
  // Matches are found in the folded label, so "resume" marks "Résumé".
  const { folded: lower, starts, ends } = foldWithOrigins(label);
  const found = new Set<number>();
  const at = lower.indexOf(needle);
  for (let i = at; at >= 0 && i < at + needle.length; i += 1) found.add(i);
  const words = needle.split(/\s+/);
  for (const word of at < 0 && words.length > 1 ? words : []) {
    const start = lower.indexOf(word);
    if (start < 0) {
      found.clear();
      break;
    }
    for (let i = start; i < start + word.length; i += 1) found.add(i);
  }
  if (found.size === 0) {
    let cursor = 0;
    for (let i = 0; i < needle.length; i += 1) {
      const next = lower.indexOf(needle[i]!, cursor);
      if (next < 0) return;
      found.add(next);
      cursor = next + 1;
    }
  }
  const matched = new Set<number>();
  for (const i of found) for (let j = starts[i]!; j < ends[i]!; j += 1) matched.add(j);
  return matched;
}

function highlightedPart(label: string, matched: Set<number> | undefined, offset = 0): ReactNode {
  if (!matched) return label;
  const parts: ReactNode[] = [];
  let chunkStart = 0;
  for (let i = 0; i < label.length; i += 1) {
    const isHit = matched.has(offset + i);
    const nextHit = i + 1 < label.length && matched.has(offset + i + 1);
    if (isHit !== nextHit || i === label.length - 1) {
      const slice = label.slice(chunkStart, i + 1);
      parts.push(
        isHit ? (
          <mark
            key={chunkStart}
            className="rounded-xs bg-hue-amber/20 font-semibold text-ink forced-colors:bg-[color:Mark]"
          >
            {slice}
          </mark>
        ) : (
          <Fragment key={chunkStart}>{slice}</Fragment>
        ),
      );
      chunkStart = i + 1;
    }
  }
  return parts;
}

export function CommandPalette(props: {
  commands: Command[];
  onClose: () => void;
  testId?: string;
  placeholder?: string;
  ariaLabel?: string;
  toggleShortcut?: "command-palette" | "quick-open";
  // Optional ranking seam: Quick Open passes its prepared path
  // ranker. Default palettes use word-prefix + ordered-subsequence scoring.
  rank?: (query: string, commands: Command[]) => Command[];
  emptyText?: (query: string) => string;
  pending?: string;
  acceptLabel?: string;
  recent?: readonly string[];
}) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const optionId = (index: number) => `${listId}-option-${index}`;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Cap rendered rows: a workspace can have thousands of files (quick-open),
  // and rendering them all per keystroke is wasted work.
  const filterStart = performance.now();
  const recent = useMemo(
    () =>
      query === ""
        ? (props.recent ?? []).flatMap((id) => props.commands.find((row) => row.id === id) ?? [])
        : [],
    [props.commands, props.recent, query],
  );
  const matches = useMemo(() => {
    const ranked = props.rank
      ? props.rank(query, props.commands)
      : rankCommands(query, props.commands);
    return [...recent, ...ranked.filter((row) => !recent.includes(row))].slice(
      0,
      MAX_COMMAND_PALETTE_MATCHES,
    );
  }, [props.commands, props.rank, query, recent]);
  const groupOf = (index: number) => (index < recent.length ? "Recent" : matches[index]?.group);
  const filterMs = useRef(0);
  filterMs.current = performance.now() - filterStart;

  // Performance measures: the pure filter cost (query operation) and
  // keystroke→committed-results latency (visible result). Recorded only for
  // a real query so opening the palette doesn't log an empty-filter number.
  useEffect(() => {
    if (query === "") return;
    rendererMarks.record("file-tree-search-query", filterMs.current);
    rendererMarks.measureSince("file-tree-search-visible", "file-tree-search-input");
  }, [query]);

  // The match list can shrink under the selection as the query narrows.
  const selected = Math.min(selectedIndex, Math.max(matches.length - 1, 0));

  function moveSelection(delta: number) {
    if (matches.length === 0) return;
    setSelectedIndex((selected + delta + matches.length) % matches.length);
  }

  // A wheel scroll can hide the first match without changing its index.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (selected === 0) list.scrollTop = 0;
    else list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected, query]);

  function runCommand(command: Command | undefined, run = command?.run) {
    if (!run) return;
    props.onClose();
    run();
  }

  const showGroups = query === "";

  return (
    <Overlay
      onClose={props.onClose}
      panelProps={{
        ...dialogPanel(shortcutName(props.toggleShortcut ?? "command-palette")),
        onKeyDown: (event) => {
          if (
            matchShellShortcut(event.nativeEvent, window.dohcDesktop?.platform) ===
            (props.toggleShortcut ?? "command-palette")
          ) {
            event.preventDefault();
            props.onClose();
          }
        },
      }}
    >
      <div
        data-testid={props.testId ?? "command-palette"}
        className="dohc-elevated w-[min(40rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-line bg-panel"
      >
        {/* Focus lives on the framing row (focus-within), not the input: an
            input ring would clip into the rounded popover's overflow-hidden. */}
        <div className="flex items-center gap-3 border-b border-line bg-bg px-4 transition-colors focus-within:border-accent">
          <Search size={16} aria-hidden className="shrink-0 text-subtle" />
          <input
            data-framed-input=""
            spellCheck={false}
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={true}
            aria-label={props.ariaLabel ?? "Command"}
            aria-controls={listId}
            aria-activedescendant={matches.length > 0 ? optionId(selected) : undefined}
            aria-autocomplete="list"
            placeholder={props.placeholder ?? "Type a command…"}
            value={query}
            onChange={(event) => {
              rendererMarks.mark("file-tree-search-input");
              setQuery(event.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={(event) => {
              if (isComposingKey(event)) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                moveSelection(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveSelection(-1);
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                props.onClose();
              } else if (event.key === "Enter") {
                // Its keypress would press whatever the command focused.
                event.preventDefault();
                runCommand(matches[selected]);
              }
            }}
            // Intentional focus treatment (the input autofocuses on open): no
            // ring — the framing row and caret carry focus, and the global
            // ring's top/sides would clip into the rounded popover.
            className="w-full bg-transparent py-4 text-[15px] text-ink outline-none placeholder:text-subtle"
          />
          {query.length > 0 ? (
            <button
              type="button"
              aria-label="Clear search"
              title="Clear search"
              onClick={() => {
                setQuery("");
                setSelectedIndex(0);
                inputRef.current?.focus();
              }}
              className="grid size-6 shrink-0 place-items-center rounded-md text-subtle transition-colors hover:bg-hover hover:text-ink"
            >
              <X size={13} aria-hidden />
            </button>
          ) : null}
        </div>
        <ul
          id={listId}
          ref={listRef}
          role="listbox"
          aria-label="Results"
          className="m-0 max-h-[min(26rem,55vh)] list-none overflow-y-auto bg-bg p-1.5 empty:p-0"
        >
          {matches.length === 0 && props.pending ? null : matches.length === 0 ? (
            <li className="px-4 py-8 text-center text-[13px] text-muted wrap-anywhere">
              {props.emptyText?.(query) ??
                (query
                  ? `No commands match "${query}". Try a shorter search.`
                  : "No matching commands.")}
            </li>
          ) : (
            matches.map((command, index) => {
              const group = groupOf(index);
              const groupHeader =
                showGroups && group && (index === 0 || group !== groupOf(index - 1)) ? group : null;
              const matched = matchPositions(command.label, query);
              const isRich =
                command.icon !== undefined ||
                command.folder !== undefined ||
                command.badge !== undefined ||
                command.shortcut !== undefined;
              return (
                <Fragment key={command.id}>
                  {groupHeader ? (
                    <li
                      role="presentation"
                      className={`dohc-section-label px-2 pb-1 ${index === 0 ? "pt-1" : "pt-2"}`}
                    >
                      {groupHeader}
                    </li>
                  ) : null}
                  <li
                    id={optionId(index)}
                    role="option"
                    aria-selected={index === selected}
                    aria-label={command.ariaLabel}
                  >
                    <button
                      type="button"
                      aria-label={command.ariaLabel}
                      // The row cuts a long name; the pointer reads all of it.
                      title={command.ariaLabel}
                      data-active={index === selected || undefined}
                      // Tab and the arrows move the same selection.
                      onFocus={() => setSelectedIndex(index)}
                      onMouseMove={(event) => {
                        if (movedPointer(event)) setSelectedIndex(index);
                      }}
                      onClick={() => runCommand(command)}
                      {...middleClick(
                        command.openInTab && (() => runCommand(command, command.openInTab)),
                      )}
                      className={`flex min-h-9 w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors focus-visible:outline-none ${ROW_PRESS} ${MENU_ACTIVE_OPTION} ${
                        index === selected ? "font-medium text-ink" : "text-ink"
                      }`}
                    >
                      {isRich ? (
                        <>
                          {command.icon !== undefined ? (
                            <span
                              aria-hidden
                              className="grid size-4 shrink-0 place-items-center text-subtle"
                            >
                              {typeof command.icon === "string" &&
                              Object.hasOwn(COMMAND_ICONS, command.icon)
                                ? renderCommandIcon(command.icon as CommandIconId)
                                : command.icon}
                            </span>
                          ) : null}
                          <span className="flex min-w-0 flex-col">
                            {props.toggleShortcut === "quick-open" ? (
                              <span className="flex min-w-0 leading-5">
                                <MiddleCutName
                                  name={command.label}
                                  keepFrom={matched?.values().next().value}
                                  renderPart={(part, offset) =>
                                    highlightedPart(part, matched, offset)
                                  }
                                />
                              </span>
                            ) : (
                              <span className="truncate leading-5">
                                {highlightedPart(command.label, matched)}
                              </span>
                            )}
                            <FolderLabel folder={command.folder} className="leading-4 text-muted" />
                          </span>
                          {command.badge !== undefined || command.shortcut ? (
                            <span className="ml-auto flex shrink-0 items-center gap-2">
                              {command.badge !== undefined ? (
                                <span aria-hidden className="flex items-center text-subtle">
                                  {command.badge}
                                </span>
                              ) : null}
                              {command.shortcut ? (
                                <kbd
                                  aria-hidden="true"
                                  className="rounded border border-line bg-bg px-1 font-sans text-[12px] text-subtle"
                                >
                                  {command.shortcut}
                                </kbd>
                              ) : null}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        highlightedPart(command.label, matched)
                      )}
                    </button>
                  </li>
                </Fragment>
              );
            })
          )}
        </ul>
        {matches.length === 0 && props.pending ? (
          <PendingState label={props.pending} className="bg-bg px-4 py-3.5" />
        ) : null}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line px-4 py-2.5 text-[12px] text-muted">
          <span className="flex items-center gap-1">
            <kbd className="rounded border border-line bg-bg px-1 font-sans text-[12px]">
              {shortcutText("palette-move", window.dohcDesktop?.platform)}
            </kbd>
            Navigate
          </span>
          <span className="flex items-center gap-1">
            <kbd className="rounded border border-line bg-bg px-1 font-sans text-[12px]">
              {shortcutText("palette-accept", window.dohcDesktop?.platform)}
            </kbd>
            {props.acceptLabel ?? "Run"}
          </span>
          <span className="flex items-center gap-1">
            <kbd className="rounded border border-line bg-bg px-1 font-sans text-[12px]">
              {shortcutText("palette-dismiss", window.dohcDesktop?.platform)}
            </kbd>
            Close
          </span>
        </div>
      </div>
    </Overlay>
  );
}
