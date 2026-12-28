import { HeaderIcon } from "./HeaderIcon";
import { supportsDatasetSort } from "@dohc/security-contract/dataset-sort";
import { collectionWords } from "@dohc/interface-words/collections";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { haptics } from "../haptics";
import { Stack, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import {
  ArrowUpDown,
  ChevronRight,
  Paperclip,
  Plus,
  Square,
  SquareCheck,
  Trash2,
  Undo2,
} from "../icons";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Alert,
  ActivityIndicator,
  AppState,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { useCanvasSession } from "../canvas/CanvasSession";
import { useLatest } from "../useLatest";
import { ProblemLine } from "../account/ProblemLine";
import { outsideLink } from "@dohc/workspace-contracts/browser-url";
import { openWebLink } from "../openWebLink";
import { useBackCloses } from "../backCloses";
import { choose, confirm } from "../confirm";
import { useShowing, useVisible } from "../conversation/useVisible";
import { ActionPill } from "../notices/ActionPill";
import type {
  CollectionField,
  CollectionRecord,
  CollectionTable,
  RecordValue,
  RelationLabels,
} from "../server/phoneCollections";
import type { ReadProblem } from "../server/workspaceData";
import { useTheme } from "../theme";
import { pressFill, pressOpacity, ripple, TOUCH } from "../touch";
import { RowPressable } from "../useRowPress";
import { EmptyLine, HoldRow, ScreenFailure } from "../workspace/ListStates";
import { useProblemText } from "../workspace/useView";
import {
  hasFieldEditor,
  leadField,
  fieldEditorRoute,
  recordName,
  rowText,
  shownValue,
  supportsSearch,
} from "./collectionFields";
import { CollectionSearchBar } from "./CollectionSearchBar";
import { attachmentRoute } from "./collectionRoute";
import {
  canUndo,
  changeBlocks,
  newRecordKey,
  recordKey,
  recordRowKey,
  type RecordAction,
  type RecordChange,
  type CollectionProblem,
  type RecordForm,
  type CollectionView,
  type TableTarget,
  type WorkspaceCollections,
} from "./collectionStore";
import type { KeptChange } from "./keptChanges";
import { addRecord, KeptChangeLine, tryAgain } from "./KeptChangeLine";
import { NewRecordSheet } from "./NewRecordSheet";
import { RecordPlacement } from "./RecordPlacement";
import { RipplePressable } from "../RipplePressable";

// A Collection's records, from Home, and one record. The list reads its first table, or the one chosen, 50 records at
// a time, the next page as it nears its end. Pulling down, and a return to the foreground, read the Collection again.
// Errors show in place, as on any screen outside the tabs. New record in the list's header adds a record and opens it,
// and Delete in a record's header asks first, then deletes it and leaves its screen.

const nothing = () => () => undefined;

function useCollectionProblemText(): (problem: CollectionProblem) => string {
  const problemText = useProblemText();
  return useCallback(
    (problem) => (problem === "storage-full" ? collectionWords.storageFull : problemText(problem)),
    [problemText],
  );
}

export function CollectionScreen() {
  const { id, table, ticket, workspace } = useLocalSearchParams();
  const { collections, data } = useAccountStores();
  const { list, clearList } = useCanvasSession();
  const [opened] = useState(() => (list && list.ticket === ticket ? list : null));
  useEffect(() => {
    if (opened && opened === list) clearList();
  }, [opened, list, clearList]);
  const direct = useMemo(
    () => (typeof table === "string" && table ? { tableId: table } : undefined),
    [table],
  );
  const datasetId = opened?.datasetId ?? id;
  const target = opened?.target ?? direct;
  if (
    !collections ||
    !data?.isOpen() ||
    collections.workspaceId !== data.workspaceId ||
    (workspace !== undefined && workspace !== data.workspaceId) ||
    typeof datasetId !== "string" ||
    !datasetId ||
    (table !== undefined && !direct) ||
    ((ticket !== undefined || opened) &&
      (!opened ||
        ticket !== opened.ticket ||
        opened.instance !== data.instance ||
        opened.workspaceId !== data.workspaceId))
  )
    return (
      <>
        <Stack.Screen options={{ title: "", headerRight: undefined }} />
        <ScreenFailure text={collectionWords.collectionFailed} />
      </>
    );
  return (
    <Records
      key={JSON.stringify([data.instance, datasetId, table, ticket])}
      collections={collections}
      datasetId={datasetId}
      target={target}
    />
  );
}

function widgetSummary(target: TableTarget, table: CollectionTable, view: CollectionView) {
  const field = (id?: string) => table.fields.find((f) => f.fieldId === id);
  const by = field(target.field);
  const heading =
    by && target.kind === "calendar"
      ? collectionWords.savedCalendar(by.name)
      : by && target.kind === "board"
        ? collectionWords.savedBoard(by.name)
        : null;
  const parts = [];
  for (const { fieldId, value } of target.filters ?? []) {
    const f = field(fieldId);
    if (!f || (f.type === "relation" && !f.relation)) continue;
    const text =
      value === null
        ? collectionWords.emptyValue
        : typeof value === "boolean"
          ? value
            ? collectionWords.checked
            : collectionWords.notChecked
          : typeof value === "string" && (f.type === "text" || !value)
            ? collectionWords.searchFor(value)
            : (rowText(shownValue(f, value, view.files, view.relations[fieldId]), f.name) ??
              JSON.stringify(value));
    parts.push(f.name + " · " + text);
  }
  const sorted = field(view.sort?.fieldId);
  if (sorted && view.sort) parts.push(sorted.name + (view.sort.direction === "asc" ? " ↑" : " ↓"));
  return { heading, parts };
}

/** Whether the table's form can still take what the new record holds. Without fields, it would add an empty one. */
const entersAgain = ({ request }: KeptChange["change"], table: CollectionTable) =>
  table.createFields.length > 0 || !("values" in request && request.values);

function useReloadOnReturn(collections: WorkspaceCollections | null) {
  useEffect(() => {
    if (!collections) return;
    let away = AppState.currentState === "background";
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "background") away = true;
      else if (next === "active" && away) {
        away = false;
        void collections.reload();
      }
    });
    return () => subscription.remove();
  }, [collections]);
}

