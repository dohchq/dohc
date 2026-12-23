import { isCanvasFile } from "@dohc/workspace-contracts/canvas";
import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { sharingWords } from "@dohc/interface-words/sharing";
import { workspaceWords } from "@dohc/interface-words/workspace";
import * as Crypto from "expo-crypto";
import {
  Stack,
  useIsFocused,
  useLocalSearchParams,
  usePreventRemove,
  useRouter,
} from "expo-router";
import { EllipsisVertical, Link2 } from "../icons";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Platform, StyleSheet, useColorScheme, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { PortalHost } from "react-native-teleport";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { HeaderButton } from "../AndroidHeader";
import { useShownWorkspaces } from "../chats/Workspaces";
import { useFileLifecycle } from "../home/FileNameSheet";
import { useShowToast } from "../notices/Toast";
import { isOutOfSpace } from "../pages/editorFile";
import { editorHost, sketchPool, type TakenEditor } from "../pages/editorPool";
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
import { views } from "../server/workspaceData";
import { useTheme } from "../theme";
import { useLatest } from "../useLatest";
import { NoWorkspace, ScreenFailure, useWorkspaceGap } from "../workspace/ListStates";
import { withoutEarlierFile } from "../workspace/earlierFile";
import { fileRoute } from "../workspace/fileRoute";
import { useKeptContentProblem, useProblemText, useView } from "../workspace/useView";
import { bothDrafts, type SketchDraft } from "./sketchDelta";
import { cachedSketchHtmlUri, sketchHtmlUri } from "./sketchFile";
import { sketchTitle } from "./sketchList";

const CLEAN_EDIT = {
  dirty: false,
  saving: false,
  error: null as { text: string; retryable: boolean } | null,
  conflicts: 0,
  missingAssets: 0,
};

const NOT_KEPT = { draft: null as SketchDraft | null, keeps: false };

