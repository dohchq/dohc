import { appWords } from "@dohc/interface-words/apps";
import { collectionWords } from "@dohc/interface-words/collections";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { workspaceWords } from "@dohc/interface-words/workspace";
import * as Crypto from "expo-crypto";
import { haptics } from "../haptics";
import { LegendList } from "@legendapp/list/react-native";
import { Stack, useIsFocused, useRouter } from "expo-router";
import {
  AppWindow,
  ChevronRight,
  Ellipsis,
  Folder,
  FolderOpen,
  Plus,
  Search,
  Table2,
  Trash2,
} from "../icons";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { useVisible } from "../conversation/useVisible";
import { SettingsButton } from "../account/SettingsButton";
import { HeaderButton } from "../AndroidHeader";
import { kindIcon } from "../KindGlyph";
import type { AppsState } from "../apps/appStore";
import { useCanvasSession } from "../canvas/CanvasSession";
import { canvasNames } from "../canvas/connected/model";
import type { KeptChange } from "../collections/keptChanges";
import { NewDocumentCollectionSheet } from "../collections/DocumentCollectionScreens";
import { SectionHeader } from "../chats/SectionHeader";
import { useWorkspaces } from "../chats/Workspaces";
import { choose } from "../confirm";
import { appState } from "../apps/reviewControls";
import { useOpenApp } from "../apps/useOpenApp";
import { INBOX_COLLECTION_PATH } from "@dohc/workspace-contracts/inbox";
import { OfflineBand } from "../notices/OfflineBand";
import { shownProblem } from "../server/client";
import { captureTitle, type QueuedCapture } from "../server/captureQueue";
import { canWriteFiles } from "../server/fileWrites";
import { appName, type PhoneApp } from "../server/phoneApps";
import { createSketch } from "../server/phoneSketches";
import { views, type ReadProblem } from "../server/workspaceData";
import { uniqueSketchPath } from "../sketches/sketchList";
import { useExpectSketch } from "../sketches/useExpectSketch";
import { useTheme } from "../theme";
import { useAccessibilityTextSize, useLineClamp } from "../textScale";
import { pressFill, pressOpacity, ripple, TOUCH } from "../touch";
import { fileRoute } from "../workspace/fileRoute";
import { collectionRoute } from "../collections/collectionRoute";
import { EmptyLine, HoldRow, NoWorkspace, RetryRow } from "../workspace/ListStates";
import { useServerUnreachable } from "../workspace/serverUnreachable";
import { useFailureNotice, useView } from "../workspace/useView";
import { useFileLifecycle } from "./FileNameSheet";
import { CaptureActions } from "./CaptureActions";
import { LandsOnCapture, useCaptureLanding } from "./captureLanding";
import { QuickCaptureSheet } from "./QuickCaptureSheet";
import { useStartUpload } from "./UploadProvider";
import {
  appGroups,
  checkCollections,
  flattenHomeTree,
  homeItems,
  keepHomeItems,
  nameHomeTree,
  NO_HOME_ITEMS,
  prepareHomeTree,
  revealedPages,
  withUnsent,
  type HomeItem,
  type HomeRow,
  type HomeSection,
  type HomeTree,
} from "./homeModel";
import { RowPressable, useRowPress } from "../useRowPress";
import { Rotating } from "../Rotating";
import { useLatest } from "../useLatest";
import { SpringPressable } from "../SpringPressable";

const NO_APPS: AppsState = { apps: null, unsent: [], problem: null, failures: 0, serverReads: 0 };
const nothing = () => () => undefined;
const NO_CHANGES: readonly KeptChange[] = [];
const noChanges = () => NO_CHANGES;