function Records({
  collections,
  datasetId,
  target,
}: {
  collections: WorkspaceCollections;
  datasetId: string;
  target?: TableTarget;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const navigation = useNavigation();
  const problemText = useCollectionProblemText();
  const state = useSyncExternalStore(collections.subscribe, collections.view);
  const actions = useSyncExternalStore(collections.subscribe, collections.actions);
  const everyUnsent = useSyncExternalStore(collections.subscribe, collections.unsent);
  const unsent = everyUnsent.filter(({ change }) => change.request.datasetId === datasetId);
  const unread = useSyncExternalStore(collections.subscribe, collections.unsentUnread);
  const [searchInput, setSearchInput] = useState(target?.search ?? "");
  const [form, setForm] = useState<RecordForm | null>(null);
  // What the person last asked to enter, so an earlier one that waited for its table never takes its place.
  const entering = useRef(0);
  useEffect(() => {
    void collections.open(datasetId, target);
    return () => collections.close(datasetId);
  }, [collections, datasetId, target]);
  useReloadOnReturn(collections);
  const reload = useCallback(() => void collections.reload(), [collections]);
  const more = useCallback(() => void collections.more(), [collections]);
  const view = state?.datasetId === datasetId && state.target === target ? state : null;
  const description = view?.description;
  const table = description?.tables.find((table) => table.tableId === view?.tableId);
  const widget = target?.kind ? target : undefined;
  const savedSearch = widget?.search ?? "";
  const savedSort = widget?.sort ?? null;
  const query = widget ? searchInput : searchInput.trim();
  const changed =
    searchInput !== savedSearch ||
    (!!view &&
      (view.sort?.fieldId !== savedSort?.fieldId || view.sort?.direction !== savedSort?.direction));
  const clearQuery = useCallback(() => {
    setSearchInput(savedSearch);
    void collections.setQuery({ search: savedSearch, sort: savedSort });
  }, [collections, savedSearch, savedSort]);
  useEffect(() => {
    if (view) setSearchInput(view.search);
    setForm(null);
  }, [view?.tableId]);
  useEffect(() => {
    if (!view || query === view.search) return;
    const timer = setTimeout(() => {
      if (collections.view() === view) void collections.setQuery({ search: query });
    }, 250);
    return () => clearTimeout(timer);
  }, [query, view, collections]);
  useBackCloses(changed, clearQuery);
  const open = useCallback(
    (record: CollectionRecord) => {
      if (
        view &&
        navigation.isFocused() &&
        collections.view() === view &&
        collections.openRecord(record)
      )
        router.push("/collection-record");
    },
    [router, collections, view, navigation],
  );
  const added = (opened: boolean) => {
    if (opened && navigation.isFocused()) router.push("/collection-record");
  };
  /** Opens the form on the unsent record `id`, or on a new one. A table without fields to fill adds it at once. */
  const startRecord = async (fields: boolean, id?: string) => {
    entering.current += 1;
    const next = collections.newRecord(id);
    if (!next) return;
    if (fields) setForm(next);
    else added((await addRecord(collections, next)) === "opened");
  };
  const enterAgain = async ({ id, change }: KeptChange) => {
    const asked = ++entering.current;
    if (change.kind === "edit") {
      const done = await collections.openUnsent(id);
      if (entering.current !== asked) return;
      if (done === "gone") Alert.alert(collectionWords.changedRecordGone);
      return added(done === "opened");
    }
    if (collections.view()?.tableId !== change.request.tableId)
      await collections.chooseTable(change.request.tableId);
    if (entering.current !== asked || !navigation.isFocused()) return;
    const now = collections.view();
    const into = now?.description?.tables.find((table) => table.tableId === now.tableId);
    if (into?.tableId !== change.request.tableId || !into.canCreate || !entersAgain(change, into))
      return;
    await startRecord(into.createFields.length > 0, id);
  };
  /** The changes that haven't saved, whether or not the list or their records can be read. */
  const keptLines =
    unsent.length > 0 || unread ? (
      <View style={styles.problem}>
        {unread ? (
          <ProblemLine
            text={collectionWords.keptUnread}
            onRetry={() => void collections.reload()}
          />
        ) : null}
        {unsent.map((entry) => {
          const { change } = entry;
          const reachable =
            view?.description?.tables.some(
              (table) =>
                table.tableId === change.request.tableId &&
                (change.kind === "edit"
                  ? table.canRead
                  : table.canCreate &&
                    entersAgain(change, table) &&
                    (!target?.kind || table.tableId === view.tableId)),
            ) === true;
          return (
            <KeptChangeLine
              key={entry.id}
              entry={entry}
              cause={problemText}
              named
              onRetry={() =>
                tryAgain(collections, entry.id).then((sent) => added(sent === "opened"))
              }
              onDiscard={() =>
                void collections.discardUnsent(entry.id, entry.change.request.idempotencyKey)
              }
              enter={
                reachable
                  ? {
                      label:
                        change.kind === "edit"
                          ? collectionWords.openRecordOf
                          : entry.check || !change.names.fields.length
                            ? collectionWords.addAgain
                            : collectionWords.edit,
                      run: () => enterAgain(entry),
                    }
                  : undefined
              }
            />
          );
        })}
      </View>
    ) : null;
  const newKey = table ? newRecordKey(datasetId, table.tableId) : null;
  const adding = newKey ? actions.get(newKey) : undefined;
  const addingKept = adding?.kind === "create" ? adding.kept : undefined;
  const sortable = table ? table.fields.filter(supportsDatasetSort) : [];
  const sortField =
    view?.sort && table ? table.fields.find((f) => f.fieldId === view.sort!.fieldId) : null;
  const pickSort = async () => {
    if (!sortable.length) return;
    const cur = view?.sort ?? null;
    const items: Array<{ label: string; run(): void }> = [
      ...(cur
        ? [
            {
              label: collectionWords.reverseOrder,
              run: () =>
                void collections.setQuery({
                  sort: {
                    fieldId: cur.fieldId,
                    direction: cur.direction === "asc" ? "desc" : "asc",
                  },
                }),
            },
            {
              label: collectionWords.defaultOrder,
              run: () => void collections.setQuery({ sort: null }),
            },
          ]
        : []),
      ...sortable.map((f) => ({
        label: f.name,
        run: () =>
          void collections.setQuery({
            sort: {
              fieldId: f.fieldId,
              direction: cur?.fieldId === f.fieldId && cur.direction === "asc" ? "desc" : "asc",
            },
          }),
      })),
    ];
    const picked = await choose({
      title: collectionWords.sortBy,
      options: items.map((i) => ({ label: i.label })),
    });
    if (picked !== null && collections.view()?.target === target && navigation.isFocused())
      items[picked]?.run();
  };
  const unavailable = !!widget && !!view?.queryUnsupported;
  const showSort = sortable.length > 0 && !view?.refused && !unavailable;
  const showCreate = table?.canCreate && !unavailable;
  const sheetOpen =
    form !== null &&
    Boolean(showCreate && table?.tableId === form.tableId && table.createFields.length > 0);

  const sortLabel =
    sortField && view?.sort
      ? collectionWords.sortedBy(sortField.name, view.sort.direction === "asc")
      : collectionWords.sort;
  const sorted = Boolean(view?.sort);
  const savingNew = adding?.state.kind === "saving" && !sheetOpen;
  const createsWithFields = (table?.createFields.length ?? 0) > 0;
  const createDisabled = createsWithFields
    ? adding?.state.kind === "saving" ||
      addingKept?.state === "checking" ||
      addingKept?.state === "saved"
    : adding !== undefined;
  // The header's buttons read the latest render's handlers, so the header is sent again only when what it shows changes.
  const headerActions = useLatest({
    pickSort: () => void pickSort(),
    create: () => void startRecord(createsWithFields, addingKept?.id),
  });
  const heading = (widget && table ? table.name : description?.name) ?? "";
  const options = useMemo(
    () => ({
      title: heading,
      headerTransparent: false,
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: false,
      headerRight:
        showSort || showCreate
          ? () => (
              <View style={styles.headerButtons}>
                {showSort ? (
                  <HeaderIcon
                    onPress={() => headerActions.current.pickSort()}
                    accessibilityLabel={sortLabel}
                  >
                    <ArrowUpDown
                      size={22}
                      color={sorted ? theme.accent : theme.ink}
                      strokeWidth={2}
                    />
                  </HeaderIcon>
                ) : null}
                {!showCreate ? null : savingNew ? (
                  <View style={styles.headerButton}>
                    <ActivityIndicator accessibilityLabel={collectionWords.saving} />
                  </View>
                ) : (
                  <HeaderIcon
                    onPress={() => headerActions.current.create()}
                    disabled={createDisabled}
                    accessibilityLabel={collectionWords.newRecord}
                  >
                    <Plus size={24} color={theme.ink} strokeWidth={2} />
                  </HeaderIcon>
                )}
              </View>
            )
          : undefined,
    }),
    [
      heading,
      theme,
      showSort,
      showCreate,
      sortLabel,
      sorted,
      savingNew,
      createDisabled,
      headerActions,
    ],
  );
  const title = <Stack.Screen options={options} />;
  if (!view || !description)
    return (
      <>
        {title}
        {keptLines ? (
          <ScrollView style={{ backgroundColor: theme.bg }}>{keptLines}</ScrollView>
        ) : null}
        {view?.problem ? (
          <ScreenFailure
            text={collectionWords.collectionFailed}
            cause={problemText(view.problem.cause)}
            onRetry={reload}
          />
        ) : (
          <HoldRow />
        )}
      </>
    );

  const summary = widget && table && !unavailable ? widgetSummary(widget, table, view) : null;
  const header = (
    <>
      {widget ? (
        <View style={styles.widget}>
          <Text numberOfLines={2} style={[styles.detail, { color: theme.muted }]}>
            {summary?.heading ?? description.name}
          </Text>
          {summary?.parts.length || changed ? (
            <View style={styles.criteria}>
              {summary?.parts.length ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={{ flexShrink: 1, flexGrow: 0 }}
                  contentContainerStyle={{ gap: 8 }}
                >
                  {summary.parts.map((part, i) => (
                    <Text
                      numberOfLines={1}
                      key={i}
                      style={[
                        styles.criterion,
                        { backgroundColor: theme.panel, color: theme.ink, borderColor: theme.line },
                      ]}
                    >
                      {part}
                    </Text>
                  ))}
                </ScrollView>
              ) : null}
              {changed ? (
                <View>
                  <ActionPill label={collectionWords.resetView} onPress={clearQuery} />
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : description.tables.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.tabsWrap}
          contentContainerStyle={styles.tables}
        >
          {description.tables.map((each) => {
            const chosen = each.tableId === view.tableId;
            return (
              <RipplePressable
                key={each.tableId}
                radius={22}
                onPress={() => {
                  haptics.tick();
                  setSearchInput("");
                  void collections.chooseTable(each.tableId);
                }}
                android_ripple={ripple(theme, false, chosen ? theme.bg : theme.ink)}
                style={({ pressed }) => [
                  styles.table,
                  { borderColor: theme.line },
                  chosen ? { backgroundColor: theme.ink, borderColor: theme.ink } : null,
                  pressOpacity(pressed, chosen ? 0.85 : 0.7),
                ]}
                accessibilityRole="button"
                accessibilityState={{ selected: chosen }}
              >
                <Text style={[styles.tableName, { color: chosen ? theme.bg : theme.ink }]}>
                  {each.name}
                </Text>
              </RipplePressable>
            );
          })}
        </ScrollView>
      ) : null}
      {table && supportsSearch(table.fields) && !view.refused && !unavailable ? (
        <CollectionSearchBar
          value={searchInput}
          onChangeText={setSearchInput}
          onSubmit={() => void collections.setQuery({ search: query })}
          onClear={() => {
            setSearchInput("");
            void collections.setQuery({ search: "" });
          }}
        />
      ) : null}
      {view.problem ? (
        <View style={styles.problem}>
          <ProblemLine
            text={`${
              table ? collectionWords.recordsFailed(table.name) : collectionWords.collectionFailed
            } ${problemText(view.problem.cause)}`}
            onRetry={view.problem.more ? more : reload}
          />
        </View>
      ) : null}
    </>
  );
  return (
    <View style={[styles.screen, { backgroundColor: theme.bg }]}>
      {title}
      {header}
      <FlatList
        style={styles.screen}
        contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={keptLines ?? undefined}
        data={view.rows}
        keyExtractor={recordRowKey}
        renderItem={({ item }) =>
          table ? (
            <RecordRow
              record={item}
              table={table}
              files={view.files}
              relations={view.relations}
              onPress={open}
            />
          ) : null
        }
        ListEmptyComponent={
          unavailable ? (
            <EmptyLine text={collectionWords.viewUnavailable} />
          ) : view.queryUnsupported ? (
            <View style={styles.unsupported}>
              <EmptyLine text={collectionWords.queryUnsupported} />
              <ActionPill label={collectionWords.clear} onPress={clearQuery} />
            </View>
          ) : view.refused && table ? (
            <EmptyLine text={collectionWords.noRead(table.name)} />
          ) : view.reading === "first" ? (
            <HoldRow />
          ) : view.problem ? undefined : (
            <EmptyLine
              text={
                view.search
                  ? collectionWords.noMatches
                  : widget?.filters?.length
                    ? collectionWords.noViewMatches
                    : collectionWords.noRecords
              }
            />
          )
        }
        ListFooterComponent={view.reading === "more" ? <HoldRow /> : undefined}
        onEndReached={more}
        onEndReachedThreshold={0.5}
        refreshControl={
          <RefreshControl refreshing={view.reading === "refresh"} onRefresh={reload} />
        }
      />
      {showCreate && table && newKey && table.createFields.length > 0 ? (
        <NewRecordSheet
          open={sheetOpen}
          form={form}
          table={table}
          collections={collections}
          kept={everyUnsent.find((entry) => entry.id === form?.id)}
          renderKept={(entry, retry) => (
            <KeptChangeLine
              entry={entry}
              cause={problemText}
              onRetry={() => retry(tryAgain(collections, entry.id))}
              onDiscard={() =>
                void collections
                  .discardUnsent(entry.id, entry.change.request.idempotencyKey)
                  .then((done) => {
                    // The form goes with its record.
                    if (done) setForm((now) => (now?.id === entry.id ? null : now));
                  })
              }
            />
          )}
          onAgreed={setForm}
          onClose={() => setForm(null)}
          onCreated={added}
        />
      ) : null}
    </View>
  );
}

/** A record's row: the field that names it, then up to two more that have a value. */
const RecordRow = memo(function RecordRow(props: {
  record: CollectionRecord;
  table: CollectionTable;
  files: Readonly<Record<string, string>>;
  relations: RelationLabels;
  onPress(record: CollectionRecord): void;
}) {
  const { record, table, files, relations } = props;
  const theme = useTheme();
  const lead = leadField(table);
  const name = recordName(lead, record.values, files, relations);
  // Stops at the two details shown, so a wide table formats no dates or relations it would drop.
  const details: string[] = [];
  for (const field of table.fields) {
    if (details.length === 2) break;
    if (field === lead) continue;
    const text = rowText(
      shownValue(field, record.values[field.fieldId], files, relations[field.fieldId]),
      field.name,
    );
    if (text !== null) details.push(text);
  }
  return (
    <RowPressable
      onPress={() => props.onPress(record)}
      android_ripple={ripple(theme)}
      style={({ pressed }) => [styles.row, pressFill(theme, pressed)]}
      accessibilityRole="button"
      accessibilityLabel={[name, ...details].join(", ")}
    >
      <Text style={[styles.name, { color: theme.ink }]} numberOfLines={1}>
        {name}
      </Text>
      {details.length ? (
        <Text style={[styles.detail, { color: theme.muted }]} numberOfLines={1}>
          {details.join(" · ")}
        </Text>
      ) : null}
    </RowPressable>
  );
});

/**
 * The record opened from the list, which stays while a refresh of the list reads pages without it. A field the
 * Collection lets the phone change opens its editor, and the record's last change shows on its field:
 * saving, or why it didn't save with what to do next. Undo in the header reverses the last saved edit.
 */
export function RecordScreen() {
  const showing = useShowing(useVisible());
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const navigation = useNavigation();
  const problemText = useCollectionProblemText();
  const { collections, data } = useAccountStores();
  const view = useSyncExternalStore(
    collections?.subscribe ?? nothing,
    useCallback(() => collections?.view() ?? null, [collections]),
  );
  // Only a record opened directly from a canvas or app has no list underneath to refresh it.
  useReloadOnReturn(view?.target?.recordId !== undefined ? collections : null);
  const changes = useSyncExternalStore(
    collections?.subscribe ?? nothing,
    useCallback(() => collections?.changes() ?? NO_CHANGES, [collections]),
  );
  const actions = useSyncExternalStore(
    collections?.subscribe ?? nothing,
    useCallback(() => collections?.actions() ?? NO_ACTIONS, [collections]),
  );
  useEffect(() => () => collections?.closeRecord(), [collections]);
  const opened = view?.opened;
  const table = view?.description?.tables.find((table) => table.tableId === opened?.tableId);
  const deletion = [...actions.values()].find(
    (a) => a.kind === "delete" && a.request.datasetId === view?.datasetId,
  );
  const deleted = deletion?.state.kind === "saved";
  const needsServerUpdate = deletion?.kind === "delete" && deletion.needsServerUpdate;
  const follow = async (work: Promise<boolean>, active: () => boolean) => {
    if ((await work) && active() && navigation.isFocused() && router.canGoBack()) router.back();
  };
  const deleteLine = () => {
    if (!collections || deletion?.kind !== "delete" || deleted || deletion.state.kind === "saving")
      return null;
    const { datasetId, tableId, recordId } = deletion.request;
    const key = recordKey(datasetId, tableId, recordId);
    return (
      <View style={styles.change}>
        {needsServerUpdate && (
          <Text style={{ color: theme.muted }}>{collectionWords.deleteServerUpdate}</Text>
        )}
        {deletion.uncertain &&
          deletion.state.kind !== "failed" &&
          deletion.state.kind !== "unconfirmed" && (
            <Text accessibilityRole="alert" style={{ color: theme.danger }}>
              {collectionWords.notConfirmed}
            </Text>
          )}
        <ChangeLine
          state={deletion.state}
          cause={problemText}
          blocked={changes.get(key)?.state.kind === "saving"}
          onRetry={
            deletion.retired
              ? undefined
              : () => {
                  const active = showing();
                  void follow(collections.retryAction(deletion, active), active);
                }
          }
          onReload={() => {
            if (collections.actions().get(key) !== deletion) return;
            collections.discardAction(key, deletion);
            if (opened) void collections.reloadRecord();
            else void collections.reload();
          }}
          onDiscard={() => collections.discardAction(key, deletion)}
        />
      </View>
    );
  };
  if (!collections || !view || !opened || !table)
    return deleteLine() ?? <ScreenFailure text={collectionWords.recordMissing} />;
  const { record, files, relations } = opened;
  const key = recordKey(view.datasetId, table.tableId, record.id);
  const last = changes.get(key);
  const deleting = deleted || deletion?.state.kind === "saving";
  const askDelete = async () => {
    const active = showing();
    const remove = collections.deleteIntent(opened, active);
    if (!remove) return;
    if (
      await confirm({
        title: collectionWords.deleteRecordTitle,
        message: collectionWords.deleteRecordBody,
        confirm: collectionWords.deleteRecord,
        destructive: true,
      })
    )
      if (active()) await follow(remove(), active);
  };
  const lead = leadField(table);
  const title = recordName(lead, record.values, files, relations);
  const edit = (fieldId: string, value?: RecordValue) =>
    router.push(fieldEditorRoute(fieldId, value));
  // Reads the record again, then opens the editor with what the person entered, if the same record is still open and
  // on top, so no editor opened meanwhile sits under it. Until it saves or is discarded, the field keeps showing it.
  const reload = async (unsaved: RecordChange) => {
    if (!(await collections.reloadRecord()) || !navigation.isFocused()) return;
    if (collections.reopen(unsaved)) edit(unsaved.change.fieldId, unsaved.change.value);
  };
  const undo = !deleting && canUndo(last);
  const changeLine = (change: RecordChange, onReload?: () => void) => {
    const { kept } = change;
    if (!kept)
      return (
        <ChangeLine
          state={change.state}
          cause={problemText}
          onRetry={() => collections.retry(key)}
          blocked={deleting}
          onReload={onReload}
          onDiscard={() => void collections.discard(key)}
        />
      );
    // The field opens its editor on a refused change, unless the record has to be read again first.
    const stale = kept.refusal?.code === "stale_record";
    return (
      <KeptChangeLine
        entry={kept}
        cause={problemText}
        blocked={deleting}
        onRetry={() => tryAgain(collections, kept.id)}
        onDiscard={() => void collections.discard(key)}
        enter={
          onReload && (kept.check || stale)
            ? { label: collectionWords.reload, run: async () => onReload() }
            : undefined
        }
      />
    );
  };
  const canDelete = collections.canDelete(opened);
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.bg }}
      contentContainerStyle={[styles.record, { paddingBottom: 48 + insets.bottom }]}
    >
      <RecordHeader
        title={title}
        undo={undo}
        canDelete={canDelete}
        deleting={deleting}
        deleteBlocked={last?.state.kind === "saving" || !!deletion || !!view.problem}
        onUndo={() => collections.undo(key)}
        onDelete={askDelete}
      />
      {view.problem ? (
        <ProblemLine
          text={`${collectionWords.recordsFailed(table.name)} ${problemText(view.problem.cause)}`}
          onRetry={() => void (view.problem?.more ? collections.more() : collections.reload())}
        />
      ) : null}
      {!needsServerUpdate && table.canDelete && !view.description?.supportsDeleteHistory && (
        <Text style={{ color: theme.muted }}>{collectionWords.deleteServerUpdate}</Text>
      )}
      {deleteLine()}
      <RecordPlacement key={JSON.stringify([data?.instance, key])} view={view} title={title} />
      {/* A field the rules dropped can't show its change, which still holds the other fields back. Reload has no editor
          to open for it, so it goes only by Discard. */}
      {last && !table.fields.some((field) => field.fieldId === last.change.fieldId)
        ? changeLine(last)
        : null}
      {table.fields.map((field) => {
        // The change shows its value on its field until it saves, when the record holds it.
        const change = last?.change.fieldId === field.fieldId ? last : undefined;
        const pending = change && change.state.kind !== "saved" ? change : undefined;
        const shown = pending
          ? { ...record, values: { ...record.values, [field.fieldId]: pending.change.value } }
          : record;
        const editable =
          field.editable &&
          hasFieldEditor(field) &&
          record.version !== null &&
          !changeBlocks(last, field.fieldId) &&
          !deleting;
        const body = (
          <>
            <Text style={[styles.label, { color: theme.muted }]}>{field.name}</Text>
            <View style={styles.valueLine}>
              <View style={styles.valueText}>
                <FieldValue
                  workspaceId={collections.workspaceId}
                  datasetId={view.datasetId}
                  tableId={table.tableId}
                  field={field}
                  record={shown}
                  files={pending?.fileNames ? { ...files, ...pending.fileNames } : files}
                  pendingAttachment={pending !== undefined}
                  relationLabels={
                    pending?.relationLabels
                      ? { ...relations[field.fieldId], ...pending.relationLabels }
                      : relations[field.fieldId]
                  }
                />
              </View>
              {pending?.state.kind === "saving" ? (
                <ActivityIndicator accessibilityLabel={collectionWords.saving} />
              ) : editable ? (
                <ChevronRight size={18} color={theme.subtle} strokeWidth={2} />
              ) : null}
            </View>
          </>
        );
        return (
          <View key={field.fieldId} style={styles.field} testID="record-field">
            {editable ? (
              <RowPressable
                onPress={() => edit(field.fieldId, pending?.change.value)}
                android_ripple={ripple(theme)}
                style={({ pressed }) => [styles.editable, pressFill(theme, pressed)]}
                accessibilityRole="button"
              >
                {body}
              </RowPressable>
            ) : (
              body
            )}
            {pending
              ? changeLine(
                  pending,
                  field.editable && hasFieldEditor(field) ? () => void reload(pending) : undefined,
                )
              : null}
          </View>
        );
      })}
    </ScrollView>
  );
}

