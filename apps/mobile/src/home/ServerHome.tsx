import { appWords } from "@dohc/interface-words/apps";
import { collectionWords } from "@dohc/interface-words/collections";
import { documentWords } from "@dohc/interface-words/documents";
import { workspaceWords } from "@dohc/interface-words/workspace";
import * as Crypto from "expo-crypto";
import { haptics } from "../haptics";
import { Stack, useIsFocused, useRouter } from "expo-router";
import {
  AppWindow,
  ChevronRight,
  Ellipsis,
  File,
  FileText,
  Folder,
  FolderOpen,
  PenTool,
  Plus,
  Search,
  Table2,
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
  ActivityIndicator,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useAccount, useSignIn } from "../account/AccountProvider";
import { SettingsButton } from "../account/SettingsButton";
import { HeaderButton } from "../AndroidHeader";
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
  revealedPages,
  unsentOnly,
  type FirstFiles,
  type HomeRow,
} from "./homeModel";
import { RowPressable, useRowPress } from "../useRowPress";
import { Rotating } from "../Rotating";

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
  const { data, apps, collections } = useAccount();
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
  const openCreateMenu = () =>
    void choose({
      title: workspaceWords.pages,
      options: [
        { label: workspaceWords.quickCapture },
        { label: workspaceWords.newPage },
        { label: workspaceWords.uploadFile },
        { label: collectionWords.newCollection },
      ],
    }).then((picked) => {
      if (picked === 0) setCapturing(true);
      else if (picked === 1) openCreate();
      else if (picked === 2) void startUploadFile();
      else if (picked === 3) setCreatingCollection(true);
    });
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      refreshControl={
        data ? (
          <RefreshControl refreshing={pulling === data.instance} onRefresh={refresh} />
        ) : undefined
      }
      style={{ backgroundColor: theme.bg }}
      contentContainerStyle={styles.content}
    >
      <Stack.Screen
        options={{
          title: "Home",
          headerLeft: () => <WorkspaceButton />,
          headerRight:
            Platform.OS === "android"
              ? () => (
                  <View style={styles.headerRight}>
                    {current ? (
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
                        onPress={openCreateMenu}
                      />
                    ) : null}
                    <SettingsButton />
                  </View>
                )
              : undefined,
        }}
      />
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
      <OfflineBand />
      <NoWorkspace />
      {current ? (
        <Files
          key={current.id}
          workspaceId={current.id}
          workspace={current.name}
          canEditFiles={canEditFiles}
          deletingPath={lifecycle.deletingPath}
          openActions={lifecycle.openActions}
          onEditCapture={(item) => setCapturing(item)}
        />
      ) : null}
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
    </ScrollView>
  );
}

type EditableRow = Extract<HomeRow, { kind: "page" | "sketch" }>;

