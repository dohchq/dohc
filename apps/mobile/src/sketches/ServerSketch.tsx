import { isCanvasFile } from "@dohc/workspace-contracts/canvas";
import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { sharingWords } from "@dohc/interface-words/sharing";
import { workspaceWords } from "@dohc/interface-words/workspace";
import * as Crypto from "expo-crypto";
import { Stack, useLocalSearchParams, usePreventRemove, useRouter } from "expo-router";
import { EllipsisVertical, Link2 } from "../icons";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { ActivityIndicator, Alert, Platform, StyleSheet, useColorScheme, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { WebView } from "react-native-webview";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { HeaderButton } from "../AndroidHeader";
import { useShownWorkspaces } from "../chats/Workspaces";
import { useFileLifecycle } from "../home/FileNameSheet";
import { useShowToast } from "../notices/Toast";
import { isOutOfSpace } from "../pages/editorFile";
import { PageLoading, pageStyles, Strip } from "../pages/pageParts";
import { shownProblem } from "../server/client";
import { canWriteFiles, isLifecycleManagedPath } from "../server/fileWrites";
import { offerFileShareLink } from "../server/phoneShareLinks";
import {
  nextSaveAttempt,
  preserveLostElements,
  saveSketch,
  type SketchScene,
} from "../server/phoneSketches";
import { writesIn } from "../server/phoneWrites";
import { views } from "../server/workspaceData";
import { useTheme } from "../theme";
import { NoWorkspace, ScreenFailure, useWorkspaceGap } from "../workspace/ListStates";
import { fileRoute } from "../workspace/fileRoute";
import { useKeptContentProblem, useProblemText, useView } from "../workspace/useView";
import { cachedSketchHtmlUri, sketchFolderUri, sketchHtmlUri } from "./sketchFile";
import { sketchTitle } from "./sketchList";

const CLEAN_EDIT = {
  dirty: false,
  saving: false,
  error: null as { text: string; retryable: boolean } | null,
  conflicts: 0,
  missingAssets: 0,
};

export function ServerSketch() {
  const theme = useTheme();
  const { data } = useAccountStores();
  const params = useLocalSearchParams<{
    path?: string | string[];
    workspace?: string | string[];
    instance?: string;
    objectId?: string;
  }>();
  const path = typeof params.path === "string" ? params.path : "";
  const workspace = typeof params.workspace === "string" ? params.workspace : undefined;
  if (
    (workspace !== undefined && data !== null && data.workspaceId !== workspace) ||
    (params.instance !== undefined && params.instance !== String(data?.instance))
  ) {
    return (
      <View style={[pageStyles.screen, { backgroundColor: theme.bg }]}>
        <Stack.Screen options={{ title: "", headerRight: undefined }} />
        <ScreenFailure text={documentWords.noLongerAvailable} />
      </View>
    );
  }
  if (!data)
    return (
      <View style={[pageStyles.screen, { backgroundColor: theme.bg }]}>
        <NoWorkspace />
      </View>
    );
  return (
    <SketchScreen
      key={JSON.stringify([data.instance, path, params.objectId])}
      path={path}
      expectedObjectId={params.objectId}
    />
  );
}

function SketchScreen({ path, expectedObjectId }: { path: string; expectedObjectId?: string }) {
  const theme = useTheme();
  const router = useRouter();
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const problemText = useProblemText();
  const { data } = useAccountStores();
  const signIn = useSignIn();
  const { current: currentWorkspace } = useShownWorkspaces();
  const lifecycle = useFileLifecycle(currentWorkspace?.name ?? "");
  const showToast = useShowToast();
  const gap = useWorkspaceGap();
  const web = useRef<ComponentRef<typeof WebView>>(null);

  const sketchView = useMemo(() => views.sketch(path), [path]);
  const { state: current, retry: retryView } = useView(sketchView);
  const viewState: typeof current =
    expectedObjectId !== undefined &&
    current.value?.kind === "sketch" &&
    current.value.objectId !== expectedObjectId
      ? { ...current, value: current.loading ? null : { kind: "missing" } }
      : current;
  const [uri, setUri] = useState<string | null>(() => cachedSketchHtmlUri());
  const [assetError, setAssetError] = useState<false | "failed" | "noSpace">(false);
  const [latchedScene, setLatchedScene] = useState<SketchScene | null>(() =>
    viewState.value?.kind === "sketch" ? viewState.value : null,
  );
  const [savedScene, setSavedScene] = useState<SketchScene | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [webPhase, setWebPhase] = useState<"idle" | "started" | "painted">("idle");
  const [edit, setEdit] = useState(CLEAN_EDIT);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const [mutating, setMutating] = useState(false);
  const mutatingRef = useRef(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = edit.dirty;
  const latchedNeedsFresh = useRef(viewState.value?.kind === "sketch" && viewState.loading);
  const checkedMountRef = useRef(false);
  const activeScene = savedScene ?? latchedScene;
  const refusal =
    viewState.value && viewState.value.kind !== "sketch" ? viewState.value.kind : null;
  const remoteGone = activeScene !== null && refusal !== null;
  const conflictReadOnly = activeScene?.readOnly === true;
  const writable = writesIn(data) && !isCanvasFile(path);
  const editable = writable && !conflictReadOnly && !mutating;

  const sceneRef = useRef<SketchScene | null>(null);
  const loadedIntoWeb = useRef(false);
  const startedWithInitial = useRef(false);
  const savedOnMountRef = useRef(false);
  const collectToken = useRef(0);
  const pendingCollect = useRef<{
    token: number;
    timer: ReturnType<typeof setTimeout>;
    resolve(elements: ElementSnapshot[]): void;
    reject(e: Error): void;
  } | null>(null);
  const saveAbortRef = useRef<AbortController | null>(null);
  const saveAttemptRef = useRef<{
    readonly fingerprint: string;
    readonly requestId: string;
  } | null>(null);

  const cancelCollect = useCallback((reason: string) => {
    const p = pendingCollect.current;
    if (!p) return;
    clearTimeout(p.timer);
    pendingCollect.current = null;
    p.reject(new Error(reason));
  }, []);

  useEffect(
    () => () => {
      cancelCollect("unmounted");
      saveAbortRef.current?.abort();
      if (savedOnMountRef.current && data?.isOpen()) data.invalidate(sketchView);
    },
    [cancelCollect, data, sketchView],
  );

  useEffect(() => {
    let active = true;
    setAssetError(false);
    if (attempt > 0) setUri(null);
    sketchHtmlUri().then(
      (found) => active && setUri((cur) => (cur === found ? cur : found)),
      (err: unknown) => active && setAssetError(isOutOfSpace(err) ? "noSpace" : "failed"),
    );
    return () => {
      active = false;
    };
  }, [attempt]);

  const scenePayload = useCallback(
    (scene: SketchScene, preserved?: readonly ElementSnapshot[]) =>
      JSON.stringify({
        elements: scene.elements,
        appState: scene.appState,
        files: scene.files,
        readOnly: !writable || scene.readOnly === true || mutatingRef.current,
        theme: scheme,
        ...(preserved?.length ? { preserved } : {}),
      }),
    [writable, scheme],
  );

  const sendScene = useCallback(
    (
      scene: SketchScene,
      fn: "__dohcSketchLoad" | "__dohcSketchRefresh" | "__dohcSketchApplySaved",
      preserved?: readonly ElementSnapshot[],
    ) => web.current?.injectJavaScript(`window.${fn}?.(${scenePayload(scene, preserved)}); true;`),
    [scenePayload],
  );

  useEffect(() => {
    if (data?.joined && refusal !== null) {
      loadedIntoWeb.current = false;
      startedWithInitial.current = false;
      sceneRef.current = null;
      setWebPhase("idle");
      if (latchedScene !== null) setLatchedScene(null);
      return;
    }
    if (!checkedMountRef.current) {
      checkedMountRef.current = true;
      if (data?.state(sketchView).loading) {
        latchedNeedsFresh.current = true;
        return;
      }
    }
    if (viewState.value?.kind !== "sketch") return;
    if (latchedScene === null) {
      latchedNeedsFresh.current = viewState.loading;
      setLatchedScene(viewState.value);
      return;
    }
    if (!latchedNeedsFresh.current || viewState.loading) return;
    latchedNeedsFresh.current = false;
    if (
      dirtyRef.current ||
      edit.saving ||
      savedScene !== null ||
      mutatingRef.current ||
      viewState.value === latchedScene
    )
      return;
    const nextScene = viewState.value;
    setLatchedScene(nextScene);
    if (webPhase !== "idle") {
      // The canvas keeps its view when the fresh scene matches the cached one, and loads in full if it holds none.
      loadedIntoWeb.current = true;
      sceneRef.current = nextScene;
      setEdit((prev) =>
        prev.missingAssets === nextScene.missingAssets
          ? prev
          : { ...prev, missingAssets: nextScene.missingAssets },
      );
      sendScene(nextScene, "__dohcSketchRefresh");
    }
  }, [
    data,
    edit.saving,
    latchedScene,
    savedScene,
    sendScene,
    sketchView,
    viewState.loading,
    viewState.value,
    webPhase,
  ]);

  // A sketch already in memory when the web view mounts rides in before the page loads, so it draws on its first frame.
  const [early, setEarly] = useState<{
    attempt: number;
    scene: SketchScene | null;
    script?: string;
  } | null>(null);

  useEffect(() => {
    if (webPhase === "idle" || activeScene === null || loadedIntoWeb.current) return;
    loadedIntoWeb.current = true;
    sceneRef.current = activeScene;
    setEdit((prev) =>
      prev.missingAssets === activeScene.missingAssets
        ? prev
        : { ...prev, missingAssets: activeScene.missingAssets },
    );
    const given = startedWithInitial.current && early?.attempt === attempt ? early.scene : null;
    if (given === null) sendScene(activeScene, "__dohcSketchLoad");
    else if (given !== activeScene) sendScene(activeScene, "__dohcSketchRefresh");
  }, [webPhase, activeScene, sendScene, early, attempt]);

  useEffect(() => {
    if (webPhase !== "idle")
      web.current?.injectJavaScript(`window.__dohcSketchTheme?.(${JSON.stringify(scheme)}); true;`);
  }, [webPhase, scheme]);

  const collectFromWeb = useCallback(
    () =>
      new Promise<ElementSnapshot[]>((resolve, reject) => {
        cancelCollect("superseded");
        const token = ++collectToken.current;
        const timer = setTimeout(() => cancelCollect("collect-timeout"), 5_000);
        pendingCollect.current = { token, timer, resolve, reject };
        web.current?.injectJavaScript(`window.__dohcSketchCollect?.(${token}); true;`);
      }),
    [cancelCollect],
  );

  const performSave = useCallback(async (): Promise<boolean> => {
    if (
      !data ||
      !editable ||
      edit.saving ||
      mutatingRef.current ||
      !sceneRef.current ||
      !web.current
    )
      return false;
    setEdit((prev) => ({ ...prev, saving: true, error: null, conflicts: 0 }));
    const controller = new AbortController();
    saveAbortRef.current = controller;
    try {
      const elements = await collectFromWeb();
      if (controller.signal.aborted || !signIn.isCurrent() || !data.isOpen()) return false;
      const attemptState = nextSaveAttempt(saveAttemptRef.current, elements, Crypto.randomUUID);
      saveAttemptRef.current = attemptState;
      const answer = await saveSketch(
        signIn.client,
        data.workspaceId,
        {
          path,
          objectId: sceneRef.current.objectId,
          requestId: attemptState.requestId,
          elements,
        },
        controller.signal,
      );
      if (controller.signal.aborted || !signIn.isCurrent() || !data.isOpen()) return false;
      saveAttemptRef.current = null;
      if (answer.kind === "saved") {
        sceneRef.current = answer;
        loadedIntoWeb.current = true;
        savedOnMountRef.current = true;
        setSavedScene(answer);
        const preserved = preserveLostElements(elements, answer);
        const hasConflicts = answer.lostElementIds.length > 0;
        setEdit({
          dirty: hasConflicts,
          saving: false,
          error: null,
          conflicts: answer.lostElementIds.length,
          missingAssets: answer.missingAssets,
        });
        sendScene(answer, "__dohcSketchApplySaved", preserved);
        void data.refresh(views.files);
        return !hasConflicts;
      }
      setEdit((prev) => ({
        ...prev,
        saving: false,
        error: {
          text:
            answer.kind === "invalid"
              ? workspaceWords.sketchInvalid
              : workspaceWords.sketchChangedElsewhere,
          retryable: false,
        },
      }));
      return false;
    } catch (err: unknown) {
      if (controller.signal.aborted || !signIn.isCurrent() || !data.isOpen()) return false;
      const problem = shownProblem(err);
      setEdit((prev) => ({
        ...prev,
        saving: false,
        error: {
          text: problem !== null ? problemText(problem) : workspaceWords.sketchSaveFailed,
          retryable: true,
        },
      }));
      return false;
    } finally {
      if (saveAbortRef.current === controller) saveAbortRef.current = null;
      setEdit((prev) => (prev.saving ? { ...prev, saving: false } : prev));
    }
  }, [collectFromWeb, data, edit.saving, editable, path, problemText, sendScene, signIn]);

  const discardConflicts = useCallback(() => {
    if (!sceneRef.current) return;
    saveAttemptRef.current = null;
    sendScene(sceneRef.current, "__dohcSketchApplySaved");
    setEdit((prev) => ({ ...prev, dirty: false, conflicts: 0, error: null }));
  }, [sendScene]);

  const retry = () => {
    if (assetError) {
      loadedIntoWeb.current = false;
      startedWithInitial.current = false;
      setWebPhase("idle");
      setAttempt((n) => n + 1);
    }
    if (viewState.problem !== null || (activeScene === null && refusal !== null)) {
      if (activeScene !== null) latchedNeedsFresh.current = true;
      retryView();
    }
  };
  const kept = useKeptContentProblem(activeScene !== null ? viewState.problem : null, retry);
  const webFailed = () => {
    cancelCollect("webview-error");
    saveAbortRef.current?.abort();
    saveAttemptRef.current = null;
    loadedIntoWeb.current = false;
    startedWithInitial.current = false;
    setWebPhase("idle");
    setEdit(CLEAN_EDIT);
    setAssetError("failed");
  };

  const failure = gap ? (
    <NoWorkspace />
  ) : assetError ? (
    <ScreenFailure
      text={workspaceWords.sketchReadFailed}
      cause={assetError === "noSpace" ? documentWords.notEnoughStorage : undefined}
      onRetry={retry}
    />
  ) : activeScene === null && refusal !== null ? (
    <ScreenFailure
      text={
        refusal === "too-large"
          ? documentWords.tooLargeToOpen
          : refusal === "invalid"
            ? workspaceWords.sketchInvalid
            : documentWords.noLongerAvailable
      }
    />
  ) : activeScene === null && viewState.problem !== null ? (
    <ScreenFailure
      text={workspaceWords.sketchReadFailed}
      cause={problemText(viewState.problem)}
      onRetry={retry}
    />
  ) : null;

  const webShown = failure === null && uri !== null;
  if (!webShown) {
    if (early !== null) setEarly(null);
  } else if (early === null || early.attempt !== attempt) {
    setEarly({
      attempt,
      scene: activeScene,
      script:
        activeScene === null
          ? undefined
          : `window.__dohcSketchInitial = ${scenePayload(activeScene)}; true;`,
    });
  }
  const webReady = webShown && activeScene !== null && webPhase === "painted";
  const canSave = editable && webReady && (edit.dirty || edit.saving);

  usePreventRemove(editable && webReady && edit.dirty && !leaving, ({ repeat }) => {
    const leave = () => setLeaving(() => repeat);
    Alert.alert(
      workspaceWords.sketchUnsavedTitle,
      workspaceWords.sketchUnsavedBody,
      [
        { text: confirmWords.cancel, style: "cancel" },
        {
          text: workspaceWords.sketchSave,
          onPress: () => void performSave().then((ok) => ok && leave()),
        },
        { text: documentWords.discardEdits, style: "destructive", onPress: leave },
      ],
      { cancelable: true },
    );
  });
  useEffect(() => leaving?.(), [leaving]);

  const handleMessage = (raw: string) => {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.kind === "started") {
      startedWithInitial.current = msg.initial === true;
      setWebPhase((p) => (p === "idle" ? "started" : p));
    } else if (msg.kind === "painted") setWebPhase("painted");
    else if (msg.kind === "dirty" && typeof msg.dirty === "boolean") {
      if (mutatingRef.current) return;
      setEdit((prev) =>
        prev.dirty === msg.dirty ? prev : { ...prev, dirty: msg.dirty as boolean },
      );
    } else if (msg.kind === "collected" && pendingCollect.current?.token === msg.token) {
      const p = pendingCollect.current;
      if (!p) return;
      clearTimeout(p.timer);
      pendingCollect.current = null;
      p.resolve(Array.isArray(msg.elements) ? (msg.elements as ElementSnapshot[]) : []);
    }
  };

  const strips = [
    kept && activeScene !== null
      ? {
          key: "kept-problem",
          icon: "failed" as const,
          text: kept.text,
          action: documentWords.tryAgain,
          onAction: kept.retry,
        }
      : null,
    remoteGone
      ? {
          key: "remote-gone",
          icon: "lock" as const,
          text: workspaceWords.sketchChangedElsewhere,
          action: undefined,
          onAction: undefined,
        }
      : null,
    conflictReadOnly
      ? {
          key: "conflict-ro",
          icon: "lock" as const,
          text: workspaceWords.sketchConflictReadOnly,
          action: undefined,
          onAction: undefined,
        }
      : null,
    edit.error
      ? {
          key: "err",
          icon: "failed" as const,
          text:
            edit.error.text === workspaceWords.sketchSaveFailed
              ? edit.error.text
              : `${workspaceWords.sketchSaveFailed} ${edit.error.text}`,
          action: edit.error.retryable ? documentWords.tryAgain : documentWords.dismiss,
          onAction: edit.error.retryable
            ? () => void performSave()
            : () => setEdit((p) => ({ ...p, error: null })),
        }
      : null,
    edit.conflicts > 0
      ? {
          key: "conf",
          icon: "lock" as const,
          text: workspaceWords.sketchSaveConflict(edit.conflicts),
          action: documentWords.discardEdits,
          onAction: discardConflicts,
        }
      : null,
    edit.missingAssets > 0
      ? {
          key: "miss",
          icon: "lock" as const,
          text: workspaceWords.sketchAssetsMissing(edit.missingAssets),
          action: documentWords.dismiss,
          onAction: () => setEdit((p) => ({ ...p, missingAssets: 0 })),
        }
      : null,
  ].filter((s): s is NonNullable<typeof s> => s !== null);

  const objectId = activeScene?.objectId ?? null;
  const canEditFiles =
    canWriteFiles(data, currentWorkspace) &&
    isLifecycleManagedPath(path) &&
    objectId !== null &&
    !edit.saving &&
    !mutating &&
    lifecycle.deletingPath === null;
  const guardDirty = () => {
    if (!dirtyRef.current) return false;
    Alert.alert(
      workspaceWords.sketchUnsavedTitle,
      workspaceWords.sketchUnsavedBody,
      [{ text: confirmWords.cancel, style: "cancel" }],
      { cancelable: true },
    );
    return true;
  };
  const freezeForMutation = async () => {
    mutatingRef.current = true;
    setMutating(true);
    saveAbortRef.current?.abort();
    web.current?.injectJavaScript("document.activeElement?.blur?.(); true;");
    if (Platform.OS === "android") void KeyboardController.dismiss();
  };
  const unfreezeAfterMutation = () => {
    mutatingRef.current = false;
    setMutating(false);
  };
  const onRenamed = (nextPath: string) =>
    expectedObjectId
      ? router.setParams({ path: encodeURIComponent(nextPath) })
      : data && router.replace(fileRoute("sketch", data.workspaceId, nextPath));
  const onDeleted = () => (router.canGoBack() ? router.back() : router.replace("/"));
  const startRename = () => {
    if (canEditFiles && objectId && !guardDirty())
      lifecycle.openRename({
        path,
        objectId,
        before: freezeForMutation,
        onCancel: unfreezeAfterMutation,
        onDone: onRenamed,
      });
  };
  const startDelete = () => {
    if (canEditFiles && objectId && !guardDirty())
      lifecycle.confirmDelete({
        path,
        objectId,
        guard: guardDirty,
        before: freezeForMutation,
        onCancel: unfreezeAfterMutation,
        onDone: onDeleted,
      });
  };

  const canShareLink = writable && !remoteGone && objectId !== null;
  const shareLink = () => {
    if (!data || !canShareLink) return;
    void offerFileShareLink({
      signIn,
      client: signIn.client,
      workspaceId: data.workspaceId,
      path,
      subjectName: sketchTitle(path),
      ...(objectId ? { expectedObjectId: objectId } : {}),
      isLive: () => data.isOpen(),
      showToast,
    });
  };
  const headerActions = useRef({ performSave, shareLink, openActions: () => {} });
  headerActions.current = {
    performSave,
    shareLink,
    openActions: () => {
      if (objectId)
        lifecycle.openActions({
          title: documentWords.documentActions,
          path,
          objectId,
          guard: guardDirty,
          before: freezeForMutation,
          onCancel: unfreezeAfterMutation,
          onRenamed,
          onDeleted,
        });
    },
  };
  const saving = edit.saving;
  const showFileActions = canEditFiles && objectId !== null;
  const screenOptions = useMemo(
    () => ({
      title: sketchTitle(path),
      headerLargeTitle: false,
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: false,
      headerRight:
        Platform.OS === "android" && (canSave || canShareLink || canEditFiles)
          ? () => (
              <View style={styles.headerRight}>
                {canSave ? (
                  saving ? (
                    <View style={styles.spinner}>
                      <ActivityIndicator accessibilityLabel={workspaceWords.sketchSaving} />
                    </View>
                  ) : (
                    <HeaderButton
                      label={workspaceWords.sketchSave}
                      onPress={() => void headerActions.current.performSave()}
                    />
                  )
                ) : null}
                {canShareLink ? (
                  <HeaderButton
                    icon={Link2}
                    label={sharingWords.shareLink}
                    onPress={() => headerActions.current.shareLink()}
                  />
                ) : null}
                {showFileActions ? (
                  <HeaderButton
                    icon={EllipsisVertical}
                    label={documentWords.documentActions}
                    onPress={() => headerActions.current.openActions()}
                  />
                ) : null}
              </View>
            )
          : undefined,
    }),
    [path, theme.bg, canSave, canShareLink, canEditFiles, saving, showFileActions],
  );

  return (
    <View style={[pageStyles.screen, { backgroundColor: theme.bg }]}>
      <Stack.Screen options={screenOptions} />
      {Platform.OS === "ios" && (canSave || canShareLink || canEditFiles) ? (
        <Stack.Toolbar placement="right">
          {canSave ? (
            edit.saving ? (
              <Stack.Toolbar.View>
                <ActivityIndicator accessibilityLabel={workspaceWords.sketchSaving} />
              </Stack.Toolbar.View>
            ) : (
              <Stack.Toolbar.Button variant="done" onPress={() => void performSave()}>
                {workspaceWords.sketchSave}
              </Stack.Toolbar.Button>
            )
          ) : null}
          {canShareLink || canEditFiles ? (
            <Stack.Toolbar.Menu icon="ellipsis" accessibilityLabel={documentWords.documentActions}>
              {canShareLink ? (
                <Stack.Toolbar.MenuAction icon="link" onPress={shareLink}>
                  {sharingWords.shareLink}
                </Stack.Toolbar.MenuAction>
              ) : null}
              {canEditFiles ? (
                <Stack.Toolbar.MenuAction icon="pencil" onPress={startRename}>
                  {documentWords.rename}
                </Stack.Toolbar.MenuAction>
              ) : null}
              {canEditFiles ? (
                <Stack.Toolbar.MenuAction icon="trash" destructive onPress={startDelete}>
                  {confirmWords.delete}
                </Stack.Toolbar.MenuAction>
              ) : null}
            </Stack.Toolbar.Menu>
          ) : null}
        </Stack.Toolbar>
      ) : null}
      {failure ?? (
        <>
          {strips.map((s) => (
            <Strip
              key={s.key}
              theme={theme}
              icon={s.icon}
              text={s.text}
              action={s.action}
              onAction={s.onAction}
            />
          ))}
          {webShown ? (
            <View style={pageStyles.web} pointerEvents={edit.saving || mutating ? "none" : "auto"}>
              <WebView
                ref={web}
                originWhitelist={["file://*"]}
                source={{ uri }}
                allowingReadAccessToURL={sketchFolderUri}
                allowFileAccess
                injectedJavaScriptBeforeContentLoaded={
                  early?.attempt === attempt ? early.script : undefined
                }
                onMessage={(e) => handleMessage(e.nativeEvent.data)}
                onError={webFailed}
                onContentProcessDidTerminate={webFailed}
                onRenderProcessGone={webFailed}
                scrollEnabled={false}
                textZoom={100}
                style={[pageStyles.web, { backgroundColor: theme.bg }]}
              />
            </View>
          ) : null}
          {webPhase === "painted" ? null : <PageLoading theme={theme} />}
        </>
      )}
      {lifecycle.sheet}
    </View>
  );
}

const styles = StyleSheet.create({
  headerRight: { flexDirection: "row", alignItems: "center" },
  spinner: { minWidth: 48, minHeight: 48, alignItems: "center", justifyContent: "center" },
});