const NO_CHANGES: ReadonlyMap<string, RecordChange> = new Map();
const NO_ACTIONS: ReadonlyMap<string, RecordAction> = new Map();

interface ChangeLineProps {
  state: RecordChange["state"] | RecordAction["state"];
  cause(problem: ReadProblem): string;
  onRetry?(): void;
  blocked?: boolean;
  onReload?(): void;
  onDiscard(): void;
}

/** Why an Undo or a deletion didn't save, and what to do next. Try again waits while another write to the record saves. */
function ChangeLine(props: ChangeLineProps) {
  const theme = useTheme();
  const { state } = props;
  if (state.kind === "saving" || state.kind === "saved") return null;
  const stale = state.kind === "refused" && state.code === "stale_record";
  const canReload = state.kind !== "failed" && (state.kind !== "refused" || stale);
  const text =
    state.kind === "failed"
      ? [collectionWords.notConfirmed, state.problem && props.cause(state.problem)]
          .filter(Boolean)
          .join(" ")
      : state.kind === "refused"
        ? stale
          ? collectionWords.recordChanged
          : collectionWords.refused(state.message)
        : state.kind === "unconfirmed"
          ? collectionWords.notConfirmed
          : collectionWords[state.kind];
  return (
    <View style={styles.change}>
      <Text style={[styles.changeText, { color: theme.danger }]} accessibilityRole="alert">
        {text}
      </Text>
      <View style={styles.actions}>
        {state.kind === "failed" && props.onRetry ? (
          <ActionPill
            label={noticesWords.tryAgain}
            onPress={props.onRetry}
            disabled={props.blocked}
          />
        ) : props.onReload && canReload ? (
          <ActionPill label={collectionWords.reload} onPress={props.onReload} />
        ) : null}
        <ActionPill label={chatWords.discard} onPress={props.onDiscard} />
      </View>
    </View>
  );
}