// All work in a signed-in build, in the desktop Home's order: the open workspace's apps, one row per root folder
// (homeModel.ts); then its pages, in the folders that hold them, then its sketches, its transactional Collections, and
// last its other files.
// A page opens to read; a folder opens in place; an approved app opens, and one that waits for a review opens its
// review (useOpenApp.ts); a Collection opens its records; other files open in the binary viewer.
// The list reads again when the feed reports a file change.
export function ServerHome() {
  const theme = useTheme();
  const router = useRouter();
  const { current } = useWorkspaces();
  const { data, signIn, apps } = useAccountStores();
  const [pulling, setPulling] = useState<number | null>(null);
  const refresh = useCallback(() => {
    if (!data) return;
    const { instance } = data;
    setPulling(instance);
    void Promise.allSettled([
      data.refresh(views.files),
      data.refresh(views.documentCollections),
      data.refresh(views.collections),
      apps?.refresh(),
    ]).then(() => setPulling((shown) => (shown === instance ? null : shown)));
  }, [data, apps]);
  const canEditFiles = canWriteFiles(data, current);
  const lifecycle = useFileLifecycle(current);
  const [creatingCollection, setCreatingCollection] = useState(false);
  const [capturing, setCapturing] = useState<boolean | QueuedCapture>(false);
  // Upload file sends from above the screens, so its send and Try again outlive leaving All work (UploadProvider.tsx).
  const startUpload = useStartUpload();
  // The open workspace's list starts a sketch and reports when the live file list is ready for it.
  const newSketch = useRef<(() => void) | null>(null);
  const [canCreateSketch, setCanCreateSketch] = useState(false);
  useEffect(() => {
    setCreatingCollection(false);
    // A new capture has its own home, so only a draft of the last workspace goes with it.
    setCapturing((shown) => shown === true);
  }, [data?.workspaceId, data?.instance]);
  // A workspace switch closes the sheet, so the page is made in the workspace that opened it.
  const openCreate = () =>
    data && lifecycle.openCreate((path) => router.push(fileRoute("page", data.workspaceId, path)));
  // Both platforms keep the choices from the workspace that opened the sheet. Native toolbar
  // menu events carry only an item position, which can resolve to a different workspace's action.
  const openCreateMenu = () => {
    const options = [
      { label: workspaceWords.quickCapture, run: () => setCapturing(true) },
      { label: workspaceWords.newPage, run: openCreate },
      ...(canCreateSketch
        ? [{ label: workspaceWords.newSketch, run: () => newSketch.current?.() }]
        : []),
      { label: workspaceWords.uploadFile, run: startUpload },
      { label: collectionWords.newCollection, run: () => setCreatingCollection(true) },
    ];
    void choose({ title: workspaceWords.pages, options }).then((picked) => {
      if (picked !== null && data?.isOpen() && signIn?.isCurrent()) options[picked]?.run();
    });
  };
  // The header reads the latest render's menu, so it is sent again only when what it shows changes.
  const headerActions = useLatest({ openCreateMenu });
  const hasWorkspace = Boolean(current);
  const options = useMemo(
    () => ({
      title: workspaceWords.allWork,
      headerRight:
        Platform.OS === "android"
          ? () => (
              <View style={styles.headerRight}>
                {hasWorkspace ? (
                  <HeaderButton
                    icon={Search}
                    label={workspaceWords.search}
                    onPress={() => router.push("/search")}
                  />
                ) : null}
                {canEditFiles ? (
                  <HeaderButton
                    icon={Plus}
                    label={collectionWords.create}
                    onPress={() => headerActions.current.openCreateMenu()}
                  />
                ) : null}
                <SettingsButton />
              </View>
            )
          : undefined,
    }),
    [hasWorkspace, canEditFiles, router, headerActions],
  );
  const refreshing = data !== null && pulling === data.instance;
  return (
    <>
      <Stack.Screen options={options} />
      {Platform.OS === "ios" ? (
        <Stack.Toolbar placement="right">
          {current ? (
            <Stack.Toolbar.Button
              icon="magnifyingglass"
              accessibilityLabel={workspaceWords.search}
              onPress={() => router.push("/search")}
            />
          ) : null}
          {canEditFiles ? (
            <Stack.Toolbar.Button
              icon="plus"
              accessibilityLabel={collectionWords.create}
              onPress={openCreateMenu}
            />
          ) : null}
          <Stack.Toolbar.View hidesSharedBackground>
            <SettingsButton />
          </Stack.Toolbar.View>
        </Stack.Toolbar>
      ) : null}
      {current ? (
        <Files
          key={current.id}
          workspaceId={current.id}
          workspace={current.name}
          canEditFiles={canEditFiles}
          listsDeleted={canEditFiles && current.deletedFilesAvailable === true}
          deletingPath={lifecycle.deletingPath}
          openActions={lifecycle.openActions}
          onEditCapture={setCapturing}
          newSketch={newSketch}
          onCanCreateSketch={setCanCreateSketch}
          refresh={data ? { refreshing, onRefresh: refresh } : undefined}
        />
      ) : (
        // No workspace open: the list's header says why, and there are no rows to draw.
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          refreshControl={
            data ? <RefreshControl refreshing={refreshing} onRefresh={refresh} /> : undefined
          }
          style={{ backgroundColor: theme.bg }}
          contentContainerStyle={styles.content}
        >
          {HOME_HEADER}
        </ScrollView>
      )}
      {lifecycle.sheet}
      {canEditFiles || capturing === true ? (
        <QuickCaptureSheet
          open={capturing !== false}
          draft={typeof capturing === "object" ? capturing : null}
          onClose={() => setCapturing(false)}
        />
      ) : null}
      {canEditFiles ? (
        <NewDocumentCollectionSheet
          open={creatingCollection}
          onClose={() => setCreatingCollection(false)}
          onCreated={(folder) => {
            setCreatingCollection(false);
            if (data) router.push(fileRoute("document-collection", data.workspaceId, folder));
          }}
        />
      ) : null}
    </>
  );
}