/** The draft in one of the page's messages. */
const draftIn = (message: Record<string, unknown>): SketchDraft => ({
  elements: Array.isArray(message.elements) ? (message.elements as ElementSnapshot[]) : [],
  base: (message.base ?? {}) as SketchDraft["base"],
});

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
  const { data, sketchDrafts } = useAccountStores();
  const signIn = useSignIn();
  const { current: currentWorkspace } = useShownWorkspaces();
  const lifecycle = useFileLifecycle(currentWorkspace?.name ?? "");
  const showToast = useShowToast();
  const gap = useWorkspaceGap();
  // The web view this screen took, and no other. Each holds one sketch, once.
  const web = useRef<TakenEditor | null>(null);
  const [shownId, setShownId] = useState<number | null>(null);

  const sketchView = useMemo(() => views.sketch(path), [path]);
  const { state: found, retry: retryView } = useView(sketchView);
  const current = withoutEarlierFile(found, expectedObjectId);
  const viewState: typeof current =
    expectedObjectId !== undefined &&
    current.value?.kind === "sketch" &&
    current.value.objectId !== expectedObjectId
      ? { ...current, value: current.loading ? null : { kind: "missing" } }
      : current;
  const [assetError, setAssetError] = useState<false | "failed" | "noSpace">(false);
  const [latchedScene, setLatchedScene] = useState<SketchScene | null>(() =>
    viewState.value?.kind === "sketch" ? viewState.value : null,
  );
  const [savedScene, setSavedScene] = useState<SketchScene | null>(null);
  // Each attempt finds the files again. Until it has, there is no web view: the last attempt's always goes first.
  const [attempt, setAttempt] = useState(0);
  const [html, setHtml] = useState(() => ({ attempt: 0, uri: cachedSketchHtmlUri() }));
  const uri = html.attempt === attempt ? html.uri : null;
  const [webPhase, setWebPhase] = useState<"idle" | "started" | "painted">("idle");
  const [edit, setEdit] = useState(CLEAN_EDIT);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const [mutating, setMutating] = useState(false);
  const mutatingRef = useRef(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = edit.dirty;
  /** Whether the server has answered since the sketch opened, so the scene isn't only what the phone had cached. */
  const [fresh, setFresh] = useState(false);
  const checkedMountRef = useRef(false);
  const activeScene = savedScene ?? latchedScene;
  const refusal =
    viewState.value && viewState.value.kind !== "sketch" ? viewState.value.kind : null;
  const remoteGone = activeScene !== null && refusal !== null;
  const conflictReadOnly = activeScene?.readOnly === true;
  const writable = data !== null && !isCanvasFile(path);
  const editable = writable && !conflictReadOnly && !mutating;

  // What this sketch kept unsaved on the phone, read once for each web view. A scene waits for it, so nothing is posted
  // over a draft not yet read. A sketch that can't be edited here leaves its draft for when it can.
  const activeObjectId = activeScene?.objectId ?? null;
  // The same file opened again above this screen has its draft now. This one has no web view until it's in front again,
  // and then starts from what the phone kept and what the server has, which the other may have changed.
  const [gaveUp, setGaveUp] = useState(false);
  // Its canvas didn't answer when asked for the draft. It keeps nothing until this screen is in front and it does.
  const [paused, setPaused] = useState(false);
  const focused = useIsFocused();
  useEffect(() => {
    if (!gaveUp || !focused) return;
    if (data && !data.state(sketchView).loading) void data.refresh(sketchView);
    setFresh(false);
    setLatchedScene(activeScene);
    setSavedScene(null);
    setGaveUp(false);
  }, [activeScene, data, focused, gaveUp, sketchView]);
  const readsDraft = writable && !conflictReadOnly;
  const [readDraft, setReadDraft] = useState<
    (typeof NOT_KEPT & { readonly id: number; readonly objectId: string }) | null
  >(null);
  const giveUp = useRef(async () => {});
  // A covered screen never asks the one in front for the draft: it waits until it's in front itself.
  const asks = focused || readDraft !== null;
  useEffect(() => {
    if (!readsDraft || activeObjectId === null || shownId === null || !data || !asks) return;
    let active = true;
    const settle = (read: typeof NOT_KEPT) => {
      if (!active) return;
      if (read.draft) {
        // The scene the phone holds may be older than what these changes were made on.
        if (!data.state(sketchView).loading) void data.refresh(sketchView);
        setFresh(false);
      }
      setReadDraft({ ...read, id: shownId, objectId: activeObjectId });
    };
    const { workspaceId } = data;
    const turn = sketchDrafts.take(signIn, workspaceId, activeObjectId, () => giveUp.current());
    turn.given
      .then(() => sketchDrafts.read(signIn, workspaceId, activeObjectId))
      .then(
        (draft) => settle({ draft, keeps: true }),
        () => {
          // It keeps nothing, so it has nothing to hand over.
          turn.end();
          settle(NOT_KEPT);
        },
      );
    return () => {
      active = false;
      turn.end();
      setReadDraft(null);
    };
  }, [activeObjectId, asks, data, readsDraft, shownId, signIn, sketchDrafts, sketchView]);
  const kept = !readsDraft
    ? NOT_KEPT
    : readDraft?.id === shownId && readDraft?.objectId === activeObjectId
      ? readDraft
      : null;

  /** The scene the canvas was last given, or the newest read under unsaved changes. Null while the web view holds none. */
  const sceneRef = useRef<SketchScene | null>(null);
  /** Whether the canvas was told the server answered with `sceneRef`. */
  const sentFresh = useRef(false);
  /** Raised when what the page posts next must not be mixed with what it posted before: a load, a Save, a Discard. */
  const turnRef = useRef(1);
  const draftRef = useRef<SketchDraft | null>(null);
  const savedOnMountRef = useRef(false);
  const collectToken = useRef(0);
  const pendingCollect = useRef<{
    token: number;
    timer: ReturnType<typeof setTimeout>;
    resolve(draft: SketchDraft): void;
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
      if (savedOnMountRef.current && data?.isOpen()) data.invalidate(sketchView);
    },
    [data, sketchView],
  );

  useEffect(() => {
    let active = true;
    setAssetError(false);
    sketchHtmlUri().then(
      (next) =>
        active &&
        setHtml((cur) =>
          cur.attempt === attempt && cur.uri === next ? cur : { attempt, uri: next },
        ),
      (err: unknown) => active && setAssetError(isOutOfSpace(err) ? "noSpace" : "failed"),
    );
    return () => {
      active = false;
    };
  }, [attempt]);

  const workspaceId = data?.workspaceId;
  const keepDraft = useCallback(
    (draft: SketchDraft | null) => {
      const objectId = sceneRef.current?.objectId;
      if (workspaceId === undefined || objectId === undefined) return;
      const none = !draft?.elements.length;
      if (none && !draftRef.current?.elements.length) return;
      draftRef.current = draft;
      sketchDrafts.write(signIn, workspaceId, objectId, draft);
    },
    [signIn, sketchDrafts, workspaceId],
  );

  const scenePayload = useCallback(
    (scene: SketchScene, fresh: boolean, { draft, keeps }: typeof NOT_KEPT) =>
      JSON.stringify({
        elements: scene.elements,
        appState: scene.appState,
        files: scene.files,
        readOnly: !writable || scene.readOnly === true || mutatingRef.current,
        theme: scheme,
        draft,
        fresh,
        turn: keeps ? turnRef.current : null,
      }),
    [writable, scheme],
  );

  const sendScene = useCallback(
    (
      scene: SketchScene,
      fn: "__dohcSketchLoad" | "__dohcSketchRefresh" | "__dohcSketchApplySaved",
      fresh: boolean,
      unsaved: typeof NOT_KEPT,
    ) =>
      web.current?.injectJavaScript(
        `window.${fn}?.(${scenePayload(scene, fresh, unsaved)}); true;`,
      ),
    [scenePayload],
  );

  useEffect(() => {
    if (!checkedMountRef.current) {
      checkedMountRef.current = true;
      if (data?.state(sketchView).loading) return;
    }
    if (viewState.value?.kind !== "sketch") return;
    const answered =
      !viewState.loading &&
      viewState.problem === null &&
      viewState.readAt !== undefined &&
      !viewState.stale;
    if (latchedScene === null) {
      setLatchedScene(viewState.value);
      setFresh(answered);
      return;
    }
    // A Save under way decides what this read is compared with, and its answer replaces it.
    if (fresh || !answered || edit.saving || savedScene !== null || mutating) return;
    // Another file at the path, or one that can't be edited now, waits until nothing here is unsaved.
    if (
      dirtyRef.current &&
      (viewState.value.readOnly === true || viewState.value.objectId !== latchedScene.objectId)
    )
      return;
    // Another file gets a web view of its own. The old one goes in this same render, so nothing more is drawn on it.
    if (viewState.value.objectId !== latchedScene.objectId) setAttempt((n) => n + 1);
    setLatchedScene(viewState.value);
    setFresh(true);
  }, [
    data,
    edit.dirty,
    edit.saving,
    fresh,
    latchedScene,
    mutating,
    savedScene,
    sketchView,
    viewState.loading,
    viewState.problem,
    viewState.readAt,
    viewState.stale,
    viewState.value,
  ]);
  const activeFresh = savedScene !== null || fresh;

  useEffect(() => {
    if (webPhase === "idle" || activeScene === null || kept === null) return;
    // The web view this render was for has gone. The next reads the draft again before it gets the scene.
    if (web.current === null || web.current.id !== shownId) return;
    const before = sceneRef.current;
    if (before === activeScene && (sentFresh.current || !activeFresh)) return;
    sceneRef.current = activeScene;
    sentFresh.current = activeFresh;
    setEdit((prev) =>
      prev.missingAssets === activeScene.missingAssets
        ? prev
        : { ...prev, missingAssets: activeScene.missingAssets },
    );
    // The canvas keeps its view, and any unsaved change, when it holds an earlier read of the same sketch.
    if (before && before.readOnly === activeScene.readOnly) {
      sendScene(activeScene, "__dohcSketchRefresh", activeFresh, {
        draft: null,
        keeps: kept.keeps,
      });
      return;
    }
    turnRef.current += 1;
    draftRef.current = kept.draft;
    sendScene(activeScene, "__dohcSketchLoad", activeFresh, kept);
  }, [webPhase, activeScene, activeFresh, kept, sendScene, shownId]);

  useEffect(() => {
    if (webPhase !== "idle")
      web.current?.injectJavaScript(`window.__dohcSketchTheme?.(${JSON.stringify(scheme)}); true;`);
  }, [webPhase, scheme]);

  const collectFromWeb = useCallback(
    () =>
      new Promise<SketchDraft>((resolve, reject) => {
        cancelCollect("superseded");
        const token = ++collectToken.current;
        const timer = setTimeout(() => cancelCollect("collect-timeout"), 5_000);
        pendingCollect.current = { token, timer, resolve, reject };
        web.current?.injectJavaScript(`window.__dohcSketchCollect?.(${token}); true;`);
      }),
    [cancelCollect],
  );

  const keepsDraft = kept?.keeps === true;
  const performSave = useCallback(async (): Promise<boolean> => {
    if (
      !data ||
      !editable ||
      paused ||
      // Not `edit.saving`: a second tap can come before the first one has rendered.
      saveAbortRef.current?.signal.aborted === false ||
      mutatingRef.current ||
      !sceneRef.current ||
      !web.current
    )
      return false;
    setEdit((prev) => ({ ...prev, saving: true, error: null }));
    const controller = new AbortController();
    saveAbortRef.current = controller;
    try {
      const { elements, base } = await collectFromWeb();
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
        sentFresh.current = true;
        savedOnMountRef.current = true;
        setSavedScene(answer);
        const lost = preserveLostElements(elements, answer);
        const draft = {
          elements: lost,
          base: Object.fromEntries(lost.map((e) => [e.id, base[e.id] ?? null])),
        };
        turnRef.current += 1;
        if (keepsDraft) keepDraft(draft);
        const hasConflicts = answer.lostElementIds.length > 0;
        setEdit({
          dirty: hasConflicts,
          saving: false,
          error: null,
          conflicts: answer.lostElementIds.length,
          missingAssets: answer.missingAssets,
        });
        sendScene(answer, "__dohcSketchApplySaved", true, { draft, keeps: keepsDraft });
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
      // Aborted, it may have made way for another, which is still saving.
      if (saveAbortRef.current === controller) {
        saveAbortRef.current = null;
        setEdit((prev) => (prev.saving ? { ...prev, saving: false } : prev));
      }
    }
  }, [
    collectFromWeb,
    data,
    editable,
    keepDraft,
    keepsDraft,
    path,
    paused,
    problemText,
    sendScene,
    signIn,
  ]);

  const inFront = useLatest(focused);
  const giving = useRef(false);
  // In front again, it stops waiting for the answer, so the next time it's covered has the whole wait.
  useEffect(() => {
    if (focused && giving.current) cancelCollect("in-front");
  }, [cancelCollect, focused]);
  // Rejects when this screen is in front again, and its canvas goes on.
  giveUp.current = async () => {
    // A Save that hasn't its strokes yet makes way: they stay unsaved, and are kept.
    if (pendingCollect.current) saveAbortRef.current?.abort();
    giving.current = true;
    const draft = sceneRef.current && (await collectFromWeb().catch(() => null));
    giving.current = false;
    if (sceneRef.current && inFront.current) throw new Error("in-front");
    saveAbortRef.current?.abort();
    if (draft) keepDraft(draft);
    // Nothing it posts from here is kept.
    turnRef.current += 1;
    // Only its canvas may have its last strokes, unless its web view has gone.
    if (sceneRef.current && !draft) setPaused(true);
    else setGaveUp(true);
  };
  useEffect(() => {
    if (!paused || !focused || !data || activeObjectId === null) return;
    let active = true;
    void collectFromWeb()
      .catch(() => null)
      .then(async (own) => {
        const others = await sketchDrafts.read(signIn, data.workspaceId, activeObjectId);
        if (!active) return;
        keepDraft(bothDrafts(others, own));
        setGaveUp(true);
      })
      // Its canvas goes on, and never writes over what it couldn't read.
      .catch(() => active && setReadDraft((read) => read && { ...read, keeps: false }))
      .finally(() => active && setPaused(false));
    return () => {
      active = false;
    };
  }, [activeObjectId, collectFromWeb, data, focused, keepDraft, paused, signIn, sketchDrafts]);

  const discardDraft = useCallback(() => {
    turnRef.current += 1;
    if (keepsDraft) keepDraft(null);
  }, [keepDraft, keepsDraft]);

  const discardConflicts = useCallback(() => {
    if (!sceneRef.current) return;
    saveAttemptRef.current = null;
    discardDraft();
    sendScene(sceneRef.current, "__dohcSketchApplySaved", true, { draft: null, keeps: keepsDraft });
    setEdit((prev) => ({ ...prev, dirty: false, conflicts: 0, error: null }));
  }, [discardDraft, keepsDraft, sendScene]);

  const retry = () => {
    if (assetError) setAttempt((n) => n + 1);
    if (viewState.problem !== null || (activeScene === null && refusal !== null)) {
      setFresh(false);
      retryView();
    }
  };
  const keptProblem = useKeptContentProblem(activeScene !== null ? viewState.problem : null, retry);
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

  const webShown = failure === null && uri !== null && !gaveUp;
  const heard = useLatest((raw: string) => handleMessage(raw));
  // Each showing takes its own web view and gives it up when it ends. The next reads the draft and is given the scene
  // from the start.
  useLayoutEffect(() => {
    if (!webShown || uri === null) return;
    let painted = false;
    const taken = sketchPool.take(uri, {
      message(raw) {
        heard.current(raw);
        if (painted || !raw.startsWith('{"kind":"painted"')) return;
        painted = true;
        taken.painted();
      },
      lost() {
        // The spare can die while the app is in the background, and say so only once a sketch has it: the sketch takes
        // a new one instead, once.
        if (taken.spare && !painted) setAttempt((n) => n + 1);
        else setAssetError("failed");
      },
    });
    web.current = taken;
    setShownId(taken.id);
    if (taken.started) setWebPhase("started");
    return () => {
      web.current = null;
      taken.release();
      cancelCollect("web-view-gone");
      saveAbortRef.current?.abort();
      saveAttemptRef.current = null;
      sceneRef.current = null;
      turnRef.current += 1;
      setShownId(null);
      setPaused(false);
      setWebPhase("idle");
      setEdit(CLEAN_EDIT);
    };
  }, [cancelCollect, heard, uri, webShown]);
  const webReady = webShown && activeScene !== null && webPhase === "painted";
  const canSave = editable && webReady && !paused && (edit.dirty || edit.saving);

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
        {
          text: documentWords.discardEdits,
          style: "destructive",
          onPress: () => {
            discardDraft();
            leave();
          },
        },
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
    if (msg.kind === "started") setWebPhase((p) => (p === "idle" ? "started" : p));
    else if (msg.kind === "painted") setWebPhase("painted");
    else if (msg.kind === "dirty" && typeof msg.dirty === "boolean") {
      if (mutatingRef.current) return;
      const { dirty } = msg;
      setEdit((prev) => {
        const counted = typeof msg.conflicts === "number" ? msg.conflicts : prev.conflicts;
        const conflicts = dirty ? counted : 0;
        return prev.dirty === dirty && prev.conflicts === conflicts
          ? prev
          : { ...prev, dirty, conflicts };
      });
    } else if (msg.kind === "draft") {
      if (msg.turn === turnRef.current) keepDraft(draftIn(msg));
    } else if (msg.kind === "collected" && pendingCollect.current?.token === msg.token) {
      const p = pendingCollect.current;
      if (!p) return;
      clearTimeout(p.timer);
      pendingCollect.current = null;
      p.resolve(draftIn(msg));
    }
  };

  const strips = [
    keptProblem && activeScene !== null
      ? {
          key: "kept-problem",
          icon: "failed" as const,
          text: keptProblem.text,
          action: documentWords.tryAgain,
          onAction: keptProblem.retry,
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
          <View
            // Android would drop and restore this view, and move the web view, as pointerEvents changes.
            collapsable={false}
            style={pageStyles.web}
            pointerEvents={edit.saving || mutating || paused ? "none" : "auto"}
          >
            {webShown && shownId !== null ? (
              <PortalHost key={shownId} name={editorHost(shownId)} style={pageStyles.web} />
            ) : null}
          </View>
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
