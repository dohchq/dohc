import { collectionWords } from "@dohc/interface-words/collections";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import type { FieldDefinition } from "@dohc/workspace-contracts/collection";
import { haptics } from "../haptics";
import { Stack, useFocusEffect, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { ArrowUpDown, Ellipsis, Plus } from "../icons";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  RefreshControl,
  ScrollView,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { ProblemLine } from "../account/ProblemLine";
import { useShownWorkspaces } from "../chats/Workspaces";
import { choose } from "../confirm";
import { SheetModal, useFileLifecycle } from "../home/FileNameSheet";
import { shownProblem } from "../server/client";
import { buildTargetPath, canWriteFiles, newFileRequestId } from "../server/fileWrites";
import type { RecordCursor, RecordId, RecordValue } from "../server/phoneCollections";
import {
  coerceDocumentFieldValue,
  documentCollectionWrites,
  readDocumentCollectionRecords,
  validateCollectionFolderName,
  type DocumentCollectionRecord,
  type DocumentCollectionSummary,
  type DocumentCollectionWriteResult,
} from "../server/phoneDocumentCollections";
import { views, type ReadProblem, type WorkspaceData } from "../server/workspaceData";
import { documentCollectionName } from "./documentCollectionName";
import { useTheme } from "../theme";
import { useLatest } from "../useLatest";
import { pressFill, pressOpacity, ripple, TOUCH } from "../touch";
import { RowPressable } from "../useRowPress";
import { EmptyLine, HoldRow, ScreenFailure } from "../workspace/ListStates";
import { fileRoute } from "../workspace/fileRoute";
import { useProblemText, useView } from "../workspace/useView";
import { draftOf, rowText, shownValue, type Draft } from "./collectionFields";
import { COLLECTION_SEARCH_MAX_LENGTH, CollectionSearchField } from "./CollectionSearchBar";
import { DocumentViewBar, RelationPills } from "./DocumentViewBar";
import {
  boardSections,
  calendarSections,
  chosenView,
  filterChoices,
  filterFields,
  filterRecords,
  phoneViews,
  recordFiles,
  recordsChanged,
  shownType,
  pageAtEnd,
  pageOffered,
  RECORD_PAGE,
  sampleNotice,
  SORT_SCAN_LIMIT,
  sortRecords,
  sortViewRecords,
  splitRelation,
  toJsonKeyLabels,
  viewKeyOf,
  viewReadsAll,
  type PhoneView,
  type RecordFilter,
  type RecordSection,
  type RecordSort,
} from "./documentViews";
import { FieldInput, type FieldInputSpec } from "./FieldInput";
import { RelationPicker } from "./RelationPicker";
import { SpringPressable } from "../SpringPressable";

function openedDraft(field: FieldDefinition, value: RecordValue): Draft {
  const spec = fieldSpec(field);
  return draftOf({ type: spec.type, relation: spec.relation }, value, { emptyDate: false });
}

function fieldSpec(field: FieldDefinition): FieldInputSpec {
  return {
    name: field.name,
    type: shownType(field),
    ...(field.type === "select" || field.type === "multi-select" ? { options: field.options } : {}),
    ...(field.type === "relation" ? { relation: { many: field.many } } : {}),
  };
}

const SORTABLE: ReadonlySet<FieldDefinition["type"]> = new Set([
  "text",
  "number",
  "date",
  "select",
  "checkbox",
]);
/** At most this many linked records show under a row. */
const ROW_LINKS = 3;
/** Rows, day headers and footers that fill the tallest tablet, even with one record a day. */
const SCREEN_ROWS = 64;
/** At most this many tries to scroll a calendar to today while its rows are still being measured. */
const TODAY_RETRIES = 10;

function useMounted() {
  const ref = useRef(true);
  useEffect(() => {
    ref.current = true;
    return () => {
      ref.current = false;
    };
  }, []);
  return ref;
}

export function DocumentCollectionScreen() {
  const {
    path = "",
    workspace,
    instance,
  } = useLocalSearchParams<{ path?: string; workspace?: string; instance?: string }>();
  const { data } = useAccountStores();
  // The link names the workspace showing then: after a switch, this folder may be another workspace's.
  const elsewhere =
    (workspace !== undefined && workspace !== data?.workspaceId) ||
    (instance !== undefined && instance !== String(data?.instance));
  if (!data || data.joined || !path || elsewhere)
    // The header is the screen's, not the records', so it would keep the last list's name and buttons.
    return (
      <>
        <Stack.Screen options={{ title: "", headerRight: undefined }} />
        <ScreenFailure text={collectionWords.collectionFailed} />
      </>
    );
  return <DocumentRecords key={`${data.instance}:${path}`} collectionPath={path} />;
}

function DocumentRecords({ collectionPath }: { collectionPath: string }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const problemText = useProblemText();
  const { data } = useAccountStores();
  const workspaceId = data?.workspaceId;
  const signIn = useSignIn();
  const { current } = useShownWorkspaces();
  const canEdit = canWriteFiles(data, current);
  const [collection, setCollection] = useState<DocumentCollectionSummary | null>(null);
  const [records, setRecords] = useState<readonly DocumentCollectionRecord[]>([]);
  const [relationLabels, setRelationLabels] = useState<Readonly<Record<string, string>>>({});
  const [relationPaths, setRelationPaths] = useState<Readonly<Record<string, string>>>({});
  const [truncated, setTruncated] = useState(false);
  const [nextPath, setNextPath] = useState<string | null>(null);
  const nextPathRef = useRef(nextPath);
  nextPathRef.current = nextPath;
  const [missing, setMissing] = useState(false);
  const [reading, setReading] = useState<"first" | "refresh" | "changed" | "more" | null>("first");
  // The read on its way, as soon as it starts: a change from the feed can come before the screen draws it.
  const readingNow = useRef(reading);
  // Whether someone has scrolled since the last page read: a sort, filter, board or calendar reads on at its end only
  // then, or when Read more is tapped.
  const scrolled = useRef(false);
  const showReading = useCallback((next: typeof reading) => {
    readingNow.current = next;
    setReading(next);
  }, []);
  const [problem, setProblem] = useState<{ cause: ReadProblem; more: boolean } | null>(null);
  const [creating, setCreating] = useState(false);
  // The search the records were last asked for, trimmed. The field keeps the text being typed, so a keystroke doesn't
  // draw the records again.
  const [search, setSearch] = useState("");
  const searchRef = useRef(search);
  const [sort, setSort] = useState<RecordSort | null>(null);
  const sortRef = useRef(sort);
  sortRef.current = sort;
  const [filter, setFilter] = useState<RecordFilter | null>(null);
  const filterRef = useRef(filter);
  filterRef.current = filter;
  // The view chosen, by its kind and name, so it stays chosen when the Collection is read again.
  const [viewKey, setViewKey] = useState<string | null>(null);
  const viewKeyRef = useRef(viewKey);
  viewKeyRef.current = viewKey;
  const viewList = useMemo(() => (collection ? phoneViews(collection) : []), [collection]);
  const view = chosenView(viewList, viewKey);
  // Sorting, filtering, a board and a calendar each need every record they can get, not the first page.
  const readsAll = sort !== null || filter !== null || viewReadsAll(view);
  const lifecycle = useFileLifecycle(current?.name ?? "");
  const abortRef = useRef<AbortController | null>(null);
  const loadedRef = useRef(false);
  // A calendar opens at today: once its days are laid out and read, and again each time it's picked.
  const scrollsToToday = useRef(true);
  const laidOut = useRef(false);
  const todayRetries = useRef(0);
  // Counts the reads that ended with a calendar still to open at today. Each starts its list again: on iOS, day headers
  // already drawn keep their old offsets when the list scrolls as days are added above them, and cover records.
  const [calendarTurn, setCalendarTurn] = useState(0);
  const mounted = useMounted();
  const recordsRef = useRef(records);
  recordsRef.current = records;
  useEffect(() => () => abortRef.current?.abort(), []);

  const listed = useView(views.documentCollections).state.value;
  // The Collection as last read, or before that as the workspace lists it: its views say how many records to ask for.
  const known = useLatest(collection ?? listed?.find((each) => each.path === collectionPath));

  const load = useCallback(
    // Gives back the records and relation names it read, so a caller can use them before they show.
    async (
      // "changed": a refresh for a change made elsewhere, which shows no spinner.
      mode: "first" | "refresh" | "changed" | "more",
      after?: string,
      readAll = false,
    ): Promise<
      { records: DocumentCollectionRecord[]; labels: Readonly<Record<string, string>> } | undefined
    > => {
      if (!data || data.joined) return;
      const active = data;
      abortRef.current?.abort();
      const abort = new AbortController();
      abortRef.current = abort;
      showReading(mode);
      setProblem(null);
      const lands = () =>
        mounted.current && !abort.signal.aborted && signIn.isCurrent() && active.isOpen();
      const searchQuery = searchRef.current.slice(0, COLLECTION_SEARCH_MAX_LENGTH);
      // A refresh reads again as many records as show, and a sort, a filter, a board or a calendar reads up to
      // SORT_SCAN_LIMIT records so they cover later pages instead of only the first.
      const shown = mode === "refresh" || mode === "changed" ? recordsRef.current.length : 0;
      const wanted = (from: DocumentCollectionSummary | undefined) =>
        !after &&
        (readAll ||
          sortRef.current !== null ||
          filterRef.current !== null ||
          (from && viewReadsAll(chosenView(phoneViews(from), viewKeyRef.current))))
          ? Math.max(shown, SORT_SCAN_LIMIT)
          : shown;
      const read = async (afterPath: string | undefined, count: number) =>
        (
          await readDocumentCollectionRecords(
            signIn.client,
            active.workspaceId,
            {
              collectionPath,
              ...(afterPath ? { afterPath } : {}),
              limit: Math.min(SORT_SCAN_LIMIT, count),
              ...(searchQuery ? { search: searchQuery } : {}),
            },
            abort.signal,
          )
        ).value;
      try {
        const value = await read(after, Math.max(RECORD_PAGE, wanted(known.current)));
        if (!lands()) return;
        if (value.kind === "missing") {
          setMissing(true);
          showReading(null);
          return;
        }
        const target = wanted(value.collection);
        const found = [...value.records];
        const seen = new Set(found.map((r) => r.path));
        let labels = value.relationLabels;
        let paths = value.relationPaths;
        let next = value.nextPath;
        while (next !== null && found.length < target) {
          const page = await read(next, target - found.length);
          if (!lands()) return;
          if (page.kind === "missing") {
            setMissing(true);
            showReading(null);
            return;
          }
          for (const record of page.records) {
            if (!seen.has(record.path)) {
              seen.add(record.path);
              found.push(record);
            }
          }
          labels = { ...labels, ...page.relationLabels };
          paths = { ...paths, ...page.relationPaths };
          if (page.records.length === 0 || page.nextPath === next) {
            next = page.nextPath === next ? null : page.nextPath;
            break;
          }
          next = page.nextPath;
        }
        loadedRef.current = true;
        setMissing(false);
        setCollection(value.collection);
        setNextPath(next);
        setRelationLabels((cur) => (after ? { ...cur, ...labels } : labels));
        setRelationPaths((cur) => (after ? { ...cur, ...paths } : paths));
        setTruncated(value.truncated);
        setRecords((cur) => {
          if (!after) return found;
          const held = new Set(cur.map((r) => r.path));
          return [...cur, ...found.filter((r) => !held.has(r.path))];
        });
        if (scrollsToToday.current) {
          laidOut.current = false;
          todayRetries.current = 0;
          setCalendarTurn((turn) => turn + 1);
        }
        showReading(null);
        return { records: found, labels };
      } catch (error) {
        if (!mounted.current || abort.signal.aborted || !signIn.isCurrent() || !active.isOpen())
          return;
        const cause = shownProblem(error);
        if (cause) setProblem({ cause, more: Boolean(after) });
        showReading(null);
      }
    },
    [collectionPath, data, known, mounted, showReading, signIn],
  );

  const focused = useIsFocused();
  const { state: filesState } = useView(views.files);
  const collectionFilesKey = useMemo(() => {
    const list = filesState.value;
    if (!list) return null;
    return recordFiles(list, collectionPath)
      .map((f) => `${f.path}\0${f.objectId}`)
      .join("\n");
  }, [collectionPath, filesState.value]);
  const prevFilesKeyRef = useRef(collectionFilesKey);
  useFocusEffect(
    useCallback(() => {
      void load(loadedRef.current ? "refresh" : "first");
    }, [load]),
  );
  // A record added or removed changes the key; a field edited elsewhere keeps every path and object, so the feed says
  // which files changed, including on a return to the front, where it goes on from where it stopped. Either reads the
  // records again without a spinner. A read on its way is left to finish, as a filter or the next page may wait on it,
  // and one more read follows it however many changes came.
  const changedAgain = useRef(false);
  const follow = useCallback(() => {
    if (readingNow.current !== null) changedAgain.current = true;
    else void load("changed");
  }, [load]);
  useEffect(() => {
    if (prevFilesKeyRef.current === collectionFilesKey) return;
    prevFilesKeyRef.current = collectionFilesKey;
    if (focused && loadedRef.current) follow();
  }, [collectionFilesKey, focused, follow]);
  const shownRef = useLatest(focused);
  const filesRef = useLatest(filesState.value);
  useEffect(() => {
    if (!data) return;
    return data.subscribeChanges((changed) => {
      if (shownRef.current && loadedRef.current) {
        if (recordsChanged(changed, filesRef.current, collectionPath)) follow();
      }
    });
  }, [collectionPath, data, filesRef, follow, shownRef]);
  useEffect(() => {
    // A read can start before this runs, as when a view is picked: it isn't cut short, and one more follows it.
    if (reading !== null || readingNow.current !== null || !changedAgain.current) return;
    changedAgain.current = false;
    if (focused && loadedRef.current) void load("changed");
  }, [focused, load, reading]);

  const applySearch = useCallback(
    (raw: string) => {
      const trimmed = raw.trim().slice(0, COLLECTION_SEARCH_MAX_LENGTH);
      if (trimmed === searchRef.current) return;
      searchRef.current = trimmed;
      setSearch(trimmed);
      setNextPath(null);
      void load("first");
    },
    [load],
  );
  const clearQuery = () => {
    sortRef.current = null;
    setSort(null);
    filterRef.current = null;
    setFilter(null);
    applySearch("");
  };
  // Reads the records not yet read, up to SORT_SCAN_LIMIT, after a sort, a filter, or a view comes to need them.
  const readRest = useCallback(() => {
    if (nextPathRef.current !== null && recordsRef.current.length < SORT_SCAN_LIMIT)
      void load("refresh");
  }, [load]);
  const shownRecords = useMemo(
    // A saved view's sort orders the records under the one picked here, which sorts stably.
    () => sortRecords(sortViewRecords(filterRecords(records, filter), view?.sort ?? []), sort),
    [records, filter, sort, view],
  );
  // A calendar names today by the day the records were read, so it moves on with the next read.
  const sections = useMemo<{ list: readonly RecordSection[]; todayIndex: number } | null>(() => {
    if (view?.kind === "board")
      return { list: boardSections(shownRecords, view.field, relationLabels), todayIndex: 0 };
    if (view?.kind !== "calendar") return null;
    const { sections: list, todayIndex } = calendarSections(shownRecords, view.field, new Date());
    return { list, todayIndex };
  }, [view, shownRecords, relationLabels]);
  const sectionListRef = useRef<SectionList<DocumentCollectionRecord, RecordSection>>(null);
  const scrollToToday = () => {
    if (
      !scrollsToToday.current ||
      !laidOut.current ||
      // A newer read is still to be drawn: that draw tries again.
      reading !== readingNow.current ||
      // Changes made elsewhere can come faster than they're read, so a read for them doesn't hold this up.
      (reading !== null && reading !== "changed") ||
      view?.kind !== "calendar" ||
      !sections?.list.length
    )
      return;
    scrollsToToday.current = false;
    // A sticky day header measures at the top of the list, so this scrolls to the day's first record, which
    // measures where it is, less its header. Index 0 is the header; every day has a record.
    if (sections.todayIndex > 0)
      sectionListRef.current?.scrollToLocation({
        sectionIndex: sections.todayIndex,
        itemIndex: 1,
        animated: false,
      });
  };
  useEffect(scrollToToday);
  // The list can lay out before it measures today's rows: a failed scroll tries again, a few times at most.
  const latestScrollToToday = useRef(scrollToToday);
  latestScrollToToday.current = scrollToToday;
  const pickView = useCallback(
    (next: PhoneView) => {
      // The view showing stays as it is: its list doesn't lay out again to scroll.
      if (view && viewKeyOf(next) === viewKeyOf(view)) return;
      scrollsToToday.current = true;
      laidOut.current = false;
      todayRetries.current = 0;
      viewKeyRef.current = viewKeyOf(next);
      setViewKey(viewKeyRef.current);
      if (viewReadsAll(next)) readRest();
    },
    [view, readRest],
  );
  const filterable = useMemo(() => filterFields(collection?.fields ?? []), [collection]);
  const setShownFilter = (next: RecordFilter | null) => {
    filterRef.current = next;
    setFilter(next);
    if (next) readRest();
  };
  const pickFilter = async () => {
    let field = filterable[0];
    if (filterable.length > 1) {
      const picked = await choose({
        title: collectionWords.filterBy,
        options: filterable.map((each) => ({ label: each.name })),
      });
      if (picked === null || !mounted.current) return;
      field = filterable[picked];
    }
    if (!field) return;
    // A relation's choices are the values its records hold, so they come from every record read, up to the cap.
    let read: {
      records: readonly DocumentCollectionRecord[];
      labels: Readonly<Record<string, string>>;
    } = {
      records,
      labels: relationLabels,
    };
    if (
      field.type === "relation" &&
      nextPathRef.current !== null &&
      records.length < SORT_SCAN_LIMIT
    ) {
      const all = await load("refresh", undefined, true);
      if (!all || !mounted.current) return;
      read = all;
    }
    const choices = filterChoices(field, read.records, read.labels);
    const picked = await choose({
      title: field.name,
      options: choices.map((each) => ({ label: each.label })),
    });
    const choice = picked === null ? undefined : choices[picked];
    if (!choice || !mounted.current) return;
    setShownFilter({
      field,
      value: choice.value,
      label: collectionWords.filteredBy(field.name, choice.label),
    });
  };
  const sortFields = useMemo(
    () =>
      (collection?.fields ?? [])
        .filter((f) => SORTABLE.has(f.type) && f.name.toLowerCase() !== "title")
        .map((f) => f.name),
    [collection],
  );
  // The header's button reads the latest sort and fields, so the header is sent again only when its label changes.
  const pickSort = useLatest(async () => {
    const items: Array<{ label: string; next: RecordSort | null }> = [
      ...(sort
        ? [
            { label: collectionWords.reverseOrder, next: { ...sort, ascending: !sort.ascending } },
            { label: collectionWords.defaultOrder, next: null },
          ]
        : []),
      ...[null, ...sortFields].map((field) => ({
        label: field ?? collectionWords.title,
        next: { field, ascending: !(sort?.field === field && sort.ascending) },
      })),
    ];
    const picked = await choose({
      title: collectionWords.sortBy,
      options: items.map((item) => ({ label: item.label })),
    });
    if (picked !== null && mounted.current) {
      const nextSort = items[picked]?.next ?? null;
      sortRef.current = nextSort;
      setSort(nextSort);
      if (nextSort !== null) readRest();
    }
  });
  const sortLabel = sort
    ? collectionWords.sortedBy(sort.field ?? collectionWords.title, sort.ascending)
    : collectionWords.sort;

  const removeRecord = (record: DocumentCollectionRecord) => {
    if (!canEdit) return;
    lifecycle.confirmDelete({
      path: record.path,
      objectId: record.objectId,
      onDone: (deletedPath) => setRecords((cur) => cur.filter((r) => r.path !== deletedPath)),
      onRestored: () => void load("refresh"),
    });
  };
  // The rows' callbacks keep one identity, so a read or a delete re-renders only the rows it changes.
  const removeRef = useRef(removeRecord);
  removeRef.current = removeRecord;
  const openPath = useCallback(
    (path: string) => {
      if (workspaceId !== undefined) router.push(fileRoute("page", workspaceId, path));
    },
    [router, workspaceId],
  );
  const openRecord = useCallback(
    (record: DocumentCollectionRecord) => openPath(record.path),
    [openPath],
  );
  const openRecordActions = useCallback(
    (record: DocumentCollectionRecord) =>
      void choose({
        title: record.title,
        options: [{ label: confirmWords.delete, destructive: true }],
      }).then((idx) => {
        if (idx === 0) removeRef.current(record);
      }),
    [],
  );
  // A board's lane and a calendar's day already say the field they group by, so rows leave it out.
  const grouped =
    view?.kind === "board" ? view.field.name : view?.kind === "calendar" ? view.field : null;
  const rowFields = useMemo<readonly RowField[]>(
    () =>
      (collection?.fields ?? [])
        .filter((f) => f.type !== "button" && f.name !== grouped)
        .map((f) => ({ name: f.name, type: fieldSpec(f).type, relation: f.type === "relation" })),
    [collection, grouped],
  );
  const jsonLabels = useMemo(() => toJsonKeyLabels(relationLabels), [relationLabels]);
  const deletingPath = lifecycle.deletingPath;
  const renderItem = useCallback(
    ({ item }: { item: DocumentCollectionRecord }) => (
      <DocumentRecordRow
        record={item}
        fields={rowFields}
        labels={relationLabels}
        jsonLabels={jsonLabels}
        paths={relationPaths}
        canEdit={canEdit}
        deleting={deletingPath === item.path}
        onOpen={openRecord}
        onOpenPath={openPath}
        onActions={openRecordActions}
      />
    ),
    [
      canEdit,
      deletingPath,
      relationLabels,
      jsonLabels,
      relationPaths,
      openRecord,
      openPath,
      openRecordActions,
      rowFields,
    ],
  );
  const renderSectionHeader = useCallback(
    ({ section }: { section: RecordSection }) => (
      <View style={[styles.sectionHeader, { backgroundColor: theme.bg, borderColor: theme.line }]}>
        <Text
          style={[styles.sectionTitle, { color: theme.ink }]}
          numberOfLines={1}
          accessibilityRole="header"
        >
          {section.title}
        </Text>
        <Text style={[styles.sectionCount, { color: theme.subtle }]}>{section.data.length}</Text>
      </View>
    ),
    [theme],
  );
  const sorted = sort !== null;
  const sample =
    reading === null || reading === "changed"
      ? sampleNotice({
          truncated,
          readsAll,
          more: nextPath !== null,
          filtered: filter !== null,
          count: records.length,
        })
      : null;
  // Above the records, so a calendar that opens at today and a long list both say they hold only a sample.
  const cappedNotice = sample ? (
    <View style={styles.sortCap}>
      <Text style={[styles.sortCapText, { color: theme.subtle }]}>{sample}</Text>
      {filter ? (
        <CapAction label={collectionWords.clearFilter} onPress={() => setShownFilter(null)} />
      ) : null}
      {sort ? (
        <CapAction
          label={collectionWords.defaultOrder}
          onPress={() => {
            sortRef.current = null;
            setSort(null);
          }}
        />
      ) : null}
    </View>
  ) : null;
  // Records that fit the screen can't be scrolled to their end, so a sort, filter, board or calendar offers the rest.
  const offered = pageOffered({ nextPath, reading, readsAll });
  const listProps = {
    style: styles.flex,
    contentContainerStyle: { paddingBottom: insets.bottom + 16 },
    keyboardShouldPersistTaps: "handled" as const,
    keyExtractor: recordPath,
    renderItem,
    ListEmptyComponent:
      reading === "first" ? (
        <HoldRow />
      ) : problem ? undefined : (
        <EmptyLine
          text={
            filter && records.length
              ? collectionWords.noFilterMatches
              : search
                ? collectionWords.noMatches
                : collectionWords.noRecords
          }
        />
      ),
    ListFooterComponent:
      reading === "more" ? (
        <HoldRow />
      ) : offered ? (
        <View style={styles.more}>
          <CapAction
            label={collectionWords.readMore(RECORD_PAGE)}
            onPress={() => {
              const page = pageOffered({ nextPath, reading: readingNow.current, readsAll });
              if (!page) return;
              scrolled.current = false;
              void load("more", page);
            }}
          />
        </View>
      ) : undefined,
    onScrollBeginDrag: () => {
      scrolled.current = true;
    },
    onEndReached: () => {
      const page = pageAtEnd({
        nextPath,
        reading: readingNow.current,
        readsAll,
        scrolled: scrolled.current,
      });
      if (!page) return;
      scrolled.current = false;
      void load("more", page);
    },
    onEndReachedThreshold: 0.5,
    refreshControl: (
      <RefreshControl refreshing={reading === "refresh"} onRefresh={() => void load("refresh")} />
    ),
  };
  const showSort = collection !== null && !missing;
  const displayName = collection?.name ?? documentCollectionName(collectionPath, listed);
  const options = useMemo(
    () => ({
      title: displayName,
      headerTransparent: false,
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: false,
      headerRight:
        showSort || canEdit
          ? () => (
              <View style={styles.headerButtons}>
                {showSort ? (
                  <SpringPressable
                    onPress={() => void pickSort.current()}
                    hitSlop={8}
                    android_ripple={ripple(theme, true)}
                    style={({ pressed }) => [styles.iconBtn, pressOpacity(pressed, 0.7)]}
                    accessibilityRole="button"
                    accessibilityLabel={sortLabel}
                  >
                    <ArrowUpDown
                      size={22}
                      color={sorted ? theme.accent : theme.ink}
                      strokeWidth={2}
                    />
                  </SpringPressable>
                ) : null}
                {canEdit ? (
                  <SpringPressable
                    onPress={() => setCreating(true)}
                    hitSlop={8}
                    android_ripple={ripple(theme, true)}
                    style={({ pressed }) => [styles.iconBtn, pressOpacity(pressed, 0.7)]}
                    accessibilityRole="button"
                    accessibilityLabel={collectionWords.newRecord}
                  >
                    <Plus size={24} color={theme.ink} strokeWidth={2} />
                  </SpringPressable>
                ) : null}
              </View>
            )
          : undefined,
    }),
    [displayName, theme, showSort, canEdit, pickSort, sortLabel, sorted],
  );
  const header = <Stack.Screen options={options} />;

  if (missing)
    return (
      <>
        {header}
        <ScreenFailure text={collectionWords.collectionFailed} />
      </>
    );

  return (
    <View style={[styles.flex, { backgroundColor: theme.bg }]}>
      {header}
      <CollectionSearchField
        applied={search}
        narrowed={sort !== null || filter !== null}
        onSearch={applySearch}
        onReset={clearQuery}
        accessibilityLabel={collectionWords.searchField(displayName)}
      />
      {problem ? (
        <View style={styles.pad}>
          <ProblemLine
            text={`${collectionWords.recordsFailed(displayName)} ${problemText(problem.cause)}`}
            onRetry={() =>
              void load(
                problem.more ? "more" : "refresh",
                problem.more ? (nextPath ?? undefined) : undefined,
              )
            }
          />
        </View>
      ) : null}
      {collection ? (
        <DocumentViewBar
          views={viewList}
          active={view}
          onPickView={pickView}
          canFilter={filterable.length > 0}
          filter={filter}
          onPickFilter={() => void pickFilter()}
          onClearFilter={() => setShownFilter(null)}
        />
      ) : null}
      {cappedNotice}
      {sections ? (
        <SectionList
          key={
            view?.kind === "calendar"
              ? `${viewKeyOf(view)} ${calendarTurn}`
              : view && viewKeyOf(view)
          }
          ref={sectionListRef}
          sections={sections.list}
          renderSectionHeader={renderSectionHeader}
          stickySectionHeadersEnabled
          // A calendar renders every row down to today and a screen more, so it can open there.
          {...(view?.kind === "calendar"
            ? {
                initialNumToRender: sections.list
                  .slice(0, sections.todayIndex)
                  .reduce((rows, day) => rows + day.data.length + 2, SCREEN_ROWS),
              }
            : {})}
          onContentSizeChange={() => {
            // Mid-read this waits: the list the read's end starts scrolls, or this one if the read fails.
            laidOut.current = true;
            scrollToToday();
          }}
          onScrollToIndexFailed={() => {
            if (todayRetries.current++ >= TODAY_RETRIES) return;
            scrollsToToday.current = true;
            setTimeout(() => latestScrollToToday.current(), 50);
          }}
          {...listProps}
          // Once someone touches or scrolls the calendar, it stays where it is, so the row under a finger keeps its tap.
          onTouchStart={() => {
            if (sections.list.length) scrollsToToday.current = false;
          }}
          onScrollBeginDrag={() => {
            scrollsToToday.current = false;
            listProps.onScrollBeginDrag();
          }}
        />
      ) : (
        <FlatList data={shownRecords} {...listProps} />
      )}
      {canEdit && collection ? (
        <CreateNameSheet
          open={creating}
          title={collectionWords.newRecord}
          placeholder={collectionWords.recordNamePlaceholder}
          fallbackError={collectionWords.couldntCreateRecord}
          validate={(entered) => {
            const built = buildTargetPath(collection.path, entered, ".md");
            if (!built.ok)
              return {
                ok: false,
                error: entered.trim()
                  ? collectionWords.invalidRecordName
                  : collectionWords.recordNameRequired,
              };
            return { ok: true, value: entered.trim().replace(/\.md$/i, "").trim() };
          }}
          submit={(active, client, value, requestId) =>
            documentCollectionWrites(client, active.workspaceId).createRecord({
              collectionPath: collection.path,
              name: value,
              requestId,
            })
          }
          refusalText={(res) =>
            res.refusal === "path-exists" ? collectionWords.recordExists : res.reason
          }
          invalidate={(active, path) => {
            active.invalidate(views.files);
            active.invalidate(views.page(path), true);
          }}
          onClose={() => setCreating(false)}
          onCreated={(path) => {
            setCreating(false);
            openPath(path);
          }}
        />
      ) : null}
    </View>
  );
}

const recordPath = (record: DocumentCollectionRecord) => record.path;

type RowField = {
  readonly name: string;
  readonly type: FieldInputSpec["type"];
  readonly relation: boolean;
};

function CapAction(props: { readonly label: string; readonly onPress: () => void }) {
  const theme = useTheme();
  return (
    <SpringPressable
      onPress={props.onPress}
      hitSlop={8}
      android_ripple={ripple(theme)}
      style={({ pressed }) => [styles.sortCapBtn, pressOpacity(pressed)]}
      accessibilityRole="button"
      accessibilityLabel={props.label}
    >
      <Text style={[styles.sortCapAction, { color: theme.accent }]}>{props.label}</Text>
    </SpringPressable>
  );
}

/** A record's row: its title, up to two fields that have a value, then the records it links to. */
const DocumentRecordRow = memo(function DocumentRecordRow(props: {
  record: DocumentCollectionRecord;
  fields: readonly RowField[];
  labels: Readonly<Record<string, string>>;
  jsonLabels: Readonly<Record<string, string>>;
  paths: Readonly<Record<string, string>>;
  canEdit: boolean;
  deleting: boolean;
  onOpen(record: DocumentCollectionRecord): void;
  onOpenPath(path: string): void;
  onActions(record: DocumentCollectionRecord): void;
}) {
  const { record, fields, labels, paths } = props;
  const theme = useTheme();
  // Stops at the two details shown, so a wide Collection formats no fields it would drop.
  const details: string[] = [];
  const links: Array<{ id: string; label: string; path: string }> = [];
  for (const field of fields) {
    let value = record.values[field.name];
    if (field.relation) {
      const { linked, unlinked } = splitRelation(value, paths);
      for (const id of linked)
        if (links.length < ROW_LINKS && !links.some((link) => link.id === id))
          links.push({ id, label: labels[id] ?? id, path: paths[id]! });
      value = unlinked;
    }
    if (details.length === 2) continue;
    const text = rowText(
      shownValue({ type: field.type }, value, {}, field.relation ? props.jsonLabels : undefined),
      field.name,
    );
    if (text !== null) details.push(text);
  }
  return (
    <View style={[styles.rowOuter, { borderColor: theme.line }]}>
      <View style={styles.rowWrap}>
        <RowPressable
          onPress={() => props.onOpen(record)}
          android_ripple={ripple(theme)}
          style={({ pressed }) => [styles.recordRow, pressFill(theme, pressed)]}
          accessibilityRole="button"
          accessibilityLabel={[record.title, ...details].join(", ")}
        >
          <Text style={[styles.recordTitle, { color: theme.ink }]} numberOfLines={1}>
            {record.title}
          </Text>
          {details.length > 0 ? (
            <Text style={[styles.recordDetail, { color: theme.muted }]} numberOfLines={1}>
              {details.join(" · ")}
            </Text>
          ) : null}
        </RowPressable>
        {props.canEdit ? (
          props.deleting ? (
            <View style={styles.iconBtn}>
              <ActivityIndicator size="small" accessibilityLabel={documentWords.deleting} />
            </View>
          ) : (
            <SpringPressable
              onPress={() => props.onActions(record)}
              android_ripple={ripple(theme, true)}
              style={({ pressed }) => [styles.iconBtn, pressOpacity(pressed, 0.7)]}
              accessibilityRole="button"
              accessibilityLabel={collectionWords.actionsFor(record.title)}
            >
              <Ellipsis size={18} color={theme.muted} strokeWidth={2} />
            </SpringPressable>
          )
        ) : null}
      </View>
      {links.length ? <RelationPills links={links} onOpen={props.onOpenPath} /> : null}
    </View>
  );
});

export function NewDocumentCollectionSheet(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onCreated: (folder: string) => void;
}) {
  return (
    <CreateNameSheet
      open={props.open}
      title={collectionWords.newCollection}
      placeholder={collectionWords.collectionNamePlaceholder}
      fallbackError={collectionWords.couldntCreateCollection}
      validate={(entered) => {
        const checked = validateCollectionFolderName(entered);
        return checked.ok ? { ok: true, value: checked.folder } : checked;
      }}
      submit={(active, client, folder, requestId) =>
        documentCollectionWrites(client, active.workspaceId).createCollection({
          folder,
          name: folder,
          requestId,
        })
      }
      refusalText={(res) =>
        res.refusal === "folder-occupied" ? collectionWords.folderOccupied : res.reason
      }
      invalidate={(active) => {
        active.invalidate(views.files);
        active.invalidate(views.documentCollections);
      }}
      onClose={props.onClose}
      onCreated={props.onCreated}
    />
  );
}