// Above the rows: the band when the server doesn't answer, and why no workspace is open, when none is.
const HOME_HEADER = (
  <>
    <OfflineBand />
    <NoWorkspace />
  </>
);
const SECTION_TITLES: Record<HomeSection, string> = {
  apps: appWords.apps,
  pages: workspaceWords.pages,
  sketches: workspaceWords.sketches,
  collections: collectionWords.collections,
  other: workspaceWords.otherFiles,
};
const itemKey = (item: HomeItem) => item.key;
const itemType = (item: HomeItem) => item.kind;

type EditableRow = Extract<HomeRow, { kind: "page" | "sketch" }>;

function Files({
  workspaceId,
  workspace,
  canEditFiles,
  listsDeleted,
  deletingPath,
  openActions,
  onEditCapture,
  newSketch,
  onCanCreateSketch,
  refresh,
}: {
  workspaceId: string;
  workspace: string;
  canEditFiles: boolean;
  /** Whether the server lists deleted pages, which the row under the files opens. */
  listsDeleted: boolean;
  deletingPath: string | null;
  openActions: ReturnType<typeof useFileLifecycle>["openActions"];
  onEditCapture: (item: QueuedCapture) => void;
  newSketch: { current: (() => void) | null };
  onCanCreateSketch: (ready: boolean) => void;
  /** Pulling down reads the workspace again, once one is read. */
  refresh?: { readonly refreshing: boolean; onRefresh(): void };
}) {
  const router = useRouter();
  const { state, retry } = useView(views.files);
  const failed = workspaceWords.filesFailed(workspace);
  useFailureNotice(`read:${workspaceId}:files`, failed, state, retry, true);
  const covered = useServerUnreachable() ? "offline" : null;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set(["other"]));
  const [showAllSketches, setShowAllSketches] = useState(false);
  const [showAllOthers, setShowAllOthers] = useState(false);
  const [creatingSketch, setCreatingSketch] = useState(false);
  const [sketchFailure, setSketchFailure] = useState<{
    problem: ReadProblem | null;
    failures: number;
  }>({
    problem: null,
    failures: 0,
  });
  const createAbort = useRef<AbortController | null>(null);
  const createAttempt = useRef<{ path: string; requestId: string } | null>(null);
  const { data, apps, collections, captureQueue, runner } = useAccountStores();
  const visible = useVisible();
  const landing = useCaptureLanding(workspaceId, visible);
  const { bottom } = useSafeAreaInsets();
  const openApp = useOpenApp(apps, runner);
  const captureState = useSyncExternalStore(captureQueue.subscribe, captureQueue.state);
  const signIn = useSignIn();
  const workspaceCaptures = useMemo(
    () =>
      captureState.items.filter(
        (item) =>
          item.origin === signIn.origin &&
          item.accountId === signIn.userId &&
          item.workspaceId === workspaceId,
      ),
    [captureState.items, signIn.origin, signIn.userId, workspaceId],
  );
  // A photo this home's server can't take could wait for good, so it has a row with Discard.
  const takesPhotos = captureState.photoHomes.has(workspaceId);
  const [pendingCaptures, refusedCaptures] = useMemo(() => {
    const goes = (item: QueuedCapture) =>
      item.stage === "sending" || (item.stage === "queued" && (!item.photo || takesPhotos));
    return [workspaceCaptures.filter(goes), workspaceCaptures.filter((item) => !goes(item))];
  }, [workspaceCaptures, takesPhotos]);
  const { state: docCollectionsState, retry: retryDocCollections } = useView(
    views.documentCollections,
  );
  const docCollectionPaths = useMemo(
    () =>
      docCollectionsState.value?.length
        ? new Set(docCollectionsState.value.map((c) => c.path))
        : undefined,
    [docCollectionsState.value],
  );
  const { canvases, deleted } = useCanvasSession().home;
  const names = useMemo(() => canvasNames({ canvases, deleted }), [canvases, deleted]);
  // The last listing's tree, so a changed file sorts only what changed. Another sign-in's or workspace's starts afresh.
  const lastTree = useRef<{ data: unknown; tree: HomeTree | null }>({ data: null, tree: null });
  const sortedTree = useMemo(() => {
    const previous = lastTree.current.data === data ? lastTree.current.tree : null;
    const tree = state.value ? prepareHomeTree(state.value, docCollectionPaths, previous) : null;
    lastTree.current = { data, tree };
    return tree;
  }, [data, state.value, docCollectionPaths]);
  const homeTree = useMemo(
    () => (sortedTree ? nameHomeTree(sortedTree, names) : null),
    [sortedTree, names],
  );
  const rows = useMemo(
    () => (homeTree ? flattenHomeTree(homeTree, expanded, showAllOthers, showAllSketches) : null),
    [homeTree, expanded, showAllOthers, showAllSketches],
  );
  const openRowActions = useCallback(
    (item: EditableRow) =>
      openActions({ title: item.name, path: item.path, objectId: item.objectId }),
    [openActions],
  );
  const canCreateSketch =
    data !== null && rows !== null && !state.fromCache && state.problem === null;
  useEffect(() => () => createAbort.current?.abort(), []);
  const toggle = useCallback((set: typeof setExpanded, key: string) => {
    haptics.tick();
    set((previous) => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  const press = useCallback(
    (row: HomeRow) => {
      if (row.kind === "folder") toggle(setExpanded, row.path);
      else if (row.kind === "page") router.push(fileRoute("page", workspaceId, row.path));
      else if (row.kind === "sketch") router.push(fileRoute("sketch", workspaceId, row.path));
      else if (row.kind === "other")
        router.push(fileRoute("file", workspaceId, row.path, { objectId: row.objectId }));
    },
    [router, toggle, workspaceId],
  );
  const startNewSketch = useCallback(async () => {
    if (!data || !canCreateSketch || creatingSketch) return;
    setCreatingSketch(true);
    setSketchFailure((prev) => ({ problem: null, failures: prev.failures }));
    const controller = new AbortController();
    createAbort.current = controller;
    try {
      const known = [...(state.value ?? [])];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const current = (createAttempt.current ??= {
          path: uniqueSketchPath(known),
          requestId: Crypto.randomUUID(),
        });
        const result = await createSketch(
          signIn.client,
          data.workspaceId,
          current,
          controller.signal,
        );
        if (controller.signal.aborted || !signIn.isCurrent() || !data.isOpen()) return;
        createAttempt.current = null;
        if (result.kind === "created") {
          void data.refresh(views.files);
          router.push(fileRoute("sketch", data.workspaceId, result.path));
          return;
        }
        known.push({ path: current.path, objectId: "", page: false });
      }
      setSketchFailure((prev) => ({ problem: "server-busy", failures: prev.failures + 1 }));
    } catch (error: unknown) {
      if (controller.signal.aborted || !signIn.isCurrent() || !data.isOpen()) return;
      const problem = shownProblem(error);
      if (problem !== null) setSketchFailure((prev) => ({ problem, failures: prev.failures + 1 }));
    } finally {
      if (createAbort.current === controller) createAbort.current = null;
      setCreatingSketch(false);
    }
  }, [canCreateSketch, creatingSketch, data, router, signIn, state.value]);
  useFailureNotice(
    `create:${workspaceId}:sketch`,
    workspaceWords.sketchCreateFailed,
    sketchFailure,
    startNewSketch,
  );
  useExpectSketch((rows?.sketches.count ?? 0) > 0);
  const pressInRow = useCallback(
    (row: HomeRow) => {
      if (row.kind === "page") data?.prefetch(views.page(row.path));
    },
    [data],
  );
  const prefetchApp = useCallback(
    (publicationId: string) => {
      apps?.prefetchReview(publicationId);
    },
    [apps],
  );
  const pagesShown = !collapsed.has("pages");
  const passed = useRef<{ data: unknown; paths: Set<string> }>({ data: null, paths: new Set() });
  useEffect(() => {
    if (!data || !rows || !pagesShown) return;
    if (passed.current.data !== data) passed.current = { data, paths: new Set() };
    data.prefetchPages(revealedPages(rows.pages, passed.current.paths));
  }, [data, rows, pagesShown]);

  // The workspace's apps and Collections read each time All work shows, its apps after an approval or a revoke, and its
  // Collections when a file changes. Collections show only when there is one; a failed read is a toast and a Notices
  // row.
  const theme = useTheme();
  const appsState = useSyncExternalStore(
    apps?.subscribe ?? nothing,
    useCallback(() => apps?.state() ?? NO_APPS, [apps]),
  );
  const { state: collectionsState, retry: retryCollections } = useView(views.collections);
  const groupedApps = useMemo(
    () => (appsState.apps ? appGroups(appsState.apps) : null),
    [appsState.apps],
  );
  const focused = useIsFocused();
  useEffect(() => {
    if (focused) void apps?.check(30_000);
  }, [focused, apps]);
  // Each time All work shows, and again once a read on its way ends.
  const collectionsLoading = collectionsState.loading;
  useEffect(() => {
    if (focused && data) checkCollections(data);
  }, [focused, data, collectionsLoading]);
  const retryApps = useCallback(() => void apps?.refresh(), [apps]);
  const appsFailed = appWords.appsFailed(workspace);
  useFailureNotice(`read:${workspaceId}:apps`, appsFailed, appsState, retryApps, "store");
  const collectionsFailed = collectionWords.collectionsFailed(workspace);
  useFailureNotice(
    `read:${workspaceId}:collections`,
    collectionsFailed,
    collectionsState,
    retryCollections,
    true,
  );
  useFailureNotice(
    `read:${workspaceId}:doc-collections`,
    collectionsFailed,
    docCollectionsState,
    retryDocCollections,
    true,
  );

  const filesFailed = state.problem !== null && state.problem !== covered;
  const appsFailedShown = appsState.problem !== null && appsState.problem !== covered;
  const unsentChanges = useSyncExternalStore(
    collections?.subscribe ?? nothing,
    collections?.unsent ?? noChanges,
  );
  const collectionsList = useMemo(
    () => withUnsent(collectionsState.value ?? NO_LIST, unsentChanges),
    [collectionsState.value, unsentChanges],
  );
  const documentCollections = docCollectionsState.value ?? NO_LIST;
  // Each row keeps its object while it reads the same, so the list draws only the rows that changed.
  const keptItems = useRef(NO_HOME_ITEMS);
  const items = useMemo(() => {
    keptItems.current = keepHomeItems(
      keptItems.current,
      homeItems({
        collapsed,
        pendingCaptures,
        refusedCaptures,
        apps: groupedApps,
        unsentKeys: appsState.unsent,
        appsFailed: appsFailedShown,
        rows,
        filesFailed,
        canCreateSketch,
        creatingSketch,
        canEditFiles,
        deletingPath,
        collections: collectionsList,
        documentCollections,
      }),
    );
    return keptItems.current.items;
  }, [
    collapsed,
    pendingCaptures,
    refusedCaptures,
    groupedApps,
    appsState.unsent,
    appsFailedShown,
    rows,
    filesFailed,
    canCreateSketch,
    creatingSketch,
    canEditFiles,
    deletingPath,
    collectionsList,
    documentCollections,
  ]);
  const handlers = useLatest({ startNewSketch });
  const roomy = useAccessibilityTextSize();
  const lines = roomy ? undefined : 1;
  const showWait = data !== null && covered === null && !refresh?.refreshing;
  useLayoutEffect(() => {
    newSketch.current = canCreateSketch ? () => void handlers.current.startNewSketch() : null;
    onCanCreateSketch(canCreateSketch);
    return () => {
      newSketch.current = null;
      onCanCreateSketch(false);
    };
  }, [canCreateSketch, newSketch, onCanCreateSketch, handlers]);
  const renderItem = useCallback(
    ({ item }: { item: HomeItem }) => {
      switch (item.kind) {
        case "captures":
          return (
            <RowPressable
              onPress={() => captureQueue.wake(workspaceId)}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [
                styles.captureRow,
                { backgroundColor: theme.panel, borderColor: theme.line },
                pressFill(theme, pressed),
              ]}
              accessibilityRole="button"
              accessibilityState={{ busy: item.sending }}
            >
              {item.sending ? <ActivityIndicator size="small" /> : null}
              <Text style={[styles.captureText, { color: theme.muted }]} numberOfLines={lines}>
                {item.sending
                  ? workspaceWords.captureSending(item.count)
                  : workspaceWords.captureWaiting(item.count)}
              </Text>
            </RowPressable>
          );
        case "refused": {
          const capture = item.capture;
          return (
            <View
              style={[
                styles.captureRow,
                roomy && styles.wrapActions,
                { backgroundColor: theme.panel, borderColor: theme.line },
              ]}
            >
              <Text
                style={[
                  styles.captureText,
                  roomy && styles.fullLine,
                  { color: capture.stage === "queued" ? theme.muted : theme.danger },
                ]}
                numberOfLines={roomy ? undefined : capture.stage === "queued" ? 2 : 6}
              >
                {capture.stage === "queued"
                  ? workspaceWords.capturePhotoWaitingFor(captureTitle(capture))
                  : capture.stage === "withheld" && capture.reason
                    ? // Its discard failed, which says nothing of whether it was sent.
                      `${captureTitle(capture)}: ${capture.reason}`
                    : `${workspaceWords.captureFailed(captureTitle(capture))} ${
                        capture.reason ??
                        (capture.stage === "withheld" ? workspaceWords.captureCouldntKeep : "")
                      }`}
              </Text>
              <CaptureActions
                capture={capture}
                onEdit={canEditFiles && capture.stage !== "queued" ? onEditCapture : undefined}
              />
            </View>
          );
        }
        case "section":
          return (
            <SectionHeader
              title={SECTION_TITLES[item.section]}
              collapsed={item.collapsed}
              unread={false}
              first={item.first}
              onToggle={() => toggle(setCollapsed, item.section)}
            />
          );
        case "hold":
          return <HoldRow indicator={showWait} />;
        case "retry":
          return item.section === "apps" ? (
            <RetryRow label={appsFailed} onRetry={retryApps} />
          ) : (
            <RetryRow label={failed} onRetry={retry} />
          );
        case "empty":
          return (
            <EmptyLine text={item.section === "apps" ? appWords.noApps : workspaceWords.noPages} />
          );
        case "app":
          return (
            <AppRow
              roomy={roomy}
              app={item.app}
              update={item.update}
              name={appName(item.app)}
              approvedBefore={item.approvedBefore}
              unsent={item.unsent}
              onPressIn={prefetchApp}
              actions={openApp}
            />
          );
        case "unsent":
          return <UnsentRow name={appName(item)} />;
        case "file":
          return (
            <Row
              roomy={roomy}
              row={item.row}
              onPress={press}
              onPressIn={pressInRow}
              {...(item.actions ? { onActions: openRowActions } : {})}
              busy={item.busy}
            />
          );
        case "showAll": {
          const label =
            item.section === "sketches"
              ? workspaceWords.showAllSketches(item.count)
              : workspaceWords.showAll(item.count);
          return (
            <RowPressable
              onPress={() =>
                item.section === "sketches" ? setShowAllSketches(true) : setShowAllOthers(true)
              }
              android_ripple={ripple(theme)}
              style={({ pressed }) => [styles.row, styles.app, pressFill(theme, pressed)]}
              accessibilityRole="button"
              {...(item.section === "other" ? { accessibilityLabel: label } : {})}
            >
              <Text style={[styles.name, { color: theme.accent }]} numberOfLines={lines}>
                {label}
              </Text>
            </RowPressable>
          );
        }
        case "newSketch":
          return (
            <RowPressable
              disabled={item.creating}
              onPress={() => void handlers.current.startNewSketch()}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [styles.row, styles.app, pressFill(theme, pressed)]}
              accessibilityRole="button"
              accessibilityState={{ busy: item.creating }}
              accessibilityLabel={
                item.creating ? workspaceWords.creatingSketch : workspaceWords.newSketch
              }
            >
              {item.creating ? (
                <ActivityIndicator size="small" />
              ) : (
                <Plus size={18} color={theme.accent} strokeWidth={2} />
              )}
              <Text style={[styles.name, { color: theme.accent }]} numberOfLines={lines}>
                {item.creating ? workspaceWords.creatingSketch : workspaceWords.newSketch}
              </Text>
            </RowPressable>
          );
        case "collection": {
          const { datasetId, path } = item;
          const row = (
            <RowPressable
              onPressIn={datasetId ? () => void collections?.prefetch(datasetId) : undefined}
              onPress={() => {
                if (datasetId) router.push(collectionRoute(workspaceId, datasetId));
                else if (path) router.push(fileRoute("document-collection", workspaceId, path));
              }}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [styles.row, styles.app, pressFill(theme, pressed)]}
              accessibilityRole="button"
              accessibilityLabel={item.name}
            >
              <Table2 size={18} color={theme.ink} strokeWidth={1.9} />
              <Text style={[styles.name, { color: theme.ink }]} numberOfLines={lines}>
                {item.name}
              </Text>
            </RowPressable>
          );
          return path === INBOX_COLLECTION_PATH ? (
            <LandsOnCapture landing={landing}>{row}</LandsOnCapture>
          ) : (
            row
          );
        }
      }
    },
    [
      theme,
      roomy,
      lines,
      showWait,
      landing,
      captureQueue,
      workspaceId,
      canEditFiles,
      onEditCapture,
      toggle,
      appsFailed,
      retryApps,
      failed,
      retry,
      prefetchApp,
      openApp,
      press,
      pressInRow,
      openRowActions,
      handlers,
      collections,
      router,
    ],
  );
  return (
    <LegendList
      data={items}
      // Rows draw again when what they read from the screen changes, not only their own item.
      extraData={renderItem}
      keyExtractor={itemKey}
      getItemType={itemType}
      estimatedItemSize={TOUCH}
      contentContainerStyle={{ paddingBottom: 24 + (Platform.OS === "android" ? bottom : 0) }}
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.bg }}
      {...(refresh ?? {})}
      ListHeaderComponent={HOME_HEADER}
      ListFooterComponent={listsDeleted ? DELETED_FOOTER : undefined}
      renderItem={renderItem}
    />
  );
}

