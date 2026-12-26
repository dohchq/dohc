import { dirnameOf, sharedNameFolders } from "../../../../desktop/src/renderer/path";
import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import {
  CaseSensitive,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  MessageSquare,
  Regex,
  Search,
  SlidersHorizontal,
  WholeWord,
  X,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import type {
  SearchResultsEventEntry,
  WorkspaceListingVisibility,
} from "../../../../desktop/src/ipc/bridgeContract";
import type { DemoFile } from "../../demoFile";
import { rendererMarks } from "../../../../desktop/src/performance/rendererMarks";
import {
  EmptyState,
  ROW_PRESS,
  SecondaryButton,
  SectionLabel,
} from "../../../../desktop/src/renderer/ui/controls";
import { MiddleCutName } from "../../../../desktop/src/renderer/ui/MiddleCutName";
import { FolderLabel } from "../../../../desktop/src/renderer/ui/PathLine";
import { isComposingKey } from "../../../../desktop/src/renderer/ui/keys";
import { FileGlyph, listedFileKind } from "../../../../desktop/src/renderer/ui/KindGlyph";
import { middleClick, type OpenIn } from "../../../../desktop/src/renderer/ui/middleClick";
import { REVEAL_MS, useShownAfter } from "../../../../desktop/src/renderer/ui/useShownAfter";
import { EMPTY_ART } from "../../../../desktop/src/renderer/workbench/EmptyArt";
import {
  prepareQuickOpenPaths,
  rankPreparedQuickOpenPaths,
} from "../../../../desktop/src/renderer/workbench/quick-open-rank";
import {
  GROUP_WINDOW_STEP,
  groupVisibleEntries,
  moveSearchSelection,
  visibleFlatEntries,
  previewForRow,
  type SearchGroup,
} from "./search-model";
import type { SearchCriteria, SearchRunOptions, WorkspaceSearchApi } from "./useWorkspaceSearch";

// Phase E5.0 content-search panel (Cmd/Ctrl+Shift+F surface): debounced
// search-as-you-type over the streamed ripgrep IPC, grouped-by-file results
// with offset-based highlighting (the pattern never re-executes here),
// keyboard navigation in flat result order, and the 2000-match cap notice.

const DEBOUNCE_MS = 60;
// Mirrors SEARCH_MAX_TOTAL_MATCHES (workspaceSearch.ts) for the cap notice
// copy; the authoritative cap lives in the main-process engine.
const RESULT_CAP = 2000;

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function placesLabel(groups: readonly SearchGroup[]): string {
  const threads = groups.filter((group) => group.entries[0]?.surface === "chat").length;
  const files = groups.length - threads;
  if (threads === 0) return counted(files, "file");
  if (files === 0) return counted(threads, "thread");
  return `${counted(files, "file")} and ${counted(threads, "thread")}`;
}

function isBlankSearchQuery(value: string): boolean {
  return value.trim().length === 0;
}

// The lead gives way first, cut at its start, so the match stays in view at
// any panel width. As in the editor's find bar, the match Enter opens is the
// opaque --dohc-match blue with paper text and every other match is its 22%
// tint; weight and padding stay the same, so moving the selection never
// reflows a row.
function HighlightedPreview(props: { entry: SearchResultsEventEntry; active: boolean }) {
  const { lead, match, tail } = previewForRow(props.entry);
  return (
    <span className="flex min-w-0 text-[13px] leading-5 text-muted">
      {lead ? (
        <span className="min-w-[1em] shrink-[1000] truncate [direction:rtl]">
          <bdi>{lead.replace(/ $/, " ")}</bdi>
        </span>
      ) : null}
      <span className="min-w-0 truncate">
        <mark
          className={`rounded-[2px] px-px font-semibold forced-colors:bg-[color:Mark] ${props.active ? "bg-match text-bg" : "bg-match/22 text-ink"}`}
        >
          {match}
        </mark>
        {tail}
      </span>
    </span>
  );
}

// One file's result group. Memoized against the streaming re-renders: the
// model clones only touched groups per batch, so untouched groups keep their
// references and skip re-rendering as later batches arrive.
const FileGroup = memo(function FileGroup(props: {
  group: SearchGroup;
  collapsed: boolean;
  // Whether the group renders all its entries (vs the bounded preview window
  // — committing hundreds of rows at once is a keystroke-budget long task).
  showAll: boolean;
  selectedEntryIndex: number;
  onToggle: (path: string) => void;
  onShowAll: (path: string) => void;
  onOpen: SearchViewProps["onOpenResult"];
}) {
  const { group } = props;
  const visible = groupVisibleEntries(group, props.showAll);
  const hidden = group.entries.length - visible.length;
  const chatEntry = group.entries.find((entry) => entry.surface === "chat");
  const folder = chatEntry ? "" : dirnameOf(group.path);
  const chatTitle = chatEntry ? (chatEntry.title ?? fileDisplayName(group.path)) : null;
  return (
    <li
      data-testid="search-result-group"
      data-path={group.path}
      style={{
        contentVisibility: "auto",
        containIntrinsicSize: `auto ${props.collapsed ? 28 : 28 * (1 + visible.length + (hidden > 0 ? 1 : 0))}px`,
      }}
    >
      <button
        type="button"
        data-testid="search-group-toggle"
        aria-expanded={!props.collapsed}
        aria-label={
          chatEntry ? undefined : `${group.path}, ${counted(group.entries.length, "result")}`
        }
        title={chatTitle ?? group.path}
        onClick={() => props.onToggle(group.path)}
        className="dohc-focus-row flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-[13px] text-ink transition-colors duration-75 hover:bg-hover"
      >
        {props.collapsed ? (
          <ChevronRight size={12} aria-hidden className="shrink-0 text-subtle" />
        ) : (
          <ChevronDown size={12} aria-hidden className="shrink-0 text-subtle" />
        )}
        {chatEntry ? (
          <>
            <MessageSquare size={13} aria-hidden className="shrink-0 text-subtle" />
            <span className="min-w-0 truncate font-medium">{chatTitle}</span>
            <span className="sr-only">, chat</span>
          </>
        ) : (
          <>
            <FileGlyph
              kind={listedFileKind(group.path, undefined)}
              icon={undefined}
              size={13}
              className="text-subtle"
            />
            <span className="flex min-w-0 font-semibold text-ink">
              <MiddleCutName name={fileDisplayName(group.path)} />
            </span>
            <FolderLabel folder={folder} className="max-w-[45%] text-subtle" />
          </>
        )}
        <span
          data-testid="search-group-count"
          className="ml-auto shrink-0 rounded bg-panel-2 px-1.5 font-mono text-[11px] tabular-nums text-muted"
        >
          {group.entries.length}
        </span>
      </button>
      {props.collapsed ? null : (
        <ul className="m-0 list-none p-0">
          {visible.map((entry, index) => (
            <li key={`${entry.line}:${entry.column}:${index}`}>
              <button
                type="button"
                data-testid="search-result-row"
                data-path={group.path}
                data-line={entry.line}
                data-selected={index === props.selectedEntryIndex || undefined}
                aria-current={index === props.selectedEntryIndex || undefined}
                onClick={() => props.onOpen(group.path, entry.line, entry.column, entry)}
                {...middleClick(() =>
                  props.onOpen(group.path, entry.line, entry.column, entry, "tab"),
                )}
                // py-[4px] around the leading-5 preview = a 28px line box,
                // matching the h-7 workbench row pitch.
                className={`dohc-focus-row flex w-full items-center gap-2 rounded-md py-[4px] pl-6 pr-2 text-left transition-colors duration-75 ${
                  index === props.selectedEntryIndex
                    ? "bg-selected text-ink font-medium"
                    : "hover:bg-hover"
                }`}
              >
                <span className="min-w-0 flex-1">
                  <HighlightedPreview entry={entry} active={index === props.selectedEntryIndex} />
                </span>
              </button>
            </li>
          ))}
          {hidden > 0 ? (
            <li>
              <button
                type="button"
                data-testid="search-show-more"
                onClick={() => props.onShowAll(group.path)}
                className="dohc-focus-row flex h-7 w-full items-center rounded-md pl-6 pr-2 text-left text-[12px] text-subtle transition-colors hover:bg-hover hover:text-ink"
              >
                Show {hidden} more match{hidden === 1 ? "" : "es"}
              </button>
            </li>
          ) : null}
        </ul>
      )}
    </li>
  );
});

function ToggleButton(props: {
  testId: string;
  label: string;
  pressed: boolean;
  dot?: boolean;
  onToggle: () => void;
  Icon: typeof CaseSensitive;
}) {
  return (
    <button
      type="button"
      data-testid={props.testId}
      title={props.label}
      aria-label={props.label}
      aria-pressed={props.pressed}
      onClick={props.onToggle}
      // Pressed reads as the list-row "active" fill (bg-selected + ink), calm and
      // legible at a glance — not a loud tint. Color in Search is reserved for
      // the match highlight; a toggled-on filter earns weight, not hue.
      className={`relative grid size-6 shrink-0 place-items-center rounded-md transition-colors duration-75 ${
        props.pressed ? "bg-selected text-ink" : "text-subtle hover:bg-hover hover:text-ink"
      }`}
    >
      <props.Icon size={13} aria-hidden />
      {props.dot ? (
        <span
          aria-hidden
          data-testid={`${props.testId}-dot`}
          className="pointer-events-none absolute right-0.5 top-0.5 size-1.5 rounded-full bg-accent"
        />
      ) : null}
    </button>
  );
}

export interface SearchNames {
  files: readonly DemoFile[];
  visibility: WorkspaceListingVisibility;
  onOpen: (path: string) => void;
}

function useNameSuggestions(query: string | null, names: SearchNames | undefined): DemoFile[] {
  const { files, visibility } = names ?? {};
  return useMemo(() => {
    if (query === null || !files || visibility?.status !== "ready") return [];
    const visibilityFor = prepareVisibilityPolicy(visibility.rules);
    const byPath = new Map(
      files
        .filter((file) => visibilityFor(file.path).visibility !== "hidden")
        .map((file) => [file.path, file]),
    );
    const prepared = prepareQuickOpenPaths([...byPath.keys()], { recent: [], pinned: [] });
    return rankPreparedQuickOpenPaths(query, prepared, 3, { scattered: false, nameOnly: true }).map(
      (path) => byPath.get(path)!,
    );
  }, [files, visibility, query]);
}

function NameSuggestions(props: {
  suggestions: readonly DemoFile[];
  selected: number;
  onOpen: (path: string) => void;
}) {
  const { suggestions } = props;
  const folders = sharedNameFolders(
    suggestions.map((file) => ({ path: file.path, name: fileDisplayName(file.path) })),
  );
  return (
    <div
      data-testid="search-name-suggestions"
      className="flex min-h-0 flex-col overflow-y-auto p-1.5"
    >
      <SectionLabel className="px-1.5 py-2">Similar filenames</SectionLabel>
      {suggestions.map((file, index) => (
        <button
          key={file.path}
          type="button"
          data-testid="search-name-suggestion"
          aria-label={file.path}
          aria-current={props.selected === index || undefined}
          title={file.path}
          onClick={() => props.onOpen(file.path)}
          {...middleClick(() => props.onOpen(file.path))}
          className={`dohc-focus-row flex h-8 w-full shrink-0 items-center gap-1.5 rounded-md px-1.5 text-[13px] text-ink transition-colors ${props.selected === index ? "bg-selected font-medium" : "hover:bg-hover"} ${ROW_PRESS}`}
        >
          <FileGlyph
            kind={listedFileKind(file.path, file.kind)}
            icon={file.icon}
            size={13}
            className="text-subtle"
          />
          <MiddleCutName name={fileDisplayName(file.path)} />
          <FolderLabel folder={folders.get(file.path)} className="max-w-[45%] text-subtle" />
        </button>
      ))}
    </div>
  );
}

interface SearchViewProps {
  search: WorkspaceSearchApi;
  onOpenResult: (
    path: string,
    line: number,
    column: number,
    entry?: SearchResultsEventEntry,
    openIn?: OpenIn,
  ) => void;
  names?: SearchNames;
  // Escape with no selected result leaves Search.
  onEscape?: () => void;
}

export function SearchView(props: SearchViewProps) {
  // The criteria come from the shell (see useWorkspaceSearch): this view
  // unmounts on every panel toggle, and the form must keep describing the
  // results it sits above. Only the presentation of those results — collapse,
  // windowing, keyboard selection — is view-local and resets on reopen.
  const { model, criteria, setCriteria } = props.search;
  const { query, caseSensitive, wholeWord, regex, includeGlob, excludeGlob } = criteria;
  const [filtersOpen, setFiltersOpen] = useState(() => includeGlob !== "" || excludeGlob !== "");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [showAllGroups, setShowAllGroups] = useState<ReadonlySet<string>>(new Set());
  const [groupWindow, setGroupWindow] = useState(GROUP_WINDOW_STEP);
  const [selected, setSelected] = useState<number | string>(-1);
  const [shown, setShown] = useState(model);
  const waiting =
    model.searchId !== null && model.status !== "complete" && model.totalMatches === 0;
  if (shown !== model && !(waiting && shown.groups.length > 0)) {
    if (shown.searchId !== model.searchId) {
      setSelected(-1);
      setCollapsed(new Set());
      setShowAllGroups(new Set());
      setGroupWindow(GROUP_WINDOW_STEP);
    }
    setShown(model);
  }
  const kept = waiting && shown !== model && shown.groups.length > 0;
  const keptLong = useShownAfter(kept, REVEAL_MS);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  // Clear any armed debounce on unmount (never fire a search into a gone view).
  useEffect(() => {
    return () => {
      if (debounceTimer.current) clearTimeout(debounceTimer.current);
    };
  }, []);

  // The one search-issuing seam: explicit values (state set in the same tick
  // hasn't committed yet), debounce cancelled, selection reset.
  const { run, clear } = props.search;
  function issueNow(options: SearchRunOptions): void {
    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
    setSelected(-1);
    if (isBlankSearchQuery(options.query)) {
      clear();
      return;
    }
    run({
      ...options,
      includeGlob: options.includeGlob?.trim() || undefined,
      excludeGlob: options.excludeGlob?.trim() || undefined,
    });
  }

  // Writes the criteria and returns them: state set in this tick has not
  // committed yet, so the search must read the returned values.
  function applyCriteria(patch: Partial<SearchCriteria>): SearchCriteria {
    const next = { ...criteria, ...patch };
    setCriteria(next);
    return next;
  }

  // Debounced search-as-you-type (Enter searches immediately, below).
  function onQueryChange(value: string): void {
    const next = applyCriteria({ query: value });
    setSelected(-1);
    if (isBlankSearchQuery(value)) {
      issueNow(next);
      return;
    }
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    debounceTimer.current = setTimeout(() => {
      issueNow(next);
    }, DEBOUNCE_MS);
  }

  // A toggle flip or a filter edit re-issues immediately (no debounce — the
  // toggle is a click, and the filter narrows a list the user is watching).
  function changeCriteria(patch: Partial<SearchCriteria>): void {
    const next = applyCriteria(patch);
    if (next.query.length > 0) issueNow(next);
  }

  // Performance measures (post-commit, per search): first rendered batch and
  // completion, bracketing from content-search-start (set at issue time).
  // The marks are freshness epochs the perf spec polls (freshMeasure idiom).
  const firstRecordedFor = useRef<string | null>(null);
  useEffect(() => {
    if (
      model.searchId !== null &&
      model.totalMatches > 0 &&
      firstRecordedFor.current !== model.searchId
    ) {
      firstRecordedFor.current = model.searchId;
      rendererMarks.measureSince("content-search-first-result", "content-search-start");
      rendererMarks.mark("content-search-first-result-rendered");
    }
  }, [model.searchId, model.totalMatches]);
  const completeRecordedFor = useRef<string | null>(null);
  useEffect(() => {
    if (
      model.searchId !== null &&
      model.status === "complete" &&
      completeRecordedFor.current !== model.searchId
    ) {
      completeRecordedFor.current = model.searchId;
      rendererMarks.measureSince("content-search-complete", "content-search-start");
      rendererMarks.mark("content-search-completed");
    }
  }, [model.searchId, model.status]);

  // Only the windowed groups ever render (or join keyboard nav): once the
  // window is full, later streamed batches change nothing but the summary —
  // commits stay small no matter how many thousand files match.
  const windowedGroups = useMemo(
    () => (shown.groups.length > groupWindow ? shown.groups.slice(0, groupWindow) : shown.groups),
    [shown.groups, groupWindow],
  );
  const hiddenGroupCount = shown.groups.length - windowedGroups.length;
  const flat = useMemo(
    () => visibleFlatEntries(windowedGroups, collapsed, showAllGroups),
    [windowedGroups, collapsed, showAllGroups],
  );
  const groupCount = shown.groups.length;
  const hasGlobs = includeGlob.trim() !== "" || excludeGlob.trim() !== "";
  const narrowed = caseSensitive || wholeWord || regex || includeGlob !== "" || excludeGlob !== "";
  const offerNames =
    shown.query === query &&
    shown.status === "complete" &&
    shown.totalMatches === 0 &&
    !narrowed &&
    !shown.notice;
  const suggestions = useNameSuggestions(offerNames ? shown.query : null, props.names);
  // A listing refresh can reorder the filename suggestions while the user is choosing one.
  const selectedIndex =
    typeof selected === "string"
      ? suggestions.findIndex((file) => file.path === selected)
      : Math.min(selected, flat.length - 1);
  const selectedFlat = flat[selectedIndex];
  const selectedFile = suggestions[selectedIndex];

  // Keep the keyboard-selected row visible inside the scrolling list.
  useEffect(() => {
    searchRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  function onInputKeyDown(event: React.KeyboardEvent): void {
    if (isComposingKey(event)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = moveSearchSelection(
        selectedIndex,
        event.key === "ArrowDown" ? 1 : -1,
        suggestions.length || flat.length,
      );
      setSelected(suggestions[next]?.path ?? next);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (selectedFile && props.names) props.names.onOpen(selectedFile.path);
      else if (selectedFlat) {
        props.onOpenResult(
          selectedFlat.path,
          selectedFlat.entry.line,
          selectedFlat.entry.column,
          selectedFlat.entry,
        );
      } else {
        issueNow(criteria);
      }
    } else if (event.key === "Escape") {
      if (selectedIndex < 0 && props.onEscape) {
        event.preventDefault();
        props.onEscape();
      } else setSelected(-1);
    }
  }

  const allCollapsed =
    windowedGroups.length > 0 && windowedGroups.every((group) => collapsed.has(group.path));

  return (
    <div
      ref={searchRef}
      data-testid="search-view"
      data-state={model.status}
      data-search-id={model.searchId ?? ""}
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="flex flex-col gap-2 border-b border-line p-2.5">
        <div className="flex items-center gap-2 rounded-lg border border-line bg-bg px-2.5 py-1.5 transition-colors focus-within:border-ink">
          <Search size={13} aria-hidden className="shrink-0 text-subtle" />
          <input
            ref={inputRef}
            type="text"
            data-framed-input=""
            data-testid="search-input"
            aria-label="Search workspace"
            placeholder="Search"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={onInputKeyDown}
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-subtle"
          />
          {query.length > 0 ? (
            <button
              type="button"
              aria-label="Clear search"
              title="Clear search"
              onClick={() => {
                onQueryChange("");
                inputRef.current?.focus();
              }}
              className="grid size-5 shrink-0 place-items-center rounded text-subtle transition-colors hover:bg-hover hover:text-ink"
            >
              <X size={12} aria-hidden />
            </button>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <ToggleButton
            testId="search-toggle-case"
            label="Match case"
            pressed={caseSensitive}
            onToggle={() => changeCriteria({ caseSensitive: !caseSensitive })}
            Icon={CaseSensitive}
          />
          <ToggleButton
            testId="search-toggle-word"
            label="Match whole word"
            pressed={wholeWord}
            onToggle={() => changeCriteria({ wholeWord: !wholeWord })}
            Icon={WholeWord}
          />
          <ToggleButton
            testId="search-toggle-regex"
            label="Use regular expression"
            pressed={regex}
            onToggle={() => changeCriteria({ regex: !regex })}
            Icon={Regex}
          />
          <ToggleButton
            testId="search-filter-toggle"
            label="Toggle include/exclude filters"
            pressed={filtersOpen}
            dot={!filtersOpen && hasGlobs}
            onToggle={() => setFiltersOpen((open) => !open)}
            Icon={SlidersHorizontal}
          />
        </div>
        {filtersOpen ? (
          // Persistent labels (Explorer section-header style): two filled
          // glob boxes are otherwise anonymous — placeholder text vanishes
          // on input, and only row order would say which glob narrows and
          // which excludes. The nested <label> carries the accessible name.
          <div className="flex flex-col gap-1.5">
            <label className="flex flex-col gap-0.5">
              <SectionLabel className="px-0.5">Files to include</SectionLabel>
              <input
                type="text"
                data-testid="search-include"
                placeholder="e.g. *.md"
                value={includeGlob}
                onChange={(event) => changeCriteria({ includeGlob: event.target.value })}
                spellCheck={false}
                className="rounded border border-line bg-bg px-1.5 py-1 text-[12px] text-ink outline-none placeholder:text-subtle focus:border-ink"
              />
            </label>
            <label className="flex flex-col gap-0.5">
              <SectionLabel className="px-0.5">Files to exclude</SectionLabel>
              <input
                type="text"
                data-testid="search-exclude"
                placeholder="e.g. drafts/**"
                value={excludeGlob}
                onChange={(event) => changeCriteria({ excludeGlob: event.target.value })}
                spellCheck={false}
                className="rounded border border-line bg-bg px-1.5 py-1 text-[12px] text-ink outline-none placeholder:text-subtle focus:border-ink"
              />
            </label>
          </div>
        ) : null}
        <div className="flex items-center gap-1.5 px-0.5 text-[12px] text-subtle">
          <div role="status" className="min-w-0 flex-1">
            {shown.status === "idle" ? null : shown.status === "searching" ||
              shown.status === "updating" ||
              keptLong ? (
              <span data-testid="search-spinner" className="flex items-center gap-1.5">
                <span aria-hidden className="size-2 animate-pulse rounded-full bg-accent" />
                {model.status === "updating" ? "Updating workspace…" : "Searching…"}
              </span>
            ) : (
              <span data-testid="search-summary">
                {suggestions.length
                  ? `No text matches · ${counted(suggestions.length, "filename suggestion")}`
                  : shown.totalMatches === 0
                    ? "No results"
                    : `${shown.totalMatches} result${shown.totalMatches === 1 ? "" : "s"} in ${placesLabel(shown.groups)}`}
                {selectedFile && <span className="sr-only"> {selectedFile.path}</span>}
              </span>
            )}
          </div>
          {groupCount > 1 ? (
            <button
              type="button"
              data-testid="search-collapse-all"
              aria-label={allCollapsed ? "Expand all results" : "Collapse all results"}
              title={allCollapsed ? "Expand all" : "Collapse all"}
              onClick={() =>
                setCollapsed(
                  allCollapsed ? new Set() : new Set(windowedGroups.map((group) => group.path)),
                )
              }
              className="grid size-5 shrink-0 place-items-center rounded text-subtle transition-colors hover:bg-hover hover:text-ink"
            >
              {allCollapsed ? (
                <ChevronsUpDown size={12} aria-hidden />
              ) : (
                <ChevronsDownUp size={12} aria-hidden />
              )}
            </button>
          ) : null}
        </div>
      </div>

      {shown.limitHit ? (
        <div
          data-testid="search-cap-notice"
          className="border-b border-line bg-panel-2 px-3 py-1.5 text-[12px] text-warning"
        >
          Showing the first {RESULT_CAP} matches. Narrow your search to see more.
        </div>
      ) : null}

      {model.notice ? (
        <div
          data-testid="search-policy-notice"
          role="status"
          className="border-b border-line bg-panel-2 px-3 py-1.5 text-[12px] text-warning"
        >
          {model.notice}
        </div>
      ) : null}

      {shown.status === "idle" ? (
        <EmptyState icon={Search} title="Search files and chats" />
      ) : props.names && suggestions.length > 0 ? (
        <NameSuggestions
          suggestions={suggestions}
          selected={selectedIndex}
          onOpen={props.names.onOpen}
        />
      ) : shown.status === "complete" && shown.totalMatches === 0 ? (
        <EmptyState
          data-testid="search-empty-state"
          picture={EMPTY_ART.search}
          title={`No files or chats match "${shown.query}".`}
        >
          {narrowed ? (
            <SecondaryButton
              size="compact"
              className="inline-flex items-center gap-1.5"
              onClick={() => {
                // The search runs again at once and this state unmounts with
                // the button, so focus goes where the person keeps searching.
                inputRef.current?.focus();
                changeCriteria({
                  caseSensitive: false,
                  wholeWord: false,
                  regex: false,
                  includeGlob: "",
                  excludeGlob: "",
                });
              }}
            >
              <X size={12} aria-hidden />
              Clear filters
            </SecondaryButton>
          ) : null}
        </EmptyState>
      ) : (
        <ul
          data-testid="search-results"
          aria-busy={kept || undefined}
          className={`m-0 min-h-0 flex-1 list-none space-y-2 overflow-y-auto p-1.5 ${keptLong ? "opacity-60" : ""}`}
        >
          {windowedGroups.map((group, groupIndex) => (
            <FileGroup
              key={group.path}
              group={group}
              collapsed={collapsed.has(group.path)}
              showAll={showAllGroups.has(group.path)}
              selectedEntryIndex={
                selectedFlat?.groupIndex === groupIndex ? selectedFlat.entryIndex : -1
              }
              onToggle={(path) =>
                setCollapsed((current) => {
                  const next = new Set(current);
                  if (next.has(path)) next.delete(path);
                  else next.add(path);
                  return next;
                })
              }
              onShowAll={(path) => setShowAllGroups((current) => new Set(current).add(path))}
              onOpen={props.onOpenResult}
            />
          ))}
          {hiddenGroupCount > 0 ? (
            <li>
              <button
                type="button"
                data-testid="search-show-more-files"
                onClick={() => setGroupWindow((current) => current + GROUP_WINDOW_STEP)}
                className="dohc-focus-row flex h-7 w-full items-center rounded-md px-1.5 text-left text-[12px] text-subtle transition-colors hover:bg-hover hover:text-ink"
              >
                Show {hiddenGroupCount} more
              </button>
            </li>
          ) : null}
        </ul>
      )}
    </div>
  );
}