function FieldValue(props: {
  workspaceId: string;
  datasetId: string;
  tableId: string;
  field: CollectionField;
  record: CollectionRecord;
  files: Readonly<Record<string, string>>;
  pendingAttachment?: boolean;
  relationLabels?: Readonly<Record<string, string>>;
}) {
  const theme = useTheme();
  const router = useRouter();
  const { origin } = useSignIn();
  const shown = shownValue(
    props.field,
    props.record.values[props.field.fieldId],
    props.files,
    props.relationLabels,
  );
  if (shown.kind === "check") {
    const Mark = shown.checked ? SquareCheck : Square;
    return (
      <View
        accessible
        accessibilityLabel={shown.checked ? collectionWords.checked : collectionWords.notChecked}
      >
        <Mark size={20} color={shown.checked ? theme.accent : theme.subtle} strokeWidth={2} />
      </View>
    );
  }
  if (shown.kind === "empty") return <Text style={[styles.value, { color: theme.subtle }]}>—</Text>;
  if (shown.kind === "attachment") {
    if (props.pendingAttachment)
      return (
        <View style={styles.attachmentLink}>
          <Paperclip size={16} color={theme.muted} strokeWidth={2} />
          <Text style={[styles.value, { color: theme.muted }]} numberOfLines={2}>
            {shown.name}
          </Text>
        </View>
      );
    return (
      <Pressable
        android_ripple={ripple(theme)}
        style={({ pressed }) => [styles.attachmentLink, pressOpacity(pressed, 0.7)]}
        onPress={() =>
          router.push(
            attachmentRoute(props.workspaceId, {
              datasetId: props.datasetId,
              tableId: props.tableId,
              recordId: props.record.id,
              fieldId: props.field.fieldId,
              fileId: shown.fileId,
              name: shown.name,
            }),
          )
        }
        accessibilityRole="button"
        accessibilityLabel={`${collectionWords.openAttachment}, ${shown.name}`}
      >
        <Paperclip size={16} color={theme.accent} strokeWidth={2} />
        <Text style={[styles.value, styles.link, { color: theme.accent }]} numberOfLines={2}>
          {shown.name}
        </Text>
      </Pressable>
    );
  }
  if (shown.kind === "link") {
    const allowed = outsideLink(shown.url, origin);
    if (allowed)
      return (
        <Pressable
          android_ripple={ripple(theme)}
          style={({ pressed }) => [styles.linkTarget, pressOpacity(pressed, 0.7)]}
          onPress={() => openWebLink(allowed)}
          accessibilityRole="link"
        >
          <Text style={[styles.value, styles.link, { color: theme.accent }]}>{shown.url}</Text>
        </Pressable>
      );
    return (
      <Text style={[styles.value, { color: theme.ink }]} selectable>
        {shown.url}
      </Text>
    );
  }
  return (
    <Text style={[styles.value, { color: theme.ink }]} selectable>
      {shown.text}
    </Text>
  );
}