const NO_LIST: readonly never[] = [];

function DeletedFilesRow() {
  const theme = useTheme();
  const lines = useLineClamp(1);
  const router = useRouter();
  return (
    <RowPressable
      onPress={() => router.push("/deleted-files")}
      android_ripple={ripple(theme)}
      style={({ pressed }) => [styles.row, styles.app, styles.deleted, pressFill(theme, pressed)]}
      accessibilityRole="button"
    >
      <Trash2 size={18} color={theme.muted} strokeWidth={1.9} />
      <Text style={[styles.name, styles.rowMain, { color: theme.ink }]} numberOfLines={lines}>
        {confirmWords.recentlyDeleted}
      </Text>
      <ChevronRight size={16} color={theme.subtle} strokeWidth={2} />
    </RowPressable>
  );
}
const DELETED_FOOTER = <DeletedFilesRow />;

/**
 * An app, which opens once approved, with its review on a button of its own and its newer version's review on Update,
 * and otherwise opens its review, or its newer version's, and says that it waits for one.
 */
const AppRow = memo(function AppRow(props: {
  roomy: boolean;
  app: PhoneApp;
  update: PhoneApp | null;
  name: string;
  approvedBefore: boolean;
  unsent: boolean;
  onPressIn(publicationId: string): void;
  actions: ReturnType<typeof useOpenApp>;
}) {
  const { update, name, approvedBefore, onPressIn, actions, roomy } = props;
  const note = props.unsent ? appWords.notSentLatest : null;
  const theme = useTheme();
  const opens = props.app.approved;
  const app = opens ? props.app : (update ?? props.app);
  const state = appState(app, approvedBefore);
  const wrap = roomy && opens && update !== null;
  const main = (
    <RowPressable
      onPressIn={opens ? undefined : () => onPressIn(app.publicationId)}
      onPress={() => void actions.open(app, name)}
      android_ripple={ripple(theme)}
      style={({ pressed }) => [
        styles.row,
        styles.app,
        opens ? styles.appOpens : null,
        wrap && styles.fullLine,
        pressFill(theme, pressed),
      ]}
      accessibilityRole="button"
      accessibilityLabel={[name, note, state].filter(Boolean).join(", ")}
    >
      <AppWindow size={18} color={theme.ink} strokeWidth={1.9} />
      <View style={styles.names}>
        <Text style={[styles.name, { color: theme.ink }]} numberOfLines={roomy ? undefined : 1}>
          {name}
        </Text>
        {note ? (
          <Text
            style={[styles.note, { color: theme.subtle }]}
            numberOfLines={roomy ? undefined : 1}
          >
            {note}
          </Text>
        ) : null}
        {roomy && state ? (
          <Text style={[styles.note, { color: theme.accent }]}>{state}</Text>
        ) : null}
      </View>
      {!roomy && state ? (
        <Text
          style={[note ? styles.state : styles.detail, { color: theme.accent }]}
          numberOfLines={note ? 2 : 1}
        >
          {state}
        </Text>
      ) : null}
    </RowPressable>
  );
  return opens ? (
    <View style={[styles.rowWrap, wrap && styles.wrapActions]}>
      {main}
      {update ? (
        <SpringPressable
          onPressIn={() => onPressIn(update.publicationId)}
          onPress={() => actions.review(update)}
          android_ripple={ripple(theme)}
          style={({ pressed }) => [styles.update, pressOpacity(pressed)]}
          accessibilityRole="button"
          accessibilityLabel={appWords.updateThis(name)}
        >
          <View style={[styles.dot, { backgroundColor: theme.warning }]} />
          <Text style={[styles.updateText, { color: theme.ink }]}>{appWords.update}</Text>
        </SpringPressable>
      ) : null}
      <SpringPressable
        onPressIn={() => onPressIn(app.publicationId)}
        onPress={() => actions.review(app)}
        android_ripple={ripple(theme, true)}
        style={({ pressed }) => [styles.rowMenu, pressOpacity(pressed)]}
        accessibilityRole="button"
        accessibilityLabel={appWords.reviewThis(name)}
      >
        <Ellipsis size={18} color={theme.muted} strokeWidth={2} />
      </SpringPressable>
    </View>
  ) : (
    main
  );
});

