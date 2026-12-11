import { appWords } from "@dohc/interface-words/apps";
import { collectionWords } from "@dohc/interface-words/collections";
import { documentWords } from "@dohc/interface-words/documents";
import { workspaceWords } from "@dohc/interface-words/workspace";
import * as Crypto from "expo-crypto";
import { haptics } from "../haptics";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { Stack, useIsFocused, useRouter, useScrollToTop } from "expo-router";
import {
  AppWindow,
  ChevronRight,
  Ellipsis,
  Folder,
  FolderOpen,
  Plus,
  Search,
  Table2,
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
  type RefObject,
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
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { SettingsButton } from "../account/SettingsButton";
import { HeaderButton } from "../AndroidHeader";
import { kindIcon } from "../KindGlyph";
import type { AppsState } from "../apps/appStore";
import type { CollectionsState } from "../collections/collectionStore";
import { NewDocumentCollectionSheet } from "../collections/DocumentCollectionScreens";
import { SectionHeader } from "../chats/SectionHeader";
import { useWorkspaces } from "../chats/Workspaces";
import { choose } from "../confirm";
import { canOpenApps } from "../apps/canOpenApps";
import { appState, opensFromHome } from "../apps/reviewControls";
import { useOpenApp } from "../apps/useOpenApp";
import { defaultInboxCaptureTitle } from "@dohc/workspace-contracts/inbox";
import { OfflineBand } from "../notices/OfflineBand";
import { useShowToast } from "../notices/Toast";
import {
  MAX_WORKSPACE_UPLOAD_BYTES,
  pickDocument,
  sanitizeUploadFileName,
} from "../server/binaryFiles";
import { shownProblem } from "../server/client";
import type { QueuedCapture } from "../server/captureQueue";
import {
  canWriteFiles,
  fileWriteOperations,
  fileWriteRefusalText,
  isLifecycleManagedPath,
  newFileRequestId,
} from "../server/fileWrites";
import { appName, type PhoneApp } from "../server/phoneApps";
import { createSketch } from "../server/phoneSketches";
import { writesIn } from "../server/phoneWrites";
import { views, type ReadProblem } from "../server/workspaceData";
import { allSketchRows, uniqueSketchPath } from "../sketches/sketchList";
import { useTheme } from "../theme";
import { pressFill, pressOpacity, ripple, TOUCH } from "../touch";
import { WorkspaceButton } from "../WorkspaceButton";
import { instanceFailureState } from "../workspace/failureReports";
import { EmptyLine, HoldRow, NoWorkspace, RetryRow } from "../workspace/ListStates";
import { useServerUnreachable } from "../workspace/serverUnreachable";
import { useFailureNotice, useView } from "../workspace/useView";
import { useFileLifecycle } from "./FileNameSheet";
import { QuickCaptureSheet } from "./QuickCaptureSheet";
import {
  appGroups,
  buildHomeTree,
  flattenHomeTree,
  homeItems,
  keepHomeItems,
  NO_HOME_ITEMS,
  revealedPages,
  unsentOnly,
  type HomeItem,
  type HomeRow,
  type HomeSection,
} from "./homeModel";
import { RowPressable, useRowPress } from "../useRowPress";
import { Rotating } from "../Rotating";
import { useLatest } from "../useLatest";

const NO_APPS: AppsState = { apps: null, unsent: [], problem: null, failures: 0, serverReads: 0 };
const NO_COLLECTIONS: CollectionsState = { collections: null, problem: null, failures: 0 };
const nothing = () => () => undefined;

// Home in a signed-in build, in the desktop Home's order: the open workspace's apps, one row per root folder or Member
// app (homeModel.ts); then its pages, in the folders that hold them, then its sketches, its transactional Collections,
// and last its other files.
// A page opens to read; a folder opens in place; an approved app opens, and one that waits for a review opens its
// review (useOpenApp.ts); a Collection opens its records; other files open in the binary viewer.
// The list reads again when the feed reports a file change.
export function ServerHome() {
  const theme = useTheme();
  const router = useRouter();
  const { current } = useWorkspaces();
  const { data, apps, collections } = useAccountStores();
  const signIn = useSignIn();
  const [pulling, setPulling] = useState<number | null>(null);
  const refresh = useCallback(() => {
    if (!data) return;
    const { instance } = data;
    setPulling(instance);
    void Promise.allSettled([
      data.refresh(views.files),
      data.refresh(views.documentCollections),
      apps?.refresh(),
      collections?.refresh(),
    ]).then(() => setPulling((shown) => (shown === instance ? null : shown)));
  }, [data, apps, collections]);
  const showToast = useShowToast();
  const canEditFiles = canWriteFiles(data, current);
  const lifecycle = useFileLifecycle(current?.name ?? "");
  const [creatingCollection, setCreatingCollection] = useState(false);
  const [capturing, setCapturing] = useState<boolean | QueuedCapture>(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [uploadFailure, setUploadFailure] = useState<{
    instance: number;
    problem: ReadProblem | null;
    body?: string;
    failures: number;
  }>(() => ({
    instance: data?.instance ?? 0,
    problem: null,
    failures: 0,
  }));
  const uploadAbort = useRef<AbortController | null>(null);
  const pickingFile = useRef(false);
  // The open workspace's list starts a sketch and reports when the live file list is ready for it.
  const newSketch = useRef<(() => void) | null>(null);
  const [canCreateSketch, setCanCreateSketch] = useState(false);
  const uploadAttempt = useRef<{ path: string; requestId: string; bytesBase64: string } | null>(
    null,
  );
  useEffect(() => {
    setCreatingCollection(false);
    setCapturing(false);
    uploadAbort.current?.abort();
    uploadAttempt.current = null;
    setUploadingFile(false);
    // Keep the state object when it is already clear, so the mount run renders nothing again.
    const instance = data?.instance ?? 0;
    setUploadFailure((prev) =>
      prev.instance === instance && prev.problem === null && prev.failures === 0 && !prev.body
        ? prev
        : { instance, problem: null, failures: 0 },
    );
  }, [data?.workspaceId, data?.instance]);
  const openCreate = () =>
    lifecycle.openCreate((path) =>
      router.push({ pathname: "/page", params: { path, t0: String(Date.now()) } }),
    );
  const sendUpload = useCallback(async () => {
    const attempt = uploadAttempt.current;
    if (!data || !canEditFiles || uploadingFile || !attempt) return;
    setUploadingFile(true);
    setUploadFailure((prev) => ({
      instance: data.instance,
      problem: null,
      failures: prev.instance === data.instance ? prev.failures : 0,
    }));
    const controller = new AbortController();
    uploadAbort.current = controller;
    try {
      const result = await fileWriteOperations(signIn.client, data.workspaceId).uploadFile(
        attempt,
        controller.signal,
      );
      if (controller.signal.aborted || !signIn.isCurrent() || !data.isOpen()) return;
      uploadAttempt.current = null;
      if (result.ok) {
        data.invalidate(views.files);
        showToast({ tone: "success", title: workspaceWords.fileUploaded(result.path) });
      } else {
        setUploadFailure((prev) => ({
          instance: data.instance,
          problem: "refused",
          body: fileWriteRefusalText(result.refusal),
          failures: (prev.instance === data.instance ? prev.failures : 0) + 1,
        }));
      }
    } catch (error) {
      if (controller.signal.aborted || !signIn.isCurrent() || !data.isOpen()) return;
      const problem = shownProblem(error);
      if (problem !== null) {
        if (problem === "refused") uploadAttempt.current = null;
        setUploadFailure((prev) => ({
          instance: data.instance,
          problem,
          failures: (prev.instance === data.instance ? prev.failures : 0) + 1,
        }));
      }
    } finally {
      if (uploadAbort.current === controller) uploadAbort.current = null;
      setUploadingFile(false);
    }
  }, [canEditFiles, data, showToast, signIn, uploadingFile]);
  const shownUploadFailure = instanceFailureState(uploadFailure, data?.instance ?? 0);
  useFailureNotice(
    `upload:${data?.workspaceId ?? "none"}:file`,
    workspaceWords.fileUploadFailed,
    shownUploadFailure,
    shownUploadFailure.problem === "refused" ? null : () => void sendUpload(),
  );
  const startUploadFile = useCallback(async () => {
    if (!data || !canEditFiles || uploadingFile || pickingFile.current) return;
    pickingFile.current = true;
    const workspaceId = data.workspaceId;
    try {
      const picked = await pickDocument(MAX_WORKSPACE_UPLOAD_BYTES);
      if (!signIn.isCurrent() || !data.isOpen() || data.workspaceId !== workspaceId) return;
      if (!picked.ok) {
        const title =
          picked.reason === "too-large"
            ? workspaceWords.fileOverLimit(picked.name, picked.size, MAX_WORKSPACE_UPLOAD_BYTES)
            : picked.reason === "empty"
              ? workspaceWords.fileEmpty
              : picked.reason === "unreadable"
                ? workspaceWords.fileUploadFailed
                : null;
        if (title) showToast({ tone: "failure", title });
        return;
      }
      const safePath = sanitizeUploadFileName(picked.name);
      if (!safePath) {
        showToast({ tone: "failure", title: workspaceWords.filePathNotAllowed });
        return;
      }
      uploadAttempt.current = {
        path: safePath,
        requestId: newFileRequestId(),
        bytesBase64: picked.bytesBase64,
      };
      await sendUpload();
    } finally {
      pickingFile.current = false;
    }
  }, [canEditFiles, data, sendUpload, showToast, signIn, uploadingFile]);
  const openCreateMenu = () => {
    const options = [
      { label: workspaceWords.quickCapture, run: () => setCapturing(true) },
      { label: workspaceWords.newPage, run: openCreate },
      ...(canCreateSketch
        ? [{ label: workspaceWords.newSketch, run: () => newSketch.current?.() }]
        : []),
      { label: workspaceWords.uploadFile, run: () => void startUploadFile() },
      { label: collectionWords.newCollection, run: () => setCreatingCollection(true) },
    ];
    void choose({ title: workspaceWords.pages, options }).then((picked) => {
      if (picked !== null) options[picked]?.run();
    });
  };
  // The header reads the latest render's menu, so it is sent again only when what it shows changes.
  const headerActions = useLatest({ openCreateMenu });
  const hasWorkspace = Boolean(current);
  const options = useMemo(
    () => ({
      title: "Home",
      headerLeft: workspaceButton,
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
            <Stack.Toolbar.Menu icon="plus" accessibilityLabel={collectionWords.create}>
              <Stack.Toolbar.MenuAction
                icon="tray.and.arrow.down"
                onPress={() => setCapturing(true)}
              >
                {workspaceWords.quickCapture}
              </Stack.Toolbar.MenuAction>
              <Stack.Toolbar.MenuAction icon="doc.badge.plus" onPress={openCreate}>
                {workspaceWords.newPage}
              </Stack.Toolbar.MenuAction>
              {canCreateSketch ? (
                <Stack.Toolbar.MenuAction
                  icon="scribble.variable"
                  onPress={() => newSketch.current?.()}
                >
                  {workspaceWords.newSketch}
                </Stack.Toolbar.MenuAction>
              ) : null}
              <Stack.Toolbar.MenuAction icon="arrow.up.doc" onPress={() => void startUploadFile()}>
                {workspaceWords.uploadFile}
              </Stack.Toolbar.MenuAction>
              <Stack.Toolbar.MenuAction
                icon="tablecells"
                onPress={() => setCreatingCollection(true)}
              >
                {collectionWords.newCollection}
              </Stack.Toolbar.MenuAction>
            </Stack.Toolbar.Menu>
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
      {canEditFiles ? (
        <>
          <QuickCaptureSheet
            open={capturing !== false}
            draft={typeof capturing === "object" ? capturing : null}
            onClose={() => setCapturing(false)}
          />
          <NewDocumentCollectionSheet
            open={creatingCollection}
            onClose={() => setCreatingCollection(false)}
            onCreated={(folder) => {
              setCreatingCollection(false);
              router.push({ pathname: "/document-collection", params: { path: folder } });
            }}
          />
        </>
      ) : null}
    </>
  );
}

const workspaceButton = () => <WorkspaceButton />;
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
  const pendingCaptures = useMemo(
    () => workspaceCaptures.filter((i) => i.stage === "queued" || i.stage === "sending"),
    [workspaceCaptures],
  );
  const refusedCaptures = useMemo(
    () => workspaceCaptures.filter((i) => i.stage === "refused" || i.stage === "withheld"),
    [workspaceCaptures],
  );
  const { state: docCollectionsState, retry: retryDocCollections } = useView(
    views.documentCollections,
  );
  const docCollectionPaths = useMemo(
    () =>
      !data?.joined && docCollectionsState.value?.length
        ? new Set(docCollectionsState.value.map((c) => c.path))
        : undefined,
    [data?.joined, docCollectionsState.value],
  );
  const homeTree = useMemo(
    () => (state.value ? buildHomeTree(state.value, docCollectionPaths) : null),
    [state.value, docCollectionPaths],
  );
  const rows = useMemo(
    () => (homeTree ? flattenHomeTree(homeTree, expanded, showAllOthers) : null),
    [homeTree, expanded, showAllOthers],
  );
  const openRowActions = useCallback(
    (item: EditableRow) =>
      openActions({ title: item.name, path: item.path, objectId: item.objectId }),
    [openActions],
  );
  const canOpenSketch = data !== null && !data.joined;
  const canCreateSketch =
    writesIn(data) && rows !== null && !state.fromCache && state.problem === null;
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
      else if (row.kind === "page")
        router.push({ pathname: "/page", params: { path: row.path, t0: String(Date.now()) } });
      else if (row.kind === "sketch" && canOpenSketch)
        router.push({ pathname: "/sketch", params: { path: row.path } });
      else if (row.kind === "other") router.push({ pathname: "/file", params: { path: row.path } });
    },
    [router, toggle, canOpenSketch],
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
          router.push({ pathname: "/sketch", params: { path: result.path } });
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
  const shownSketches = useMemo(
    () =>
      showAllSketches && state.value ? allSketchRows(state.value) : (rows?.sketches.shown ?? []),
    [showAllSketches, state.value, rows],
  );
  const pressInRow = useCallback(
    (row: HomeRow) => {
      if (row.kind === "page") data?.prefetch(views.page(row.path));
      else if (row.kind === "sketch" && canOpenSketch) data?.prefetch(views.sketch(row.path));
    },
    [data, canOpenSketch],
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

  // The workspace's apps and Collections read each time Home shows, and its apps after an approval or a revoke.
  // Collections show only when there is one; a failed read is a toast and a Notices row.
  const theme = useTheme();
  const appsState = useSyncExternalStore(
    apps?.subscribe ?? nothing,
    useCallback(() => apps?.state() ?? NO_APPS, [apps]),
  );
  const collectionsState = useSyncExternalStore(
    collections?.subscribe ?? nothing,
    useCallback(() => collections?.state() ?? NO_COLLECTIONS, [collections]),
  );
  const groupedApps = useMemo(
    () => (appsState.apps ? appGroups(appsState.apps) : null),
    [appsState.apps],
  );
  const unsentApps = useMemo(
    () => (groupedApps ? unsentOnly(groupedApps, appsState.unsent) : []),
    [groupedApps, appsState.unsent],
  );
  const focused = useIsFocused();
  useEffect(() => {
    if (focused) void apps?.check(30_000);
  }, [focused, apps]);
  useEffect(() => {
    if (focused) void collections?.check(30_000);
  }, [focused, collections]);
  const retryApps = useCallback(() => void apps?.refresh(), [apps]);
  const appsFailed = appWords.appsFailed(workspace);
  useFailureNotice(`read:${workspaceId}:apps`, appsFailed, appsState, retryApps, "store");
  const retryCollections = useCallback(() => void collections?.refresh(), [collections]);
  const collectionsFailed = collectionWords.collectionsFailed(workspace);
  useFailureNotice(
    `read:${workspaceId}:collections`,
    collectionsFailed,
    collectionsState,
    retryCollections,
    "store",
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
  const collectionsList = collectionsState.collections ?? NO_LIST;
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
        unsentApps,
        unsentKeys: appsState.unsent,
        appsFailed: appsFailedShown,
        rows,
        filesFailed,
        sketches: shownSketches,
        showAllSketches,
        canCreateSketch,
        creatingSketch,
        canOpenSketch,
        canEditFiles,
        managed: isLifecycleManagedPath,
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
    unsentApps,
    appsState.unsent,
    appsFailedShown,
    rows,
    filesFailed,
    shownSketches,
    showAllSketches,
    canCreateSketch,
    creatingSketch,
    canOpenSketch,
    canEditFiles,
    deletingPath,
    collectionsList,
    documentCollections,
  ]);
  const handlers = useLatest({ startNewSketch });
  useLayoutEffect(() => {
    newSketch.current = canCreateSketch ? () => void handlers.current.startNewSketch() : null;
    onCanCreateSketch(canCreateSketch);
    return () => {
      newSketch.current = null;
      onCanCreateSketch(false);
    };
  }, [canCreateSketch, newSketch, onCanCreateSketch, handlers]);
  const list = useRef<LegendListRef>(null);
  // Tapping Home again scrolls back to the top, as Chats and Notices do.
  useScrollToTop(list as RefObject<LegendListRef>);
  const renderItem = useCallback(
    ({ item }: { item: HomeItem }) => {
      switch (item.kind) {
        case "captures":
          return (
            <Pressable
              onPress={() => captureQueue.wake(workspaceId)}
              android_ripple={ripple(theme)}
              style={({ pressed }) => [
                styles.captureRow,
                { backgroundColor: theme.panel, borderColor: theme.line },
                pressFill(theme, pressed),
              ]}
              accessibilityRole="button"
            >
              {item.sending ? <ActivityIndicator size="small" /> : null}
              <Text style={[styles.captureText, { color: theme.muted }]} numberOfLines={1}>
                {item.sending
                  ? workspaceWords.captureSending(item.count)
                  : workspaceWords.captureWaiting(item.count)}
              </Text>
            </Pressable>
          );
        case "refused": {
          const capture = item.capture;
          return (
            <View
              style={[styles.captureRow, { backgroundColor: theme.panel, borderColor: theme.line }]}
            >
              <Text style={[styles.captureText, { color: theme.danger }]} numberOfLines={2}>
                {workspaceWords.captureFailed(defaultInboxCaptureTitle(capture))}{" "}
                {capture.stage === "withheld"
                  ? workspaceWords.captureCouldntKeep
                  : (capture.reason ?? "")}
              </Text>
              {canEditFiles ? (
                <Pressable
                  onPress={() => onEditCapture(capture)}
                  android_ripple={ripple(theme, true)}
                  style={({ pressed }) => [styles.discardBtn, pressOpacity(pressed)]}
                  accessibilityRole="button"
                >
                  <Text style={[styles.discardText, { color: theme.accent }]}>
                    {workspaceWords.edit}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={() => void captureQueue.discard(capture.requestId)}
                android_ripple={ripple(theme, true)}
                style={({ pressed }) => [styles.discardBtn, pressOpacity(pressed)]}
                accessibilityRole="button"
              >
                <Text style={[styles.discardText, { color: theme.ink }]}>
                  {workspaceWords.discard}
                </Text>
              </Pressable>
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
          return <HoldRow />;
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
          return <UnsentRow name={appName({ appRoot: item.appRoot, member: null })} />;
        case "file":
          return (
            <Row
              row={item.row}
              onPress={press}
              {...(item.pressIn ? { onPressIn: pressInRow } : {})}
              openable={item.openable}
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
              <Text style={[styles.name, { color: theme.accent }]} numberOfLines={1}>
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
              accessibilityLabel={workspaceWords.newSketch}
            >
              {item.creating ? (
                <ActivityIndicator size="small" />
              ) : (
                <Plus size={18} color={theme.accent} strokeWidth={2} />
              )}
              <Text style={[styles.name, { color: theme.accent }]} numberOfLines={1}>
                {item.creating ? workspaceWords.creatingSketch : workspaceWords.newSketch}
              </Text>
            </RowPressable>
          );
        case "collection": {
          const { datasetId, path } = item;
          return (
            <RowPressable
              onPressIn={datasetId ? () => void collections?.prefetch(datasetId) : undefined}
              onPress={() =>
                datasetId
                  ? router.push({ pathname: "/collection", params: { id: datasetId } })
                  : router.push({ pathname: "/document-collection", params: { path: path ?? "" } })
              }
              android_ripple={ripple(theme)}
              style={({ pressed }) => [styles.row, styles.app, pressFill(theme, pressed)]}
              accessibilityRole="button"
              accessibilityLabel={item.name}
            >
              <Table2 size={18} color={theme.ink} strokeWidth={1.9} />
              <Text style={[styles.name, { color: theme.ink }]} numberOfLines={1}>
                {item.name}
              </Text>
            </RowPressable>
          );
        }
      }
    },
    [
      theme,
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
      ref={list}
      data={items}
      // Rows draw again when what they read from the screen changes, not only their own item.
      extraData={renderItem}
      keyExtractor={itemKey}
      getItemType={itemType}
      estimatedItemSize={TOUCH}
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.bg }}
      contentContainerStyle={styles.list}
      {...(refresh ?? {})}
      ListHeaderComponent={HOME_HEADER}
      renderItem={renderItem}
    />
  );
}

const NO_LIST: readonly never[] = [];

/**
 * An app, which opens once approved, with its review on a button of its own and its newer version's review on Update,
 * and otherwise opens its review, or its newer version's, and says that it waits for one. A Member app shows who made
 * it.
 */
const AppRow = memo(function AppRow(props: {
  app: PhoneApp;
  update: PhoneApp | null;
  name: string;
  approvedBefore: boolean;
  unsent: boolean;
  onPressIn(publicationId: string): void;
  actions: ReturnType<typeof useOpenApp>;
}) {
  const { update, name, approvedBefore, onPressIn, actions } = props;
  const note = props.unsent ? appWords.notSentLatest : null;
  const theme = useTheme();
  const opens = opensFromHome(props.app, canOpenApps);
  const app = opens ? props.app : (update ?? props.app);
  const state = appState(app, approvedBefore);
  const made = app.member
    ? app.member.author
      ? appWords.sharedBy(app.member.author)
      : appWords.sharedByMember
    : null;
  const main = (
    <RowPressable
      onPressIn={opens ? undefined : () => onPressIn(app.publicationId)}
      onPress={() => void actions.open(app, name)}
      android_ripple={ripple(theme)}
      style={({ pressed }) => [
        styles.row,
        styles.app,
        opens ? styles.appOpens : null,
        pressFill(theme, pressed),
      ]}
      accessibilityRole="button"
      accessibilityLabel={[name, made, note, state].filter(Boolean).join(", ")}
    >
      <AppWindow size={18} color={theme.ink} strokeWidth={1.9} />
      <View style={styles.names}>
        <Text style={[styles.name, { color: theme.ink }]} numberOfLines={1}>
          {name}
        </Text>
        {made ? (
          <Text style={[styles.made, { color: theme.subtle }]} numberOfLines={1}>
            {made}
          </Text>
        ) : null}
        {note ? (
          <Text style={[styles.made, { color: theme.subtle }]} numberOfLines={1}>
            {note}
          </Text>
        ) : null}
      </View>
      {state ? (
        <Text
          style={[made || note ? styles.state : styles.detail, { color: theme.accent }]}
          numberOfLines={made || note ? 2 : 1}
        >
          {state}
        </Text>
      ) : null}
    </RowPressable>
  );
  return opens ? (
    <View style={styles.rowWrap}>
      {main}
      {update ? (
        <Pressable
          onPressIn={() => onPressIn(update.publicationId)}
          onPress={() => actions.review(update)}
          android_ripple={ripple(theme)}
          style={({ pressed }) => [styles.update, pressOpacity(pressed)]}
          accessibilityRole="button"
          accessibilityLabel={appWords.updateThis(name)}
        >
          <View style={[styles.dot, { backgroundColor: theme.warning }]} />
          <Text style={[styles.updateText, { color: theme.ink }]}>{appWords.update}</Text>
        </Pressable>
      ) : null}
      <Pressable
        onPressIn={() => onPressIn(app.publicationId)}
        onPress={() => actions.review(app)}
        android_ripple={ripple(theme, true)}
        style={({ pressed }) => [styles.rowMenu, pressOpacity(pressed)]}
        accessibilityRole="button"
        accessibilityLabel={appWords.reviewThis(name)}
      >
        <Ellipsis size={18} color={theme.muted} strokeWidth={2} />
      </Pressable>
    </View>
  ) : (
    main
  );
});

function UnsentRow({ name }: { name: string }) {
  const theme = useTheme();
  return (
    <View
      style={[styles.row, styles.app]}
      accessible
      accessibilityLabel={`${name}, ${appWords.notSent}`}
    >
      <AppWindow size={18} color={theme.subtle} strokeWidth={1.9} />
      <View style={styles.names}>
        <Text style={[styles.name, { color: theme.muted }]} numberOfLines={1}>
          {name}
        </Text>
        <Text style={[styles.made, { color: theme.subtle }]}>{appWords.notSent}</Text>
      </View>
    </View>
  );
}

const Row = memo(function Row({
  row,
  onPress,
  onPressIn,
  openable,
  onActions,
  busy,
}: {
  row: HomeRow;
  onPress(row: HomeRow): void;
  onPressIn?(row: HomeRow): void;
  openable?: boolean;
  onActions?(row: EditableRow): void;
  busy?: boolean;
}) {
  const theme = useTheme();
  const press = useRowPress({
    onPressIn: () => onPressIn?.(row),
    onPress: () => onPress(row),
  });
  const listed = row.kind === "sketch" && !openable;
  const depth = row.kind === "folder" || row.kind === "page" ? row.depth : 0;
  const Icon = row.kind === "folder" ? (row.open ? FolderOpen : Folder) : kindIcon(row.path);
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
      <Text style={[styles.name, { color: listed ? theme.muted : theme.ink }]} numberOfLines={1}>
        {row.name}
      </Text>
      {(row.kind === "sketch" || row.kind === "other") && row.folder ? (
        <Text style={[styles.detail, { color: theme.subtle }]} numberOfLines={1}>
          {row.folder}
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
        <Pressable
          onPress={() => onActions(row)}
          android_ripple={ripple(theme, true)}
          style={({ pressed }) => [styles.rowMenu, pressOpacity(pressed)]}
          accessibilityRole="button"
          accessibilityLabel={workspaceWords.fileActions(row.name)}
        >
          <Ellipsis size={18} color={theme.muted} strokeWidth={2} />
        </Pressable>
      )
    ) : null;
  const style = [
    styles.row,
    { paddingLeft: 8 + depth * 20, paddingRight: actionButton ? 4 : 16 },
    actionButton ? styles.rowMain : null,
  ];
  const main = listed ? (
    <View
      style={style}
      accessible
      accessibilityLabel={row.folder ? `${row.name}, ${row.folder}` : row.name}
    >
      {content}
    </View>
  ) : (
    <Pressable
      {...press.handlers}
      android_ripple={ripple(theme)}
      style={[style, pressFill(theme, press.pressed)]}
      accessibilityRole="button"
      accessibilityLabel={row.name}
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
  content: { flexGrow: 1, paddingBottom: 120 },
  list: { paddingBottom: 120 },
  headerRight: { flexDirection: "row", alignItems: "center" },
  rowWrap: { flexDirection: "row", alignItems: "center", paddingRight: 4 },
  rowMain: { flex: 1 },
  rowMenu: { minWidth: TOUCH, minHeight: TOUCH, alignItems: "center", justifyContent: "center" },
  row: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: TOUCH, paddingRight: 16 },
  chevron: { width: 16, alignItems: "center" },
  name: { flexShrink: 1, fontSize: 17 },
  detail: { flex: 1, fontSize: 15, textAlign: "right" },
  names: { flex: 1, paddingVertical: 4 },
  state: { maxWidth: "45%", fontSize: 15, textAlign: "right" },
  made: { fontSize: 15 },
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
  discardBtn: { minHeight: TOUCH, justifyContent: "center", paddingHorizontal: 8 },
  discardText: { fontSize: 14, fontWeight: "600" },
});