/** A record's header. Its buttons read the latest handlers, so it is sent again only when what it shows changes. */
function RecordHeader({
  title,
  undo,
  canDelete,
  deleting,
  deleteBlocked,
  onUndo,
  onDelete,
}: {
  title: string;
  undo: boolean;
  canDelete: boolean;
  deleting: boolean;
  deleteBlocked: boolean;
  onUndo(): void;
  onDelete(): Promise<void>;
}) {
  const theme = useTheme();
  const headerActions = useLatest({ undo: onUndo, askDelete: onDelete });
  const options = useMemo(
    () => ({
      title,
      headerTransparent: false,
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: false,
      headerRight:
        undo || canDelete
          ? () => (
              <View style={styles.headerButtons}>
                {undo ? (
                  <HeaderIcon
                    onPress={() => headerActions.current.undo()}
                    accessibilityLabel={collectionWords.undoLastEdit}
                  >
                    <Undo2 size={22} color={theme.ink} strokeWidth={2} />
                  </HeaderIcon>
                ) : null}
                {!canDelete ? null : deleting ? (
                  <View style={styles.headerButton}>
                    <ActivityIndicator accessibilityLabel={collectionWords.saving} />
                  </View>
                ) : (
                  <HeaderIcon
                    onPress={() => void headerActions.current.askDelete()}
                    disabled={deleteBlocked}
                    accessibilityLabel={collectionWords.deleteRecord}
                  >
                    <Trash2 size={22} color={theme.danger} strokeWidth={2} />
                  </HeaderIcon>
                )}
              </View>
            )
          : undefined,
    }),
    [title, theme, undo, canDelete, deleting, deleteBlocked, headerActions],
  );
  return <Stack.Screen options={options} />;
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  widget: { paddingHorizontal: 16, paddingVertical: 8, gap: 6 },
  criteria: { flexDirection: "row", alignItems: "center", gap: 8 },
  criterion: {
    fontSize: 15,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tabsWrap: { flexGrow: 0 },
  tables: { gap: 8, paddingHorizontal: 16, paddingVertical: 8 },
  table: {
    minHeight: TOUCH,
    justifyContent: "center",
    paddingHorizontal: 14,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tableName: { fontSize: 15 },
  unsupported: { alignItems: "center", gap: 8, paddingHorizontal: 16 },
  problem: { paddingHorizontal: 16 },
  row: {
    minHeight: 56,
    justifyContent: "center",
    gap: 2,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  name: { fontSize: 17 },
  detail: { fontSize: 15 },
  record: { paddingHorizontal: 16, paddingBottom: 48 },
  field: { gap: 4, paddingVertical: 10 },
  label: { fontSize: 13 },
  value: { fontSize: 17, lineHeight: 22 },
  linkTarget: { minHeight: TOUCH, justifyContent: "center" },
  attachmentLink: { minHeight: TOUCH, flexDirection: "row", alignItems: "center", gap: 6 },
  link: { textDecorationLine: "underline" },
  editable: { minHeight: TOUCH, gap: 4, marginHorizontal: -8, paddingHorizontal: 8 },
  valueLine: { flexDirection: "row", alignItems: "center", gap: 8 },
  valueText: { flex: 1 },
  headerButton: {
    minHeight: TOUCH,
    minWidth: TOUCH,
    alignItems: "center",
    justifyContent: "center",
  },
  headerButtons: { flexDirection: "row" },
  change: { gap: 8, paddingTop: 8 },
  changeText: { fontSize: 15, lineHeight: 20 },
  actions: { flexDirection: "row", gap: 8 },
});