function UnsentRow({ name }: { name: string }) {
  const theme = useTheme();
  const lines = useLineClamp(1);
  return (
    <View
      style={[styles.row, styles.app]}
      accessible
      accessibilityLabel={`${name}, ${appWords.notSent}`}
    >
      <AppWindow size={18} color={theme.subtle} strokeWidth={1.9} />
      <View style={styles.names}>
        <Text style={[styles.name, { color: theme.muted }]} numberOfLines={lines}>
          {name}
        </Text>
        <Text style={[styles.note, { color: theme.subtle }]}>{appWords.notSent}</Text>
      </View>
    </View>
  );
}

const Row = memo(function Row({
  roomy,
  row,
  onPress,
  onPressIn,
  onActions,
  busy,
}: {
  roomy: boolean;
  row: HomeRow;
  onPress(row: HomeRow): void;
  onPressIn?(row: HomeRow): void;
  onActions?(row: EditableRow): void;
  busy?: boolean;
}) {
  const theme = useTheme();
  const press = useRowPress({
    onPressIn: () => onPressIn?.(row),
    onPress: () => onPress(row),
  });
  const depth = row.kind === "folder" || row.kind === "page" ? row.depth : 0;
  const folder = row.kind === "sketch" || row.kind === "other" ? row.folder : "";
  const Icon = row.kind === "folder" ? (row.open ? FolderOpen : Folder) : kindIcon(row.path);
  const name = (
    <Text style={[styles.name, { color: theme.ink }]} numberOfLines={roomy ? undefined : 1}>
      {row.name}
    </Text>
  );
  const content = (
    <>
      <View style={styles.chevron}>
        {row.kind === "folder" ? (
          <Rotating degrees={row.open ? 90 : 0}>
            <ChevronRight size={14} color={theme.muted} strokeWidth={2} />
          </Rotating>
        ) : null}
      </View>
      <Icon size={18} color={row.kind === "folder" ? theme.ink : theme.subtle} strokeWidth={1.9} />
      {roomy && folder ? (
        <View style={styles.names}>
          {name}
          <Text style={[styles.note, { color: theme.subtle }]}>{folder}</Text>
        </View>
      ) : (
        name
      )}
      {!roomy && folder ? (
        <Text style={[styles.detail, { color: theme.subtle }]} numberOfLines={1}>
          {folder}
        </Text>
      ) : null}
    </>
  );
  const actionButton =
    onActions && (row.kind === "page" || row.kind === "sketch") ? (
      busy ? (
        <View style={styles.rowMenu}>
          <ActivityIndicator size="small" accessibilityLabel={documentWords.deleting} />
        </View>
      ) : (
        <SpringPressable
          onPress={() => onActions(row)}
          android_ripple={ripple(theme, true)}
          style={({ pressed }) => [styles.rowMenu, pressOpacity(pressed)]}
          accessibilityRole="button"
          accessibilityLabel={workspaceWords.fileActions(row.name)}
        >
          <Ellipsis size={18} color={theme.muted} strokeWidth={2} />
        </SpringPressable>
      )
    ) : null;
  const style = [
    styles.row,
    // Deep folders must leave room for a name and its actions even on a narrow phone.
    {
      paddingLeft: 8 + Math.min(depth, 5) * (roomy ? 10 : 20),
      paddingRight: actionButton ? 4 : 16,
    },
    actionButton ? styles.rowMain : null,
  ];
  const main = (
    <Pressable
      {...press.handlers}
      android_ripple={ripple(theme)}
      style={[style, pressFill(theme, press.pressed)]}
      accessibilityRole="button"
      accessibilityLabel={folder ? `${row.name}, ${folder}` : row.name}
      accessibilityState={row.kind === "folder" ? { expanded: row.open } : undefined}
    >
      {content}
    </Pressable>
  );
  return actionButton ? (
    <View style={styles.rowWrap}>
      {main}
      {actionButton}
    </View>
  ) : (
    main
  );
});

