import { isCanvasBackground } from "@dohc/workspace-contracts/canvas";
import { insideFolders } from "./fileScope";
import { Link2 } from "lucide-react";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import {
  AppWindow,
  LayoutGrid,
  MessageCircle,
  ArrowLeft,
  CalendarDays,
  ChevronRight,
  Eye,
  Files,
  FolderPlus,
  Globe,
  HardDrive,
  PanelTop,
  PanelsTopLeft,
  Plus,
  Search,
  SquareKanban,
  Table2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { nextLinkNavigation, type ScrollTarget } from "../MarkdownView";
import { bridge } from "../bridge";
import { activityAffectsFiles } from "../../ipc/bridgeConstants";
import { createActivityCoalescer } from "../workspaceActivityCoalescer";
import {
  HELD_COLLECTIONS_REFUSALS,
  isUnanswered,
  isWorkspaceUpdatingError,
  KEEPABLE_COLLECTIONS_REFUSALS,
  readCollectionsRefusal,
} from "../../ipc/errorWords";
import { KeepTablesHere } from "./keepTablesHere";
import { useRequestSequence } from "../useRequestSequence";
import { boardGroup } from "../transactionalCollectionModel";
import { ipcErrorMessage } from "../ipcError";
import { watchRecords } from "../lastRows";
import { refuse } from "../reducedMotion";
import { dialogPanel, Overlay } from "../Overlay";
import { basenameOf, dirnameOf } from "../path";
import { foldCase } from "../workbench/quick-open-rank";
import { fittedPageName, pageFileStem } from "../workbench/new-file-name";
import { CanvasArtwork, CanvasFileIcon } from "./CanvasArtwork";
import { createMarkdown } from "./CanvasFooter";
import { normalizeBrowserUrl } from "./browserUrl";
import { useRevisionChange } from "../workspace/useRevisionChange";
import { useWorkspaceQuery, type WorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { calendarDate } from "../collections/calendarDateChoice";
import { isComposingKey } from "../ui/keys";
import { useWorkspaceSession, type WorkspaceSession } from "../workspace/workspaceSession";
import { importCanvasFiles } from "./canvasImport";
import {
  containingFolder,
  findContent,
  findRecords,
  HomeUpdating,
  MOST_RECORD_SEARCH,
  recordSource,
  widgetLocations,
  sourceKey,
  type WidgetLocation,
  isCanvasFolder,
  readApps,
  readTables,
  type LibraryItem,
} from "./canvasLibrary";
import { canvasFolderLabel } from "./canvasPages";
import { type Layout, resolveCardsReporting, workReferences, canvasFolder } from "./canvasStore";
import {
  listNames,
  planList,
  reportLeftBehind,
  type ListKind,
  type ListPlan,
  type TableSource,
} from "./canvasNewList";
import type { CanvasContext, Source } from "./types";
import "./add.css";

const relinkSections = [
  { name: "Library", icon: LayoutGrid },
  { name: "Files", icon: Files },
  { name: "Table", icon: Table2 },
  { name: "Board", icon: SquareKanban },
  { name: "Calendar", icon: CalendarDays },
] as const;
const sections = [...relinkSections, { name: "Browser", icon: Globe }] as const;

// A search's last answer, while the next words are searched. It goes when a
// search fails, the box is emptied, or the home changes.
function useLastAnswer<T>(
  session: WorkspaceSession,
  phrase: string,
  { value, error }: Pick<WorkspaceQuery<T>, "value" | "error">,
): T | undefined {
  const [last, keep] = useState<{
    session: WorkspaceSession;
    value: T;
    failed: boolean;
  }>();
  if (value !== undefined && value !== last?.value) {
    keep({ session, value, failed: false });
  } else if (last && (!phrase || last.session !== session)) {
    keep(undefined);
  } else if (last && error !== null && !last.failed) {
    // A retry clears the error but not the answer from before it.
    keep({ ...last, failed: true });
  }
  return value === undefined && error === null && !last?.failed ? last?.value : undefined;
}

const recordKey = (item: LibraryItem) => sourceKey(item.source, item.recordId);
// Rows stay in place, with their newest match, and new ones come after them.
function withNew(shown: LibraryItem[], more: LibraryItem[]) {
  return [...new Map([...shown, ...more].map((item) => [recordKey(item), item])).values()];
}

function NewBrowser({
  ctx,
  close,
  initial = "",
}: {
  ctx: CanvasContext;
  close: () => void;
  initial?: string;
}) {
  const [address, setAddress] = useState(initial);
  const [incognito, setIncognito] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  return (
    <form
      className="cv-list-form"
      onSubmit={(event) => {
        event.preventDefault();
        const result = normalizeBrowserUrl(address);
        if (!result.ok) {
          refuse(field.current);
          return setError(result.error);
        }
        ctx.open({
          kind: "browser",
          url: result.url,
          profile: incognito ? "incognito" : "default",
        });
        close();
      }}
    >
      <label>
        Web address
        <input
          ref={field}
          autoFocus
          placeholder="example.com"
          value={address}
          onChange={(event) => {
            setAddress(event.target.value);
            setError("");
          }}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <footer>
        <label className="cv-browser-incognito">
          <input
            type="checkbox"
            checked={incognito}
            onChange={(event) => setIncognito(event.target.checked)}
          />
          Incognito
        </label>
        <button type="submit" disabled={!address.trim()}>
          Open
        </button>
      </footer>
    </form>
  );
}

// Quick add opens Apps on its own. The Library already lists every app, so it has no category.
type Section = (typeof sections)[number]["name"] | "Apps";
type Conversation = { thread: string; message?: string; room?: string };
type ConversationItem = { conversation: Conversation; title: string; detail: string };
type RecallQueue = { session: WorkspaceSession; active: number; resume?: () => void };
type PickerProps = {
  onThread?: (mode: "new-thread" | "link-thread") => void;
  ctx: CanvasContext;
  close: () => void;
  search?: boolean;
  initialSection?: Section | { address: string };
  onOpenCanvas?: (folder: string) => void;
  findCanvases?: readonly Layout[];
  // `match`: where a Search match in the widget's file lands.
  onOpenWidget?: (location: WidgetLocation, match?: ScrollTarget) => void;
  onOpenConversation?: (target: Conversation) => void;
  deletedFolders?: ReadonlySet<string>;
  onBrowseFiles?: () => void;
  filePath?: string;
  // `landed` lets the file say a match has landed, so the preview is its own again.
  preview?: (path: string, match?: ScrollTarget, landed?: (nonce: number) => void) => ReactNode;
  // Choose again needs a work reference. A browser and the canvas's own Room have none.
  relink?: boolean;
};

function NewFolder({
  ctx,
  folder,
  done,
}: {
  ctx: CanvasContext;
  folder: string;
  done: (path?: string) => void;
}) {
  const [name, setName] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function create() {
    const leaf = name.trim();
    if (!leaf || busy) return;
    if (leaf === "." || leaf === ".." || /[\\/]/.test(leaf)) {
      refuse(field.current);
      setError("Enter a single folder name.");
      return;
    }
    setBusy(true);
    try {
      const result = await bridge().createWorkspaceFolder({
        workspaceId: ctx.workspaceId,
        relativePath: folder ? `${folder}/${leaf}` : leaf,
        exclusive: true,
      });
      ctx.refresh();
      if (field.current) done(result.path);
    } catch (cause) {
      if (!field.current) {
        ctx.report("Could not create the folder.", cause);
        return;
      }
      if (!isUnanswered(cause)) refuse(field.current);
      setError(ipcErrorMessage(cause, "Could not create the folder."));
      setBusy(false);
    }
  }
  return (
    <form
      className="cv-folder-form"
      // Escape cancels the new folder, not the whole Library.
      data-edit-in-place
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || busy) return;
        event.preventDefault();
        done();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <div className="flex items-center gap-2">
        <input
          ref={field}
          autoFocus
          aria-label="Folder name"
          placeholder="Folder name"
          value={name}
          disabled={busy}
          onChange={(event) => {
            setName(event.target.value);
            setError("");
          }}
        />
        <button type="button" disabled={busy} onClick={() => done()}>
          Cancel
        </button>
        <button type="submit" disabled={busy || !name.trim()}>
          Create
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

function NewList({
  ctx,
  kind,
  name,
  busy,
  setMaking,
  onKept,
  done,
}: {
  ctx: CanvasContext;
  kind: ListKind;
  name: string;
  busy: boolean;
  setMaking: (name: string) => void;
  onKept: () => void;
  done: () => void;
}) {
  const session = useWorkspaceSession();
  const { taken, make: makeList } = listNames(ctx, session);
  // Without a search, start from a free name, selected, so Enter creates the list.
  const [draft, setDraft] = useState(() => {
    let free = "Tasks";
    for (let n = 2; !name && taken(free); n++) free = `Tasks ${n}`;
    return name || free;
  });
  const [error, setError] = useState<unknown>(null);
  const field = useRef<HTMLInputElement>(null);
  const [retry, setRetry] = useState<ListPlan>();
  const refusal = readCollectionsRefusal(error);
  const held = !!refusal && HELD_COLLECTIONS_REFUSALS.includes(refusal.kind);
  const requests = useRequestSequence([ctx.workspaceId, ctx.folder]);
  const make = (plan: ListPlan) => makeList(plan).then(({ source }) => source);
  /** Puts a list on the canvas, or says why not, after its form was closed. */
  async function finish(plan: ListPlan, made: Promise<TableSource>) {
    const [list] = await Promise.allSettled([made]);
    const { name } = plan.definition.tables[0]!;
    if (ctx.appEdits?.live.current === false) return reportLeftBehind(name, ctx.title);
    ctx.refresh();
    if (list.status === "fulfilled") return ctx.placeLater?.(list.value);
    ctx.report(
      `Couldn’t create ${name}.`,
      list.reason,
      () => void finish(plan, make(plan)),
      "canvas-new-list:" + plan.definition.datasetId,
    );
  }
  async function create() {
    if (busy || held) return;
    // An interrupted create may have already written files. Only the identical definition can finish it.
    const plan = retry ?? planList(kind, draft, taken, bridge().platform);
    if ("error" in plan) {
      refuse(field.current);
      return setError(plan.error);
    }
    const token = requests.next();
    setMaking(plan.definition.tables[0]!.name);
    setError(null);
    const made = make(plan);
    // Leaving the home can end this before React says the form is gone.
    const left = () => !requests.isCurrent(token) || ctx.appEdits?.live.current === false;
    try {
      const source = await made;
      if (left()) return void finish(plan, made);
      ctx.refresh();
      // Only a table has a first row to type in.
      ctx.open(source, undefined, kind === "table" ? "edit" : undefined);
      done();
    } catch (cause) {
      if (left()) return void finish(plan, made);
      ctx.refresh();
      setRetry(plan);
      setError(cause);
      if (!isUnanswered(cause)) refuse(field.current);
      setMaking("");
    }
  }
  return (
    <form
      className="cv-list-form"
      // planList says what to fix in the form's own alert, not the browser's bubble.
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <label>
        Name
        <input
          ref={field}
          autoFocus
          required
          value={draft}
          disabled={busy}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            setDraft(event.target.value);
            setRetry(undefined);
            setError(null);
          }}
        />
      </label>
      {error !== null && (
        <p role="alert">
          {typeof error === "string"
            ? error
            : refusal
              ? refusal.words
              : ipcErrorMessage(error, "Couldn’t create the list.")}
          {refusal && KEEPABLE_COLLECTIONS_REFUSALS.includes(refusal.kind) && (
            <KeepTablesHere
              ctx={ctx}
              onKept={() => {
                setError(null);
                onKept();
              }}
            />
          )}
        </p>
      )}
      <footer>
        <button type="submit" disabled={busy || held}>
          <Plus size={15} />
          {busy ? "Creating…" : retry && error ? "Try again" : "Create"}
        </button>
      </footer>
    </form>
  );
}

const markdown: LibraryItem = {
  title: "Note",
  detail: "",
  source: { kind: "file", path: "Untitled.md" },
};

// Keep the original spelling for names. A file such as plan.md isn't a command.
function listSuggestion(query: string): { kind: ListKind; name: string } | undefined {
  const text = query.replace(/^new\s+/i, "");
  const prefix = /^(lists?|tables?|boards?|kanban|calendars?)(?:\s+(.+))?$/i.exec(text);
  const suffix = prefix ? null : /^(.+?)\s+(lists?|tables?|boards?|kanban|calendars?)$/i.exec(text);
  const word = prefix?.[1] ?? suffix?.[2];
  if (!word) {
    const task = /^tasks?(?:\s+(.+))?$/i.exec(text);
    return task ? { kind: "table", name: task[1] ?? "" } : undefined;
  }
  const kind = /^(board|kanban)/i.test(word)
    ? "board"
    : /^calendar/i.test(word)
      ? "calendar"
      : "table";
  // “Shopping list” is a natural name. “New board Spring Fair” names the board Spring Fair.
  const name = suffix ? (/^lists?$/i.test(word) ? text : suffix[1]!) : (prefix?.[2] ?? "");
  return { kind, name };
}

export function CanvasAdd({
  onThread,
  ctx,
  close,
  onBrowseFiles,
  filePath,
  preview,
  search: spotlight,
  initialSection,
  onOpenCanvas,
  findCanvases,
  onOpenWidget,
  onOpenConversation,
  deletedFolders,
  relink,
}: PickerProps) {
  const [section, setSection] = useState<Section>(
    filePath
      ? "Files"
      : typeof initialSection === "object"
        ? "Library"
        : (initialSection ?? "Library"),
  );
  const [folder, setFolder] = useState(filePath ? dirnameOf(filePath) : "");
  const [selection, select] = useState<string | LibraryItem | undefined>(filePath);
  // Where Search's match is in the file being previewed. Once the preview has landed on it, the
  // preview is its own again, and Add to canvas still lands the widget there.
  const [match, setMatch] = useState<ScrollTarget & { landed?: boolean }>();
  const matchLanded = useCallback(
    (nonce: number) => setMatch((now) => (now?.nonce === nonce ? { ...now, landed: true } : now)),
    [],
  );
  const info = typeof selection === "object" ? selection : undefined;
  const selectedRecord = info && recordSource(info);
  const selected = typeof selection === "string" ? selection : info?.source.path;
  const [expandedSources, expandSources] = useState(false);
  const [choosing, choose] = useState<{
    source: Extract<Source, { kind: "table" }>;
    query: string;
  }>();
  const [filter, setFilter] = useState(
    typeof initialSection === "object" ? initialSection.address : "",
  );
  const [creating, setCreating] = useState(false);
  const [drafted, setDraft] = useState<ListKind | "browser" | undefined>(
    typeof initialSection === "object" ? "browser" : undefined,
  );
  // The name of the list being made. A new home's files are recorded first, so it can take a while.
  const [making, setMaking] = useState("");
  const savingList = making !== "";
  const leave = () => {
    if (savingList) ctx.notice(`${making} goes on ${ctx.title} when it’s ready.`);
    close();
  };
  const [limit, setLimit] = useState(60);
  const session = useWorkspaceSession();
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const apps = useWorkspaceQuery(session, {
    key: "apps",
    load: () => readApps(ctx.workspaceId),
  });
  const tables = useWorkspaceQuery(session, {
    key: "tables",
    load: (signal) => readTables(ctx.workspaceId, signal),
  });
  const covers = useMemo(
    () => new Set(ctx.files.filter((f) => f.path.endsWith("/cover.png")).map((f) => f.path)),
    [ctx.files],
  );
  const query = filter.trim();
  const needle = foldCase(query);
  const references = useMemo(
    () =>
      [...new Set(workReferences(findCanvases?.flatMap((layout) => layout.cards) ?? []))].sort(),
    [findCanvases],
  );
  const places = useWorkspaceQuery(session, {
    key: JSON.stringify(references),
    manual: !references.length,
    load: () => resolveCardsReporting(ctx.workspaceId, references),
  });
  // True from the first render, before the read starts.
  const locating = !!references.length && !places.value && places.error === null;
  // A workspace change reads again but keeps what is shown, so the open
  // Library does not empty and refill while someone browses it.
  useRevisionChange(ctx.revision, () => {
    void apps.retry();
    void tables.retry();
    if (references.length) void places.retry();
  });
  const locations = useMemo(
    () => widgetLocations(findCanvases ?? [], places.value?.sources),
    [findCanvases, places.value],
  );
  const phrase = spotlight ? query : "";
  const library = section === "Library" && !choosing;
  const recordSearch = library && !relink ? query : phrase;
  // Ignore tab order and layout edits. A deleted or restored canvas changes
  // which conversations and records can compete for the first 50 results.
  const channelWireIds =
    findCanvases?.flatMap(({ roomId }) => (roomId ? [roomId] : [])).sort() ?? [];
  const excludedRoots = [...(deletedFolders ?? [])].sort();
  const recallScope = JSON.stringify([channelWireIds, excludedRoots]);
  // Anything that changes in the home, or in which canvases it has, may end a
  // conversation or record. So an answer is kept for the next words only while
  // this is what it was when its search began.
  const [asOf, setAsOf] = useState({ scope: recallScope });
  if (asOf.scope !== recallScope) setAsOf({ scope: recallScope });
  const canRecall = !!onOpenConversation && phrase.length <= 512 && /[\p{L}\p{N}]/u.test(phrase);
  const recalls = useRef<RecallQueue>({ session, active: 0 });
  const recall = useWorkspaceQuery(session, {
    key: JSON.stringify([phrase, recallScope, canRecall]),
    manual: true,
    load: async (signal) => {
      // One slow IPC reply shouldn't block Find. Beyond two, wait here so each
      // prefix doesn't queue a shared-channel sync. A newer read aborts the waiter.
      if (recalls.current.session !== session) recalls.current = { session, active: 0 };
      const queue = recalls.current;
      if (queue.active === 2) {
        await new Promise<void>((resolve) => {
          queue.resume = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        signal.throwIfAborted();
      }
      queue.active++;
      try {
        const answer = await bridge().workspaceSearch({
          workspaceId: ctx.workspaceId,
          query: phrase,
          surfaces: ["chat", "record"],
          channelWireIds,
          excludedRoots,
          includeNeighbors: false,
          limit: 50,
        });
        return { ...answer, asOf };
      } finally {
        queue.active--;
        queue.resume?.();
        queue.resume = undefined;
      }
    },
  });
  const keptRecall = useLastAnswer(session, phrase, recall);
  const lastRecall = keptRecall?.asOf === asOf ? keptRecall : undefined;
  const content = useWorkspaceQuery(session, {
    key: phrase,
    manual: true,
    load: (signal) => findContent(ctx.workspaceId, phrase, signal),
  });
  const lastContent = useLastAnswer(session, phrase, content);
  const searchingText = !!phrase && phrase.length <= 1000 && !content.value && !content.error;
  // Until the new words are searched, the last matches that also hold them stay.
  const matched = useMemo(() => {
    if (!searchingText || !lastContent) return content.value;
    const text = phrase.toLowerCase();
    const { files, lines } = lastContent;
    return {
      files: new Map([...files].filter(([, line]) => line.toLowerCase().includes(text))),
      lines,
    };
  }, [content.value, lastContent, phrase, searchingText]);
  // Table records live outside the search index, so each table answers for its own.
  const canFindRecords =
    !!recordSearch &&
    recordSearch.length <= MOST_RECORD_SEARCH &&
    !tables.error &&
    !!tables.value?.some((table) => spotlight || table.canPlaceRecord);
  // What the tables that have answered hold, while others still search, and
  // what tables held for the words typed before these.
  const [soFar, setSoFar] = useState<{
    session: WorkspaceSession;
    phrase: string;
    asOf: { scope: string };
    items: LibraryItem[];
    before: LibraryItem[];
  }>();
  const records = useWorkspaceQuery(session, {
    key: recordSearch,
    manual: true,
    load: async (signal) => {
      const answer = await findRecords(
        ctx.workspaceId,
        recordSearch,
        (table) =>
          !insideFolders(deletedFolders, table.source.path) &&
          (!!spotlight || !!table.canPlaceRecord),
        signal,
        (items) => {
          if (signal.aborted) return;
          setSoFar((last) => ({
            session,
            phrase: recordSearch,
            asOf,
            items,
            before: last?.asOf === asOf ? last.before : [],
          }));
        },
      );
      if (!signal.aborted)
        setSoFar({ session, phrase: recordSearch, asOf, items: answer.items, before: [] });
      return answer;
    },
  });
  if (soFar && (!recordSearch || soFar.session !== session || records.error !== null)) {
    setSoFar(undefined);
  } else if (soFar && soFar.phrase !== recordSearch) {
    const before = soFar.asOf === asOf ? withNew(soFar.before, soFar.items) : [];
    setSoFar(
      before.length ? { session, phrase: recordSearch, asOf, items: [], before } : undefined,
    );
  }
  const foundRecords = useMemo(() => {
    if (!canFindRecords) return;
    const last = records.value?.items;
    if (!soFar || (last && !records.pending)) return last;
    // A new search keeps the last one's records in place and adds what has answered since.
    if (last) return withNew(last, soFar.items);
    if (soFar.asOf !== asOf) return soFar.items;
    // New words keep the records that also hold them, in tables still listed.
    const listed = new Set(tables.value?.map((table) => sourceKey(table.source)));
    const older = soFar.before.filter(
      ({ found, source }) =>
        found && foldCase(found).includes(needle) && listed.has(sourceKey(source)),
    );
    return withNew(older, soFar.items);
  }, [canFindRecords, records.value, records.pending, soFar, asOf, needle, tables.value]);
  // A preview follows the exact result. Losing that result must never turn Add into a list placement.
  if (info?.recordId !== undefined) {
    const current = foundRecords?.find((item) => recordKey(item) === recordKey(info));
    if (!current || (selectedRecord && !current.canPlaceRecord) || records.error) select(undefined);
    else if (current !== info) select(current);
  }
  useEffect(() => {
    if (!phrase && !canFindRecords) return;
    const searchWork = () => {
      if (phrase.length > 1000) return;
      if (phrase) void content.retry();
      if (canRecall) void recall.retry();
      if (canFindRecords) void records.retry();
    };
    const timer = setTimeout(searchWork, 150);
    // A note can settle after the first search has already finished.
    const refresh = createActivityCoalescer(searchWork);
    const changed = () => setAsOf((now) => ({ ...now }));
    // Table records change without a word from the workspace.
    const refreshRecords = createActivityCoalescer(() => void records.retry());
    const stopRecords = watchRecords(ctx.workspaceId, () => {
      changed();
      if (canFindRecords) refreshRecords.schedule();
    });
    const stop = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== ctx.workspaceId) return;
      changed();
      if (activityAffectsFiles(event) || (canRecall && event.chatChanged)) refresh.schedule();
    });
    return () => {
      clearTimeout(timer);
      refresh.cancel();
      refreshRecords.cancel();
      stop();
      stopRecords();
    };
  }, [
    phrase,
    recordSearch,
    content.retry,
    ctx.workspaceId,
    canRecall,
    recall.retry,
    canFindRecords,
    records.retry,
  ]);
  // Refused while a new home is recorded. The activity that ends it searches again.
  const contentWaits = content.error instanceof HomeUpdating;
  const recallWaits = isWorkspaceUpdatingError(recall.error);
  const recording = contentWaits || recallWaits;
  const searching =
    searchingText ||
    (canRecall && !recall.value && !recall.error) ||
    (canFindRecords && !records.value && !records.error);
  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  }, [needle]);
  const browsing = section === "Files";
  const suggest = library && !spotlight && !relink;
  const note = suggest
    ? /^(?:new\s+)?(?:markdown|md|notes?|pages?)(?:\s+(.+))?$/i.exec(query)
    : null;
  const noteTitle = note?.[1]?.replace(/\.md$/i, "");
  const noteName = noteTitle ? pageFileStem(noteTitle, bridge().platform, "") : "";
  const showMarkdown =
    library && !spotlight && (!needle || !!note || /^(note|markdown|md)$/.test(needle));
  const showThreads =
    onThread &&
    suggest &&
    (!needle || /^(?:(?:new|link|agent) )?(?:threads?|t3|t3 code)$/.test(needle));
  const showRoom = suggest && (!needle || /^(rooms?|chat)$/.test(needle));
  const address = /^(?:https?:\/\/|localhost:)\S+$/i.test(query) ? query : "";
  const showBrowser =
    suggest && (address || /^(?:new )?(?:browsers?|web|web ?pages?|websites?)$/.test(needle));
  const showImport = suggest && /^(?:import(?: files?)?|files?|from device)$/.test(needle);
  const suggestion = suggest && !note ? listSuggestion(query) : undefined;
  const layout =
    choosing?.source.view?.kind ??
    (section === "Board" ? "board" : section === "Calendar" ? "calendar" : null);
  const listKind: ListKind | null = section === "Table" ? "table" : layout;
  const choosingFor =
    choosing &&
    tables.value?.find(
      ({ source }) =>
        source.kind === "table" &&
        source.datasetId === choosing.source.datasetId &&
        source.tableId === choosing.source.tableId,
    );
  const folderTitle = ctx.canvasTitles?.get(folder) ?? (basenameOf(folder) || "All files");
  // Each file's name, folder, searchable text and whether a deleted canvas
  // holds it, worked out once per listing rather than on every keystroke.
  const fileIndex = useMemo(
    () =>
      ctx.files.flatMap(({ path }) => {
        const title = basenameOf(path);
        const parent = dirnameOf(path);
        if (title === "canvas.dohc.json" && isCanvasFolder(parent)) return [];
        if (isCanvasBackground(path)) return [];
        const detail = ctx.canvasTitles?.get(parent) ?? parent;
        return [
          {
            path,
            title,
            parent,
            detail,
            folded: foldCase(`${title} ${detail} ${path}`),
            inDeleted: insideFolders(deletedFolders, path),
          },
        ];
      }),
    [ctx.files, ctx.canvasTitles, deletedFolders],
  );
  const { list, sourceCount } = useMemo(() => {
    const items: (
      | LibraryItem
      | ConversationItem
      | { folder: string; title: string; canvas?: boolean }
    )[] = [];
    const implementation = new Set<string>();
    const grouped: LibraryItem[] = [];
    const excerpts: LibraryItem[] = [];
    // A deleted canvas stays out of Search, with everything in its folder.
    const hidden = (path: string) => insideFolders(deletedFolders, path);
    const inScope = (path: string) =>
      !browsing || (needle ? !folder || path.startsWith(`${folder}/`) : dirnameOf(path) === folder);
    const matches = (path: string, label: string) =>
      inScope(path) && (!needle || foldCase(`${label} ${path}`).includes(needle));
    if (spotlight && onOpenCanvas && findCanvases) {
      for (const { id, title } of findCanvases) {
        const path = canvasFolder(id);
        if (!hidden(path) && matches(path, title))
          items.push({ folder: path, title, canvas: true });
      }
    }
    if (browsing) {
      for (const path of ctx.folders) {
        const title = ctx.canvasTitles?.get(path) ?? basenameOf(path);
        if (path && path !== "." && matches(path, title)) items.push({ folder: path, title });
      }
      items.sort(
        (a, b) =>
          Number("folder" in b && b.folder === ctx.folder) -
            Number("folder" in a && a.folder === ctx.folder) || a.title.localeCompare(b.title),
      );
    }
    for (const item of [...(apps.value ?? []), ...(tables.value ?? [])]) {
      if (library && hidden(item.source.path)) continue;
      if (library) for (const path of item.sourceFiles ?? []) implementation.add(path);
      if (section === "Apps" && item.source.kind !== "app") continue;
      if ((section === "Table" || layout) && item.source.kind !== "table") continue;
      const namedTable =
        item.source.kind === "table" &&
        suggestion?.name &&
        foldCase(item.title) === foldCase(suggestion.name);
      const view = namedTable ? suggestion.kind : layout;
      if (view && view !== "table" && item.source.kind === "table") {
        const fields =
          item.fields?.filter((field) => view === "board" || field.type === "date") ?? [];
        if (!fields.length) {
          if (namedTable) items.push(item);
          continue;
        }
        if (choosingFor) {
          if (item !== choosingFor) continue;
          for (const field of fields) {
            if (!matches("", field.name)) continue;
            items.push({
              title: field.name,
              detail: item.title,
              source: { ...item.source, view: { kind: view, field: field.fieldId } },
            });
          }
          continue;
        }
        if (namedTable || matches(item.source.path, `${item.title} ${item.detail}`)) {
          items.push({
            ...item,
            source: {
              ...item.source,
              view: {
                kind: view,
                field:
                  view === "board"
                    ? boardGroup(fields)
                    : fields.length === 1
                      ? fields[0]!.fieldId
                      : undefined,
              },
            },
          });
        }
        continue;
      }
      if (browsing && !needle && containingFolder(item) !== folder) continue;
      if (needle && !namedTable && !matches(item.source.path, `${item.title} ${item.detail}`))
        continue;
      items.push(item);
    }
    const ranked: (ConversationItem | LibraryItem)[] = [];
    const recordPaths = new Set<string>();
    const recalled = recall.value ?? lastRecall;
    if (canRecall && recalled) {
      // Until the new words are searched, the last matches that also hold them stay.
      const matching = (...texts: string[]) =>
        !!recall.value || texts.some((text) => foldCase(text).includes(needle));
      const visible = new Set(fileIndex.filter((file) => !file.inDeleted).map((file) => file.path));
      const rooms = new Map(findCanvases?.map((layout) => [layout.roomId, layout.title]));
      for (const hit of recalled.results) {
        if (hit.kind === "record" && hit.path && visible.has(hit.path)) {
          const name = hit.matchedFields?.find((field) => /^(name|title)$/i.test(field.name));
          const fields = hit.matchedFields
            ?.filter((field) => field !== name)
            .map((field) => field.name + " · " + field.value)
            .join(", ");
          const title = name?.value || hit.title;
          const excerpt = foldCase(hit.snippet).includes(needle)
            ? hit.snippet
            : fields || hit.snippet;
          if (!matching(title, excerpt)) continue;
          recordPaths.add(hit.path);
          ranked.push({
            title,
            detail:
              hit.collectionPath && hit.collectionPath !== "."
                ? "Record · " + basenameOf(hit.collectionPath)
                : "Record",
            excerpt,
            source: { kind: "file", path: hit.path },
          });
        } else if (hit.kind === "chat" && hit.threadId) {
          if (!matching(hit.snippet || hit.title)) continue;
          const room = hit.channelWireId && rooms.get(hit.channelWireId);
          const comment =
            hit.linkedFilePath && visible.has(hit.linkedFilePath)
              ? basenameOf(hit.linkedFilePath)
              : undefined;
          if (!room && !comment) continue;
          ranked.push({
            title: hit.snippet || hit.title,
            detail: room ? "Room · " + room : "Comment · " + comment,
            conversation: {
              thread: hit.threadId,
              message: hit.messageId,
              room: room ? hit.channelWireId : undefined,
            },
          });
        }
      }
    }
    if (browsing || library) {
      const requested = noteTitle && (noteTitle + ".md").normalize();
      const literalName = requested?.toLowerCase();
      const cleanedName = noteName && foldCase(noteName + ".md");
      const fittedName = noteName && foldCase(fittedPageName(noteName, bridge().platform));
      const literalNotes: LibraryItem[] = [];
      const shortenedNotes: LibraryItem[] = [];
      for (const { path, title, parent, detail, folded, inDeleted } of fileIndex) {
        if (library && inDeleted) continue;
        if (recordPaths.has(path)) continue;
        if (library && !spotlight && !needle && parent !== ctx.folder && parent) continue;
        const literalNote = literalName && title.normalize().toLowerCase() === literalName;
        const foldedTitle = noteName && foldCase(title);
        const namedNote = literalNote || (cleanedName && foldedTitle === cleanedName);
        const shortened = !namedNote && fittedName && foldedTitle === fittedName;
        if (!inScope(path)) continue;
        const excerpt = matched?.files.get(path);
        const byName = !needle || namedNote || shortened || folded.includes(needle);
        if (!byName && !excerpt) continue;
        const group = implementation.has(path) && !(needle && foldCase(title).includes(needle));
        const matches = shortened ? shortenedNotes : items;
        const bucket = literalNote ? literalNotes : group ? grouped : byName ? matches : excerpts;
        const untitled = excerpt && /^Untitled(?: \d+)?\.md$/i.test(title);
        const line = byName ? undefined : matched?.lines.get(path);
        bucket.push({
          title: untitled ? excerpt : title,
          excerpt: untitled ? title : excerpt,
          detail,
          source: { kind: "file", path },
          ...(line ? { line } : {}),
        });
      }
      if (requested)
        literalNotes.sort(
          (a, b) =>
            Number(b.title.normalize() === requested) - Number(a.title.normalize() === requested),
        );
      items.unshift(...literalNotes);
      // Enter should still open the full cleaned name when both versions exist.
      items.push(...shortenedNotes);
    }
    if (foundRecords) ranked.push(...foundRecords);
    items.push(...ranked, ...excerpts);
    if (expandedSources) items.push(...grouped);
    const list: typeof items = [];
    for (const item of items) {
      // Prefer the record itself. When only its list is placed, keep opening the list.
      const hits =
        spotlight &&
        "source" in item &&
        (locations.get(recordKey(item)) ??
          (item.recordId !== undefined && locations.get(sourceKey(item.source))));
      if (hits && "source" in item) {
        for (const location of hits) list.push({ ...item, location });
      } else list.push(item);
    }
    return { list, sourceCount: grouped.length };
  }, [
    matched,
    recall.value,
    lastRecall,
    canRecall,
    foundRecords,
    expandedSources,
    locations,
    findCanvases,
    apps.value,
    tables.value,
    spotlight,
    onOpenCanvas,
    deletedFolders,
    ctx.canvasTitles,
    section,
    layout,
    choosingFor,
    browsing,
    library,
    needle,
    noteTitle,
    noteName,
    suggestion?.kind,
    suggestion?.name,
    fileIndex,
    ctx.folders,
    ctx.folder,
    folder,
  ]);

  // A row the keys had reached may go, and they go on from the box.
  const inResults = useRef(false);
  // The arrow keys were pressed for a row they can't be on yet, so Enter may not mean the top one.
  const movedOn = useRef(false);
  useLayoutEffect(() => {
    if (!inResults.current || document.activeElement !== document.body) return;
    inResults.current = false;
    movedOn.current = true;
    search.current?.focus();
  }, [list]);

  // Enter can come before a row knows which widget it opens. The row that was on top then opens
  // once it does, unless the person does something else first.
  const entered = useRef<string>(undefined);
  useEffect(() => {
    const forget = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key === "Enter" && event.repeat) return;
      entered.current = undefined;
    };
    const acts = ["keydown", "pointerdown", "click", "wheel", "blur"];
    for (const act of acts) window.addEventListener(act, forget, true);
    return () => {
      for (const act of acts) window.removeEventListener(act, forget, true);
    };
  }, []);
  // Another home, version or use of this dialog is something else too.
  useLayoutEffect(
    () => () => {
      entered.current = undefined;
    },
    [session, ctx.openVersion?.id, spotlight],
  );
  useEffect(() => {
    if (locating) return;
    // Opening a widget draws its canvas at once, which React allows only after this effect.
    queueMicrotask(() => {
      const wanted = entered.current;
      entered.current = undefined;
      if (!wanted) return;
      const rows = results.current?.querySelectorAll<HTMLButtonElement>(".cv-add-entry") ?? [];
      [...rows].find((row) => row.dataset.row === wanted)?.click();
    });
  }, [locating]);

  // Names that need a second line to tell their entries apart.
  const repeated = useMemo(() => {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const { title } of list) {
      const name = foldCase(title);
      (seen.has(name) ? twice : seen).add(name);
    }
    return twice;
  }, [list]);
  const folderDetails = useMemo(() => {
    const details = new Map<string, string>();
    if (!browsing || spotlight || !repeated.size) return details;
    const folders = list.filter((item) => "folder" in item);
    for (const group of Map.groupBy(folders, ({ title }) => foldCase(title)).values()) {
      if (group.length < 2) continue;
      const byPlace = Map.groupBy(group, ({ folder }) => {
        const parent = dirnameOf(folder);
        const [root] = folder.split("/", 1);
        if (!root || !ctx.canvasTitles?.has(root)) return parent ? "In " + parent : "Home folder";
        const kind = deletedFolders?.has(root)
          ? "Deleted canvas"
          : root === ctx.folder
            ? "Current canvas"
            : "Canvas";
        return parent
          ? kind + " · " + canvasFolderLabel(parent, ctx.canvasTitles)
          : kind + " folder";
      });
      // Even two canvases can share a name. Keep their folder ids out of the label.
      for (const [place, matches] of byPlace)
        matches.forEach(({ folder }, index) => {
          details.set(folder, matches.length === 1 ? place : `${index + 1} · ${place}`);
        });
    }
    return details;
  }, [browsing, spotlight, list, repeated, ctx.canvasTitles, ctx.folder, deletedFolders]);
  // Where an item is kept, with a canvas folder shown by its canvas's name.
  function place(item: LibraryItem) {
    const path = containingFolder(item);
    return canvasFolderLabel(path, ctx.canvasTitles) ?? path;
  }

  function navigate(next: Section, path = "") {
    choose(undefined);
    setSection(next);
    setFolder(path);
    setFilter("");
    select(undefined);
    setCreating(false);
    setDraft(undefined);
    setLimit(60);
  }
  useLayoutEffect(() => {
    if (!creating) search.current?.focus();
  }, [section, folder, selected, creating, choosing, drafted]);

  function add(source: Source, line?: number) {
    if (!spotlight && source.kind === "table" && source.view && !source.view.field) {
      choose({ source, query: filter });
      setFilter("");
      setLimit(60);
      return;
    }
    // Match an unpinned placement while the newly added Date can still be undone.
    if (!choosing && source.kind === "table" && source.view?.kind === "calendar") {
      const date = calendarDate(session, source.datasetId);
      if (
        date &&
        "fieldId" in date &&
        date.tableId === source.tableId &&
        date.fieldId === source.view.field
      )
        source = { ...source, view: { kind: "calendar" } };
    }
    if (line && source.kind === "file")
      ctx.open(source, undefined, undefined, undefined, undefined, {
        path: source.path,
        line,
        nonce: nextLinkNavigation(),
      });
    else ctx.open(source);
    close();
  }
  const refusal = readCollectionsRefusal(tables.error);
  const canKeep = refusal && KEEPABLE_COLLECTIONS_REFUSALS.includes(refusal.kind);
  const queries = [
    ...(section === "Table" || layout ? [] : [apps]),
    ...(section === "Apps" ? [] : [tables]),
  ];
  // Reads refused until a new home's files are recorded, which then run again.
  const waits =
    recording || [...queries, places].some(({ error }) => isWorkspaceUpdatingError(error));
  // A read again after a change keeps its list, so only a first read says Loading.
  const pending = queries.some((query) => query.pending && query.value === undefined);
  const freshKind = listKind ?? suggestion?.kind;
  const existingList =
    suggestion?.name &&
    list.some(
      (item) =>
        "source" in item &&
        item.source.kind === "table" &&
        foldCase(item.title) === foldCase(suggestion.name),
    );
  const canCreateList = !existingList && !choosing && tables.value && tables.error === null;
  const fresh = freshKind && canCreateList && (
    <button
      className="cv-add-entry"
      aria-label={suggestion?.name ? `New ${freshKind}, ${suggestion.name}` : `New ${freshKind}`}
      onClick={() => setDraft(freshKind)}
    >
      <span className="cv-art" data-art={freshKind} data-new aria-hidden>
        <Plus size={30} />
      </span>
      <span>New {freshKind}</span>
    </button>
  );
  // Search puts existing matches before new ones, so Enter reuses what is there.
  const creation = (
    <>
      {showMarkdown && (
        <button
          className="cv-add-entry"
          onClick={() => {
            close();
            void createMarkdown(ctx, noteName ? { title: noteName } : undefined);
          }}
        >
          <CanvasArtwork workspaceId={ctx.workspaceId} item={markdown} />
          <span>{markdown.title}</span>
        </button>
      )}
      {showRoom && (
        <button className="cv-add-entry" onClick={() => add({ kind: "room" })}>
          <span className="cv-art" data-art="room" aria-hidden />
          <span>Room</span>
        </button>
      )}
      {showThreads &&
        (["new-thread", "link-thread"] as const).map((mode) => (
          <button className="cv-add-entry" key={mode} onClick={() => onThread(mode)}>
            <span className="cv-art" aria-hidden>
              {mode === "new-thread" ? <Plus size={26} /> : <Link2 size={26} />}
            </span>
            <span>{mode === "new-thread" ? "New thread" : "Link thread"}</span>
          </button>
        ))}
      {fresh}
      {showBrowser && (
        <button className="cv-add-entry" onClick={() => setDraft("browser")}>
          <span className="cv-art" aria-hidden>
            <Globe size={30} />
          </span>
          <span>Browser</span>
        </button>
      )}
      {showImport && (
        <button
          className="cv-add-entry"
          onClick={() => {
            close();
            void importCanvasFiles(ctx);
          }}
        >
          <span className="cv-art" aria-hidden>
            <HardDrive size={30} />
          </span>
          <span>Import files</span>
        </button>
      )}
    </>
  );
  const heading = drafted
    ? drafted === "browser"
      ? "Browser"
      : `New ${drafted}`
    : choosingFor
      ? layout === "board"
        ? `Group ${choosingFor.title} by`
        : `Date for ${choosingFor.title}`
      : selected
        ? (info?.title ?? basenameOf(selected))
        : spotlight
          ? "Search"
          : library
            ? "Add to canvas"
            : browsing && folder
              ? folderTitle
              : section;
  const placeholder = choosingFor
    ? "Search fields"
    : spotlight
      ? "Search this home"
      : browsing
        ? `Search ${folderTitle}`
        : "Search library";
  return (
    <Overlay
      onClose={leave}
      panelProps={{
        ...dialogPanel(spotlight ? "Search" : "Add to canvas"),
        className: selected ? "cv-add" : spotlight ? "cv-add cv-search" : "cv-add cv-library",
      }}
    >
      {(!spotlight || selected) && (
        <div className="cv-add-head">
          {(drafted || choosing || selected || section === "Apps" || (browsing && folder)) && (
            <button
              aria-label="Back"
              disabled={savingList}
              onClick={() => {
                if (drafted) setDraft(undefined);
                else if (choosing) {
                  choose(undefined);
                  setFilter(choosing.query);
                } else if (selected) {
                  select(undefined);
                  setMatch(undefined);
                } else if (browsing && folder) navigate("Files", dirnameOf(folder));
                else navigate("Library");
              }}
            >
              <ArrowLeft size={17} />
            </button>
          )}
          <h2 title={selected || folder}>{heading}</h2>
          <button aria-label="Close" onClick={leave}>
            <X size={17} />
          </button>
        </div>
      )}
      {!spotlight && !selected && (
        <nav className="cv-categories" aria-label="Categories">
          {(relink ? relinkSections : sections).map(({ name, icon: Icon }) => (
            <button
              key={name}
              disabled={savingList}
              aria-pressed={section === name}
              onClick={() => navigate(name)}
            >
              <Icon size={17} />
              {name}
            </button>
          ))}
          <button disabled={savingList} onClick={() => void importCanvasFiles(ctx)}>
            <HardDrive size={17} />
            Import files
          </button>
        </nav>
      )}
      {selected ? (
        <>
          {info ? (
            <div className="cv-find-info">
              {info.source.kind === "app" ? (
                <AppWindow />
              ) : selectedRecord ? (
                <PanelTop />
              ) : (
                <Table2 />
              )}
              <span>
                {info.source.kind === "app" ? "App" : selectedRecord ? "Record" : "Table"} ·{" "}
                {info.detail}
              </span>
              {info.excerpt && <p>{info.excerpt}</p>}
              {info.fields?.length ? (
                <p>{info.fields.map((field) => field.name).join(" · ")}</p>
              ) : null}
            </div>
          ) : (
            <div className="cv-add-preview" key={selected}>
              {preview?.(
                selected,
                match?.path === selected && !match.landed ? match : undefined,
                match?.path === selected && !match.landed ? matchLanded : undefined,
              ) ?? selected}
            </div>
          )}
          <div className="cv-add-footer">
            <span title={selected}>{selected}</span>
            <button
              autoFocus={!spotlight}
              onClick={() =>
                add(
                  selectedRecord ?? info?.source ?? { kind: "file", path: selected },
                  match?.path === selected ? match.line : undefined,
                )
              }
            >
              <Plus size={15} />
              Add to canvas
            </button>
          </div>
        </>
      ) : section === "Browser" || drafted === "browser" ? (
        <div className="cv-add-body">
          <NewBrowser key={section} ctx={ctx} close={close} initial={address} />
        </div>
      ) : drafted ? (
        <div className="cv-add-body">
          <NewList
            ctx={ctx}
            kind={drafted}
            name={suggestion?.name ?? query}
            busy={savingList}
            setMaking={setMaking}
            onKept={tables.retry}
            done={close}
          />
        </div>
      ) : (
        <>
          <div className="cv-add-body">
            <div className="cv-add-search">
              <Search size={16} />
              <input
                ref={search}
                data-framed-input
                aria-label={placeholder}
                placeholder={placeholder}
                value={filter}
                onFocus={() => (inResults.current = false)}
                onChange={(event) => {
                  entered.current = undefined;
                  movedOn.current = false;
                  expandSources(false);
                  setFilter(event.target.value);
                  setLimit(60);
                }}
                onKeyDown={(event) => {
                  if (isComposingKey(event)) return;
                  // A record or conversation may still come first, so Enter skips kept text matches.
                  const first = results.current?.querySelector<HTMLButtonElement>(
                    event.key === "Enter" ? ".cv-add-entry:not([data-kept])" : ".cv-add-entry",
                  );
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    if (!first || first.disabled) movedOn.current = true;
                    else first.focus();
                  }
                  // Until a first read finishes, an empty result must not create something new.
                  if (
                    event.key === "Enter" &&
                    first &&
                    needle &&
                    (list.length || (!pending && queries.every((query) => !query.error)))
                  ) {
                    event.preventDefault();
                    if (event.repeat) return;
                    if (!first.disabled) first.click();
                    else if (!movedOn.current) entered.current = first.dataset.row;
                  }
                }}
              />
              {filter && (
                <button
                  aria-label="Clear search"
                  onClick={() => {
                    setFilter("");
                    expandSources(false);
                    search.current?.focus();
                  }}
                >
                  <X size={14} />
                </button>
              )}
              {spotlight && !filter && (
                <button aria-label="Close" onClick={close}>
                  <X size={14} />
                </button>
              )}
            </div>
            {browsing && (
              <>
                <div className="cv-add-folders">
                  {!folder && onBrowseFiles && (
                    <button onClick={onBrowseFiles}>
                      <Files size={15} />
                      Open file…
                    </button>
                  )}
                  {!creating && !isSharedWithMePath(folder) && (
                    <button onClick={() => setCreating(true)}>
                      <FolderPlus size={15} />
                      New folder
                    </button>
                  )}
                </div>
                {creating && (
                  <NewFolder
                    ctx={ctx}
                    folder={folder}
                    done={(path) => (path ? navigate("Files", path) : setCreating(false))}
                  />
                )}
              </>
            )}
            <div
              ref={results}
              className="cv-add-results"
              key={JSON.stringify([section, folder])}
              onFocus={() => (inResults.current = true)}
              onBlur={() => (inResults.current = false)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                const entries = [
                  ...event.currentTarget.querySelectorAll<HTMLButtonElement>(".cv-add-entry"),
                ];
                const index = entries.findIndex((entry) => entry === event.target);
                if (index < 0) return;
                event.preventDefault();
                if (event.key === "ArrowUp") (entries[index - 1] ?? search.current)?.focus();
                else entries[index + 1]?.focus();
              }}
            >
              {!needle && creation}
              {list.slice(0, limit).map((item) => {
                if ("folder" in item) {
                  const detail = folderDetails.get(item.folder);
                  return (
                    <button
                      key={`folder:${item.folder}`}
                      title={item.folder}
                      aria-label={detail && `${item.title}, ${detail}`}
                      className="cv-add-entry"
                      onClick={() => {
                        if (item.canvas) {
                          close();
                          onOpenCanvas?.(item.folder);
                        } else navigate("Files", item.folder);
                      }}
                    >
                      {item.canvas ? (
                        <PanelsTopLeft size={17} />
                      ) : (
                        <span className="cv-art" data-art="folder" aria-hidden />
                      )}
                      <span>{item.title}</span>
                      {item.canvas ? <small>Canvas</small> : <ChevronRight size={14} />}
                      {detail && <small>{detail}</small>}
                    </button>
                  );
                }
                if ("conversation" in item)
                  return (
                    <button
                      className="cv-add-entry"
                      key={item.conversation.thread}
                      onClick={() => {
                        close();
                        onOpenConversation?.(item.conversation);
                      }}
                    >
                      <MessageCircle size={17} />
                      <span>{item.title}</span>
                      <small>{item.detail}</small>
                    </button>
                  );
                const { source, title, detail, location, excerpt } = item;
                const kind = location?.view?.kind ?? source.kind;
                const record = recordSource(item);
                const recordHere =
                  record &&
                  locations
                    .get(recordKey(item))
                    ?.some((place) => canvasFolder(place.canvas) === ctx.folder);
                const label =
                  item.recordId !== undefined
                    ? [detail, location?.title].filter(Boolean).join(" · ")
                    : location
                      ? [
                          kind === "file" ? "" : kind[0]!.toUpperCase() + kind.slice(1),
                          location.title,
                        ]
                          .filter(Boolean)
                          .join(" · ")
                      : detail;
                const direct =
                  ctx.directOpen &&
                  !spotlight &&
                  !relink &&
                  source.kind === "app" &&
                  item.sourceFiles?.includes(source.path + "/index.html") &&
                  !item.sourceFiles.includes(source.path + "/app.publish.json");
                const action = location || direct ? "Open" : spotlight ? "Preview" : "Add";
                const second =
                  spotlight || record
                    ? label
                    : [
                        direct && "Can use the internet",
                        repeated.has(foldCase(title)) && place(item),
                      ]
                        .filter(Boolean)
                        .join(" · ");
                return (
                  <div
                    key={
                      location
                        ? JSON.stringify([location.canvas, location.card, item.recordId])
                        : JSON.stringify([source, item.recordId])
                    }
                    className="cv-add-row"
                  >
                    <button
                      className="cv-add-entry"
                      disabled={spotlight && locating}
                      data-row={recordKey(item)}
                      data-kept={(searchingText && !!item.line) || undefined}
                      title={source.path}
                      aria-label={[
                        `${action} ${title}`,
                        location ? undefined : record ? "record" : source.kind,
                        label,
                        direct ? "Can use the internet" : undefined,
                        excerpt,
                      ]
                        .filter(Boolean)
                        .join(", ")}
                      onClick={() => {
                        if (direct) {
                          ctx.open(source, undefined, "openApp");
                          close();
                        } else if (!spotlight) add(record ?? source);
                        else if (location && item.line && source.kind === "file")
                          onOpenWidget?.(location, {
                            path: source.path,
                            line: item.line,
                            nonce: nextLinkNavigation(),
                          });
                        else if (location) onOpenWidget?.(location);
                        else if (source.kind !== "file") select(item);
                        else {
                          setMatch(
                            item.line
                              ? { path: source.path, line: item.line, nonce: nextLinkNavigation() }
                              : undefined,
                          );
                          select(source.path);
                        }
                      }}
                    >
                      {!spotlight ? (
                        <CanvasArtwork
                          item={item}
                          workspaceId={ctx.workspaceId}
                          cover={
                            source.kind === "app" && covers.has(source.path + "/cover.png")
                              ? source.path + "/cover.png"
                              : undefined
                          }
                        />
                      ) : record ? (
                        <PanelTop size={17} />
                      ) : source.kind === "app" ? (
                        <AppWindow size={17} />
                      ) : kind === "board" ? (
                        <SquareKanban size={17} />
                      ) : kind === "calendar" ? (
                        <CalendarDays size={17} />
                      ) : source.kind === "table" ? (
                        <Table2 size={17} />
                      ) : (
                        <CanvasFileIcon path={source.path} />
                      )}
                      <span>
                        {title}
                        {excerpt && <span className="cv-find-excerpt">{excerpt}</span>}
                      </span>
                      {second && <small>{second}</small>}
                    </button>
                    {record && spotlight && !recordHere && (
                      <button
                        aria-label={`Add ${title} from ${detail} to this canvas`}
                        title="Add this record to the canvas"
                        onClick={() => add(record)}
                      >
                        <Plus size={16} />
                      </button>
                    )}
                    {!record && location && canvasFolder(location.canvas) !== ctx.folder && (
                      <button
                        aria-label={`Add ${item.recordId !== undefined ? detail : title} from ${location.title} to this canvas`}
                        title="Add to this canvas"
                        onClick={() =>
                          add(source.kind === "table" ? { ...source, view: location.view } : source)
                        }
                      >
                        <Plus size={16} />
                      </button>
                    )}
                    {source.kind === "file" && preview && !spotlight && (
                      <button
                        aria-label={`Preview ${title}`}
                        title="Preview"
                        onClick={() => select(source.path)}
                      >
                        <Eye size={15} />
                      </button>
                    )}
                  </div>
                );
              })}
              {list.length > limit && (
                <button onClick={() => setLimit(limit + 60)}>Show more</button>
              )}
              {needle && creation}
              {sourceCount > 0 && (
                <button
                  aria-expanded={expandedSources}
                  onClick={() => expandSources(!expandedSources)}
                >
                  {expandedSources ? "Hide" : "Show"} source files ({sourceCount})
                </button>
              )}
              {(pending || locating) && <p role="status">Loading…</p>}
              {searching && !list.length && <p role="status">Searching…</p>}
              {((places.error !== null && !isWorkspaceUpdatingError(places.error)) ||
                places.value?.missed) && (
                <p role="alert">
                  Some canvas locations couldn’t load.{" "}
                  <button onClick={() => void places.retry()}>Try again</button>
                </p>
              )}
              {waits && (
                <p role="status">
                  dohc is still reading this home’s files. This {needle ? "search" : "list"}{" "}
                  finishes by itself.
                </p>
              )}
              {content.error !== null && !contentWaits && (
                <p role="alert">
                  {ipcErrorMessage(content.error, "Couldn’t search file contents.")}{" "}
                  <button onClick={() => void content.retry()}>Try again</button>
                </p>
              )}
              {content.value?.notice && <p role="status">{content.value.notice}</p>}
              {recall.error !== null && !recallWaits && (
                <p role="alert">
                  Couldn’t search conversations and records.{" "}
                  <button onClick={() => void recall.retry()}>Try again</button>
                </p>
              )}
              {canFindRecords &&
                !recording &&
                (records.error !== null || records.value?.missed) && (
                  <p role="status">
                    Some tables couldn’t be searched.{" "}
                    <button onClick={() => void records.retry()}>Try again</button>
                  </p>
                )}
              {recordSearch.length > MOST_RECORD_SEARCH && !!tables.value?.length && (
                <p role="status">
                  Table searches accept {MOST_RECORD_SEARCH} characters. You entered{" "}
                  {recordSearch.length}.
                </p>
              )}
              {recall.value && !recall.value.complete && (
                <p role="status">
                  {recall.value.indexBuilding
                    ? "Still indexing conversations and records."
                    : "Some conversations or records couldn’t be searched. Try more specific words."}{" "}
                  <button onClick={() => void recall.retry()}>Try again</button>
                </p>
              )}
              {onOpenConversation && phrase.length > 512 && phrase.length <= 1000 && (
                <p role="status">
                  Conversation and record searches accept 512 characters. You entered{" "}
                  {phrase.length}.
                </p>
              )}
              {phrase.length > 1000 && (
                <p role="status">
                  Content search accepts 1,000 characters. You entered {phrase.length}.
                </p>
              )}
              {queries.map(
                (query, i) =>
                  query.error !== null &&
                  !isWorkspaceUpdatingError(query.error) && (
                    <div key={i} role="alert">
                      {query === tables && canKeep ? (
                        <>
                          {refusal.kind === "elsewhere"
                            ? refusal.words
                            : "Choose where to keep this workspace's tables."}
                          <KeepTablesHere ctx={ctx} onKept={tables.retry} />
                        </>
                      ) : (
                        <>
                          {ipcErrorMessage(
                            query.error,
                            `Could not load ${query === apps ? "apps" : "tables"}.`,
                          )}
                          <button onClick={() => void query.retry()}>Try again</button>
                        </>
                      )}
                    </div>
                  ),
              )}
              {!list.length &&
                !sourceCount &&
                !showMarkdown &&
                !showRoom &&
                !showThreads &&
                !fresh &&
                !showBrowser &&
                !showImport &&
                !searching &&
                !recall.error &&
                !records.error &&
                !(canFindRecords && records.value?.missed) &&
                !(recordSearch.length > MOST_RECORD_SEARCH && tables.value?.length) &&
                recall.value?.complete !== false &&
                !content.value?.notice &&
                !content.error &&
                phrase.length <= 1000 &&
                !pending &&
                !waits &&
                !locating &&
                queries.every((query) => !query.error) && (
                  <p role="status">
                    {needle
                      ? "No matches"
                      : browsing
                        ? "Empty folder"
                        : library
                          ? "Import files from your device."
                          : "No apps here yet."}
                  </p>
                )}
            </div>
          </div>
        </>
      )}
    </Overlay>
  );
}