function CreateNameSheet(props: {
  readonly open: boolean;
  readonly title: string;
  readonly placeholder: string;
  readonly fallbackError: string;
  readonly validate: (
    entered: string,
  ) =>
    | { readonly ok: true; readonly value: string }
    | { readonly ok: false; readonly error: string };
  readonly submit: (
    active: WorkspaceData,
    client: ReturnType<typeof useSignIn>["client"],
    value: string,
    requestId: string,
  ) => Promise<DocumentCollectionWriteResult>;
  readonly refusalText: (
    res: Extract<DocumentCollectionWriteResult, { readonly ok: false }>,
  ) => string;
  readonly invalidate: (active: WorkspaceData, path: string) => void;
  readonly onClose: () => void;
  readonly onCreated: (path: string) => void;
}) {
  const theme = useTheme();
  const { data } = useAccountStores();
  const signIn = useSignIn();
  const problemText = useProblemText();
  const mounted = useMounted();
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef<string | null>(null);
  useEffect(() => {
    if (!props.open) return;
    setName("");
    setSaving(false);
    setError(null);
    requestId.current = null;
  }, [props.open]);

  const run = async () => {
    if (saving || !data) return;
    const checked = props.validate(name);
    if (!checked.ok) {
      setError(checked.error);
      haptics.refused();
      return;
    }
    const active = data;
    requestId.current ??= newFileRequestId();
    setSaving(true);
    setError(null);
    try {
      const res = await props.submit(active, signIn.client, checked.value, requestId.current);
      if (!mounted.current || !signIn.isCurrent() || !active.isOpen()) return;
      if (!res.ok) {
        setError(props.refusalText(res));
        haptics.refused();
        return;
      }
      requestId.current = null;
      props.invalidate(active, res.path);
      props.onCreated(res.path);
    } catch (cause) {
      if (!mounted.current || !signIn.isCurrent() || !active.isOpen()) return;
      const prob = shownProblem(cause);
      setError(prob ? problemText(prob) : props.fallbackError);
      haptics.refused();
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  return (
    <SheetModal
      open={props.open}
      title={props.title}
      saving={saving}
      savingLabel={collectionWords.creating}
      actionLabel={collectionWords.create}
      dirty={name !== ""}
      avoidKeyboard
      onClose={props.onClose}
      onAction={() => void run()}
    >
      <ScrollView
        contentContainerStyle={styles.form}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <TextInput
          value={name}
          onChangeText={(next) => {
            setName(next);
            setError(null);
            requestId.current = null;
          }}
          placeholder={props.placeholder}
          placeholderTextColor={theme.subtle}
          editable={!saving}
          autoFocus
          returnKeyType="done"
          onSubmitEditing={() => void run()}
          accessibilityLabel={props.title}
          style={[
            styles.input,
            {
              color: theme.ink,
              backgroundColor: theme.panel,
              borderColor: error ? theme.danger : theme.line,
            },
          ]}
        />
        {error ? (
          <Text style={[styles.fieldError, { color: theme.danger }]} accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
      </ScrollView>
    </SheetModal>
  );
}

export function PropertyEditorSheet(props: {
  readonly open: boolean;
  readonly field: FieldDefinition | null;
  readonly value: RecordValue;
  readonly saving: boolean;
  readonly allowDismissWhileSaving?: boolean;
  readonly error: string | null;
  readonly relationLabels?: Readonly<Record<string, string>>;
  readonly onClose: () => void;
  readonly onSave: (value: RecordValue, labels?: Readonly<Record<string, string>>) => void;
}) {
  const { open, field, value } = props;
  if (!open || !field) return null;
  return (
    <PropertyEditorBody key={`${field.name}:${JSON.stringify(value)}`} {...props} field={field} />
  );
}

function PropertyEditorBody(props: {
  readonly open: boolean;
  readonly field: FieldDefinition;
  readonly value: RecordValue;
  readonly saving: boolean;
  readonly allowDismissWhileSaving?: boolean;
  readonly error: string | null;
  readonly relationLabels?: Readonly<Record<string, string>>;
  readonly onClose: () => void;
  readonly onSave: (value: RecordValue, labels?: Readonly<Record<string, string>>) => void;
}) {
  const { open, field, value, saving, allowDismissWhileSaving, error, onClose, onSave } = props;
  const theme = useTheme();
  const { data } = useAccountStores();
  const signIn = useSignIn();
  const [draft, setDraft] = useState<Draft>(() => openedDraft(field, value));
  const [opened] = useState(() => JSON.stringify(openedDraft(field, value)));
  const [localError, setLocalError] = useState<string | null>(null);
  const [labels, setLabels] = useState<Readonly<Record<string, string>>>(() =>
    toJsonKeyLabels(props.relationLabels),
  );
  const [modalShown, setModalShown] = useState(Platform.OS !== "android");

  const loadRelations = useCallback(
    async (term: string, after: RecordCursor | null, signal: AbortSignal) => {
      if (!data || field.type !== "relation")
        return { options: [], next: null, searchUnsupported: false };
      const { value: page } = await readDocumentCollectionRecords(
        signIn.client,
        data.workspaceId,
        {
          collectionPath: field.collection,
          ...(after && typeof after.id === "string" ? { afterPath: after.id } : {}),
          ...(term ? { search: term } : {}),
        },
        signal,
      );
      if (page.kind !== "ready") return { options: [], next: null, searchUnsupported: false };
      return {
        options: page.records.flatMap((r) =>
          r.recordId ? [{ value: r.recordId, label: r.title }] : [],
        ),
        next: page.nextPath ? { id: page.nextPath, value: null } : null,
        searchUnsupported: false,
      };
    },
    [data, field, signIn],
  );

  const commit = (nextDraft: Draft = draft) => {
    if (saving) return;
    const coerced = coerceDocumentFieldValue(field, nextDraft);
    if (!coerced.ok) {
      setLocalError(coerced.error);
      haptics.refused();
      return;
    }
    setLocalError(null);
    const plainLabels =
      field.type === "relation"
        ? Object.fromEntries(
            Object.entries(labels).flatMap(([k, l]) => {
              try {
                const id = JSON.parse(k);
                return typeof id === "string" ? [[id, l]] : [];
              } catch {
                return [];
              }
            }),
          )
        : undefined;
    onSave(coerced.value, plainLabels);
  };

  const shownError = localError ?? error;

  return (
    <SheetModal
      open={open}
      title={field.name}
      saving={saving}
      allowDismissWhileSaving={allowDismissWhileSaving}
      savingLabel={collectionWords.saving}
      actionLabel={collectionWords.save}
      dirty={JSON.stringify(draft) !== opened}
      avoidKeyboard={field.type !== "relation"}
      onClose={onClose}
      onAction={() => commit()}
      onShow={() => setModalShown(true)}
    >
      {field.type === "relation" ? (
        <>
          {shownError ? (
            <Text
              style={[styles.errLine, styles.errPad, { color: theme.danger }]}
              accessibilityRole="alert"
            >
              {shownError}
            </Text>
          ) : null}
          <RelationPicker
            name={field.name}
            many={field.many}
            selected={Array.isArray(draft) ? (draft as readonly RecordId[]) : []}
            labels={labels}
            load={loadRelations}
            onChange={(next, nextLabels) => {
              setDraft(next);
              setLabels(nextLabels);
              setLocalError(null);
            }}
          />
        </>
      ) : (
        <ScrollView
          contentContainerStyle={styles.form}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          <FieldInput
            field={fieldSpec(field)}
            draft={draft}
            onChange={(next) => {
              setDraft(next);
              setLocalError(null);
            }}
            onSubmit={() => commit()}
            inlineDate
            deferAutoOpenDate={!modalShown}
            autoFocus
            disabled={saving}
            error={shownError}
            onClearDate={value === null || value === "" ? null : () => commit("")}
          />
        </ScrollView>
      )}
    </SheetModal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  iconBtn: { minWidth: TOUCH, minHeight: TOUCH, alignItems: "center", justifyContent: "center" },
  headerButtons: { flexDirection: "row" },
  pad: { paddingHorizontal: 16, paddingBottom: 8 },
  errLine: { fontSize: 14, paddingHorizontal: 16, paddingBottom: 8 },
  errPad: { paddingTop: 12 },
  rowOuter: { borderBottomWidth: StyleSheet.hairlineWidth },
  rowWrap: { flexDirection: "row", alignItems: "center", paddingRight: 4 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: TOUCH,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sectionTitle: { flex: 1, fontSize: 15, fontWeight: "600", fontVariant: ["tabular-nums"] },
  sectionCount: { fontSize: 15, fontVariant: ["tabular-nums"] },
  recordRow: {
    flex: 1,
    minHeight: TOUCH,
    justifyContent: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 2,
  },
  recordTitle: { fontSize: 17 },
  recordDetail: { fontSize: 15 },
  form: { padding: 16, gap: 16, paddingBottom: 48 },
  input: {
    fontSize: 17,
    minHeight: TOUCH,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  fieldError: { fontSize: 14, lineHeight: 20 },
  sortCap: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  sortCapText: { width: "100%", fontSize: 13, textAlign: "center" },
  sortCapBtn: { minHeight: TOUCH, justifyContent: "center", paddingHorizontal: 12 },
  sortCapAction: { fontSize: 14, fontWeight: "600" },
  more: { alignItems: "center", paddingVertical: 8 },
});