const styles = StyleSheet.create({
  deleted: { marginTop: 16 },
  content: { flexGrow: 1 },
  headerRight: { flexDirection: "row", alignItems: "center" },
  rowWrap: { flexDirection: "row", alignItems: "center", paddingRight: 4 },
  wrapActions: { flexWrap: "wrap", justifyContent: "flex-end" },
  fullLine: { flexBasis: "100%" },
  rowMain: { flex: 1 },
  rowMenu: { minWidth: TOUCH, minHeight: TOUCH, alignItems: "center", justifyContent: "center" },
  row: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: TOUCH, paddingRight: 16 },
  chevron: { width: 16, alignItems: "center" },
  name: { flexShrink: 1, fontSize: 17 },
  detail: { flex: 1, fontSize: 15, textAlign: "right" },
  names: { flex: 1, paddingVertical: 4 },
  state: { maxWidth: "45%", fontSize: 15, textAlign: "right" },
  note: { fontSize: 15 },
  app: { paddingLeft: 32 },
  appOpens: { flex: 1, paddingRight: 4 },
  update: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: TOUCH,
    paddingHorizontal: 8,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  updateText: { fontSize: 15 },
  captureRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: TOUCH,
    gap: 10,
    marginHorizontal: 16,
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  captureText: { flex: 1, fontSize: 14, lineHeight: 19 },
});