function Files({
  workspaceId,
  workspace,
  canEditFiles,
  deletingPath,
  openActions,
  onEditCapture,
}: {
  workspaceId: string;
  workspace: string;
  canEditFiles: boolean;
  deletingPath: string | null;
  openActions: ReturnType<typeof useFileLifecycle>["openActions"];
  onEditCapture: (item: QueuedCapture) => void;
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
  const { data, apps, collections, captureQueue, runner } = useAccount();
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
  const pendingCaptures = workspaceCaptures.filter(
    (i) => i.stage === "queued" || i.stage === "sending",
  );
  const refusedCaptures = workspaceCaptures.filter(
    (i) => i.stage === "refused" || i.stage === "withheld",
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

  const filesProblem = state.problem === covered ? null : state.problem;
  const pending = filesProblem ? <RetryRow label={failed} onRetry={retry} /> : <HoldRow />;
  const fileSection = (
    id: string,
    title: string,
    list: FirstFiles | undefined,
    onShowAll?: () => void,
  ) => {
    if (!list?.count) return null;
    return (
      <>
        <SectionHeader
          title={title}
          collapsed={collapsed.has(id)}
          unread={false}
          first={false}
          onToggle={() => toggle(setCollapsed, id)}
        />
        {collapsed.has(id) ? null : (
          <>
            {list.shown.map((row) => (
              <Row key={row.key} row={row} onPress={press} />
            ))}
            {onShowAll && list.count > list.shown.length ? (
              <RowPressable
                onPress={onShowAll}
                android_ripple={ripple(theme)}
                style={({ pressed }) => [styles.row, styles.app, pressFill(theme, pressed)]}
                accessibilityRole="button"
                accessibilityLabel={workspaceWords.showAll(list.count)}
              >
                <Text style={[styles.name, { color: theme.accent }]} numberOfLines={1}>
                  {workspaceWords.showAll(list.count)}
                </Text>
              </RowPressable>
            ) : null}
          </>
        )}
      </>
    );
  };
  return (
    <>
      {pendingCaptures.length > 0 ? (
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
          {pendingCaptures.some((i) => i.stage === "sending") ? (
            <ActivityIndicator size="small" />
          ) : null}
          <Text style={[styles.captureText, { color: theme.muted }]} numberOfLines={1}>
            {pendingCaptures.some((i) => i.stage === "sending")
              ? workspaceWords.captureSending(pendingCaptures.length)
              : workspaceWords.captureWaiting(pendingCaptures.length)}
          </Text>
        </Pressable>
      ) : null}
      {refusedCaptures.map((item) => (
        <View
          key={item.requestId}
          style={[styles.captureRow, { backgroundColor: theme.panel, borderColor: theme.line }]}
        >
          <Text style={[styles.captureText, { color: theme.danger }]} numberOfLines={2}>
            {workspaceWords.captureFailed(defaultInboxCaptureTitle(item))}{" "}
            {item.stage === "withheld" ? workspaceWords.captureCouldntKeep : (item.reason ?? "")}
          </Text>
          {canEditFiles ? (
            <Pressable
              onPress={() => onEditCapture(item)}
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
            onPress={() => void captureQueue.discard(item.requestId)}
            android_ripple={ripple(theme, true)}
            style={({ pressed }) => [styles.discardBtn, pressOpacity(pressed)]}
            accessibilityRole="button"
          >
            <Text style={[styles.discardText, { color: theme.ink }]}>{workspaceWords.discard}</Text>
          </Pressable>
        </View>
      ))}
      <SectionHeader
        title={appWords.apps}
        collapsed={collapsed.has("apps")}
        unread={false}
        first
        onToggle={() => toggle(setCollapsed, "apps")}
      />
      {collapsed.has("apps") ? null : !appsState.apps ? (
        appsState.problem && appsState.problem !== covered ? (
          <RetryRow label={appsFailed} onRetry={retryApps} />
        ) : (
          <HoldRow />
        )
      ) : !groupedApps || groupedApps.length + unsentApps.length === 0 ? (
        <EmptyLine text={appWords.noApps} />
      ) : (
        <>
          {groupedApps.map(({ key, app, update, approvedBefore }) => (
            <AppRow
              key={key}
              app={app}
              update={update}
              name={appName(app)}
              approvedBefore={approvedBefore}
              unsent={!app.member && appsState.unsent.includes(key)}
              onPressIn={prefetchApp}
              actions={openApp}
            />
          ))}
          {unsentApps.map((appRoot) => (
            <UnsentRow key={`unsent:${appRoot}`} name={appName({ appRoot, member: null })} />
          ))}
        </>
      )}
      <SectionHeader
        title={workspaceWords.pages}
        collapsed={collapsed.has("pages")}
        unread={false}
        first={false}
        onToggle={() => toggle(setCollapsed, "pages")}
      />
      {collapsed.has("pages") ? null : !rows ? (
        pending
      ) : rows.pages.length === 0 ? (
        <EmptyLine text={workspaceWords.noPages} />
      ) : (
        rows.pages.map((row) => (
          <Row
            key={row.key}
            row={row}
            onPress={press}
            onPressIn={pressInRow}
            onActions={
              canEditFiles && row.kind === "page" && isLifecycleManagedPath(row.path)
                ? openRowActions
                : undefined
            }
            busy={deletingPath === row.path}
          />
        ))
      )}
      {canCreateSketch || (rows?.sketches.count ?? 0) > 0 ? (
        <>
          <SectionHeader
            title={workspaceWords.sketches}
            collapsed={collapsed.has("sketches")}
            unread={false}
            first={false}
            onToggle={() => toggle(setCollapsed, "sketches")}
          />
          {collapsed.has("sketches") ? null : (
            <>
              {shownSketches.map((row) => (
                <Row
                  key={row.key}
                  row={row}
                  onPress={press}
                  openable={canOpenSketch}
                  onActions={
                    canEditFiles && isLifecycleManagedPath(row.path) ? openRowActions : undefined
                  }
                  busy={deletingPath === row.path}
                />
              ))}
              {!showAllSketches && rows && rows.sketches.count > rows.sketches.shown.length ? (
                <RowPressable
                  onPress={() => setShowAllSketches(true)}
                  android_ripple={ripple(theme)}
                  style={({ pressed }) => [styles.row, styles.app, pressFill(theme, pressed)]}
                  accessibilityRole="button"
                >
                  <Text style={[styles.name, { color: theme.accent }]} numberOfLines={1}>
                    {workspaceWords.showAllSketches(rows.sketches.count)}
                  </Text>
                </RowPressable>
              ) : null}
              {canCreateSketch ? (
                <RowPressable
                  disabled={creatingSketch}
                  onPress={() => void startNewSketch()}
                  android_ripple={ripple(theme)}
                  style={({ pressed }) => [styles.row, styles.app, pressFill(theme, pressed)]}
                  accessibilityRole="button"
                  accessibilityLabel={workspaceWords.newSketch}
                >
                  {creatingSketch ? (
                    <ActivityIndicator size="small" />
                  ) : (
                    <Plus size={18} color={theme.accent} strokeWidth={2} />
                  )}
                  <Text style={[styles.name, { color: theme.accent }]} numberOfLines={1}>
                    {creatingSketch ? workspaceWords.creatingSketch : workspaceWords.newSketch}
                  </Text>
                </RowPressable>
              ) : null}
            </>
          )}
        </>
      ) : null}
      {collectionsState.collections?.length || docCollectionsState.value?.length ? (
        <SectionHeader
          title={collectionWords.collections}
          collapsed={collapsed.has("collections")}
          unread={false}
          first={false}
          onToggle={() => toggle(setCollapsed, "collections")}
        />
      ) : null}
      {collapsed.has("collections")
        ? null
        : [
            ...(collectionsState.collections ?? []).map((collection) => ({
              key: collection.datasetId,
              name: collection.name,
              onPressIn: () => void collections?.prefetch(collection.datasetId),
              onPress: () =>
                router.push({ pathname: "/collection", params: { id: collection.datasetId } }),
            })),
            ...(docCollectionsState.value ?? []).map((collection) => ({
              key: `doc:${collection.path}`,
              name: collection.name,
              onPressIn: undefined,
              onPress: () =>
                router.push({
                  pathname: "/document-collection",
                  params: { path: collection.path },
                }),
            })),
          ].map((item) => (
            <RowPressable
              key={item.key}
              onPressIn={item.onPressIn}
              onPress={item.onPress}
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
          ))}
      {fileSection("other", workspaceWords.otherFiles, rows?.others, () => setShowAllOthers(true))}
    </>
  );
}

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
  const Icon =
    row.kind === "folder"
      ? row.open
        ? FolderOpen
        : Folder
      : row.kind === "page"
        ? FileText
        : row.kind === "sketch"
          ? PenTool
          : File;
  const content = (
    <>
      <View style={styles.chevron}>
        {row.kind === "folder" ? (
          <Rotating degrees={row.open ? 90 : 0}>
            <ChevronRight size={14} color={theme.muted} strokeWidth={2} />
          </Rotating>
        ) : null}
      </View>
      <Icon size={18} color={listed ? theme.subtle : theme.ink} strokeWidth={1.9} />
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
