import { isCanvasFile } from "@dohc/workspace-contracts/canvas";
import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { sharingWords } from "@dohc/interface-words/sharing";
import { workspaceWords } from "@dohc/interface-words/workspace";
import * as Crypto from "expo-crypto";
import {
  Stack,
  useFocusEffect,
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
  readSketch,
  refusesRequest,
  saveSketch,
  type SketchReadResult,
  type SketchSaveResult,
  type SketchScene,
} from "../server/phoneSketches";
import { views } from "../server/workspaceData";
import { useTheme } from "../theme";
import { useLatest } from "../useLatest";
import { NoWorkspace, ScreenFailure, useWorkspaceGap } from "../workspace/ListStates";
import { withoutEarlierFile } from "../workspace/earlierFile";
import { fileRoute } from "../workspace/fileRoute";
import { useKeptContentProblem, useProblemText, useView } from "../workspace/useView";
import { changedElsewhere, serverRevisions, type SketchDraft } from "./sketchDelta";
import { cachedSketchHtmlUri, sketchHtmlUri } from "./sketchFile";
import { canvasFor, draftFor, type KeptSketch } from "./sketchDrafts";
import { sketchTitle } from "./sketchList";

const CLEAN_EDIT = {
  dirty: false,
  saving: false,
  error: null as { text: string; retryable: boolean } | null,
  /** What the person was told someone else changed under these edits, as `changedElsewhere` gives it. */
  conflicts: [] as readonly string[],
  missingAssets: 0,
};

/** How many times a Save is sent for a sketch that someone changes each time before it arrives. */
const MAX_SAVE_TRIES = 3;

const NOT_KEPT = { draft: null as KeptSketch | null, keeps: false };

/** How many canvases each sketch is open in, by account, workspace and object ID. */
const openCanvases = new Map<string, number>();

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
  const lifecycle = useFileLifecycle(currentWorkspace);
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
  const [activeScene, setActiveScene] = useState<SketchScene | null>(() =>
    viewState.value?.kind === "sketch" ? viewState.value : null,
  );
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
  /** The read the scene came from, or the last one before a Save answered with a newer scene. */
  const takenRef = useRef(viewState.value);
  /** Whether another screen is over this one. */
  const [covered, setCovered] = useState(false);
  const refusal =
    viewState.value && viewState.value.kind !== "sketch" ? viewState.value.kind : null;
  const remoteGone = activeScene !== null && refusal !== null;
  const conflictReadOnly = activeScene?.readOnly === true;
  const writable = data !== null && !isCanvasFile(path);
  const editable = writable && !conflictReadOnly && !mutating;

  // What this sketch kept unsaved on the phone, read once for each web view. A scene waits for it, so nothing is posted
  // over a draft not yet read. A sketch that can't be edited here leaves its draft for when it can.
  const activeObjectId = activeScene?.objectId ?? null;
  const readsDraft = writable && !conflictReadOnly;
  const canvasKey = JSON.stringify([
    signIn.origin,
    signIn.userId,
    data?.workspaceId,
    activeObjectId,
  ]);
  // Before any canvas reads, so two that open together both see the other.
  useLayoutEffect(() => {
    if (activeObjectId === null) return;
    openCanvases.set(canvasKey, (openCanvases.get(canvasKey) ?? 0) + 1);
    return () => {
      const others = openCanvases.get(canvasKey)! - 1;
      if (others) openCanvases.set(canvasKey, others);
      else openCanvases.delete(canvasKey);
    };
  }, [activeObjectId, canvasKey]);
  // Before the read and the load below, which leave out what was set aside of these. The newest read counts even while
  // the canvas shows an earlier one.
  const newestScene = viewState.value?.kind === "sketch" ? viewState.value : null;
  useEffect(() => {
    if (!data) return;
    for (const scene of [activeScene, newestScene])
      if (scene) sketchDrafts.onServer(signIn, data.workspaceId, scene.objectId, scene.elements);
  }, [activeScene, data, newestScene, signIn, sketchDrafts]);
  const [readDraft, setReadDraft] = useState<
    (typeof NOT_KEPT & { readonly id: number; readonly objectId: string }) | null
  >(null);
  useEffect(() => {
    if (!readsDraft || activeObjectId === null || shownId === null || !data) return;
    let active = true;
    const settle = ({ draft, keeps }: typeof NOT_KEPT) => {
      if (!active) return;
      const read = {
        draft: openCanvases.get(canvasKey) === 1 ? draft : draftFor(draft, false),
        keeps,
      };
      if (read.draft) {
        // The scene the phone holds may be older than what these changes were made on.
        if (!data.state(sketchView).loading) void data.refresh(sketchView);
        setFresh(false);
      }
      setReadDraft({ ...read, id: shownId, objectId: activeObjectId });
    };
    sketchDrafts.read(signIn, data.workspaceId, activeObjectId).then(
      (draft) => settle({ draft, keeps: true }),
      () => settle(NOT_KEPT),
    );
    return () => {
      active = false;
      setReadDraft(null);
    };
  }, [activeObjectId, canvasKey, data, readsDraft, shownId, signIn, sketchDrafts, sketchView]);
  const kept = !readsDraft
    ? NOT_KEPT
    : readDraft?.id === shownId && readDraft?.objectId === activeObjectId
      ? readDraft
      : null;

  /** The scene the canvas was last given. Null while the web view holds none. */
  const sceneRef = useRef<SketchScene | null>(null);
  /** Whether the canvas was told the server answered with `sceneRef`. */
  const sentFresh = useRef(false);
  /** Raised when what the page posts next must not be mixed with what it posted before: a load, a Save, a Discard. */
  const turnRef = useRef(1);
  const draftRef = useRef<SketchDraft | null>(null);
  const canvasRef = useRef(canvasFor(null, false));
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
      draftRef.current = draft;
      sketchDrafts.write(signIn, workspaceId, objectId, draft, canvasRef.current);
    },
    [signIn, sketchDrafts, workspaceId],
  );
  // The same sketch opened again above this one may have saved or discarded its row. This canvas still shows its own.
  // Changes made above are set aside in the row until the sketch is next opened with no other canvas of it open.
  useFocusEffect(
    useCallback(() => {
      setCovered(false);
      keepDraft(draftRef.current);
      return () => setCovered(true);
    }, [keepDraft]),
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
    if (activeScene === null) {
      takenRef.current = viewState.value;
      setActiveScene(viewState.value);
      setFresh(answered);
      return;
    }
    // A Save under way decides what this read is compared with, and its answer replaces it.
    // Under another screen it waits: the same sketch open there may have kept more changes than this canvas has.
    if (!answered || edit.saving || mutating || covered) return;
    // Once the server has answered, a sketch stays the file it was, and as editable. Its web view may have a stroke
    // that this screen hasn't heard of yet.
    if (
      fresh &&
      (viewState.value === takenRef.current ||
        viewState.value.objectId !== activeScene.objectId ||
        viewState.value.readOnly !== activeScene.readOnly)
    )
      return;
    // Another file at the path, or one that can't be edited now, waits until nothing here is unsaved.
    if (
      dirtyRef.current &&
      (viewState.value.readOnly === true || viewState.value.objectId !== activeScene.objectId)
    )
      return;
    // Another file gets a web view of its own. The old one goes in this same render, so nothing more is drawn on it.
    if (viewState.value.objectId !== activeScene.objectId) setAttempt((n) => n + 1);
    takenRef.current = viewState.value;
    setActiveScene(viewState.value);
    setFresh(true);
  }, [
    covered,
    data,
    edit.dirty,
    edit.saving,
    fresh,
    activeScene,
    mutating,
    sketchView,
    viewState.loading,
    viewState.problem,
    viewState.readAt,
    viewState.stale,
    viewState.value,
  ]);

  useEffect(() => {
    if (webPhase === "idle" || activeScene === null || kept === null) return;
    // The web view this render was for has gone. The next reads the draft again before it gets the scene.
    if (web.current === null || web.current.id !== shownId) return;
    const before = sceneRef.current;
    if (before === activeScene && (sentFresh.current || !fresh)) return;
    sceneRef.current = activeScene;
    sentFresh.current = fresh;
    setEdit((prev) =>
      before?.missingAssets === activeScene.missingAssets
        ? prev
        : { ...prev, missingAssets: activeScene.missingAssets },
    );
    // The canvas keeps its view, and any unsaved change, when it holds an earlier read of the same sketch.
    if (before && before.readOnly === activeScene.readOnly) {
      sendScene(activeScene, "__dohcSketchRefresh", fresh, {
        draft: null,
        keeps: kept.keeps,
      });
      return;
    }
    turnRef.current += 1;
    // Checked again: since the read, another canvas can have opened, or shown that the server has a change set aside.
    const alone = openCanvases.get(canvasKey) === 1;
    const now =
      kept.draft && data
        ? sketchDrafts.current(signIn, data.workspaceId, activeScene.objectId, kept.draft)
        : null;
    const draft = draftFor(now, alone);
    draftRef.current = draft;
    canvasRef.current = canvasFor(now, alone);
    sendScene(activeScene, "__dohcSketchLoad", fresh, { draft, keeps: kept.keeps });
  }, [
    webPhase,
    activeScene,
    fresh,
    canvasKey,
    data,
    kept,
    sendScene,
    shownId,
    signIn,
    sketchDrafts,
  ]);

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
  const toldConflicts = edit.conflicts;
  const performSave = useCallback(async (): Promise<boolean> => {
    if (
      !data ||
      !editable ||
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
    // The feed reports a Save before its answer comes. A read then would download all of what the answer says in short.
    const releaseFeedReads = data.holdFeedReads(sketchView);
    try {
      const ended = () => controller.signal.aborted || !signIn.isCurrent() || !data.isOpen();
      const { elements, base } = await collectFromWeb();
      if (ended()) return false;
      const { objectId } = sceneRef.current;
      const readNow = async () =>
        (await readSketch(signIn.client, data.workspaceId, path, controller.signal)).value;
      // The server keeps the element with the higher version and can't say which edit that replaced. So the person hears
      // first of any the canvas hasn't told them about. The edits are checked against the scene here, and the server
      // saves nothing if it holds another by then. Without a revision to name the scene by, it is read again first.
      let now: SketchReadResult =
        sceneRef.current.revision === undefined
          ? await readNow()
          : { ...sceneRef.current, kind: "sketch" };
      let answer: SketchSaveResult | null;
      for (let tries = 0; ; tries += 1) {
        if (ended()) return false;
        const stop = (text: string, retryable = false) => {
          setEdit((prev) => ({ ...prev, saving: false, error: { text, retryable } }));
          void data.refresh(sketchView);
          return false;
        };
        // Any other sketch, or none, can't be checked, and this one could be back before the Save arrives.
        if (now.kind !== "sketch" || now.objectId !== objectId)
          return stop(
            now.kind === "too-large"
              ? documentWords.tooLargeToOpen
              : now.kind === "invalid"
                ? workspaceWords.sketchInvalid
                : workspaceWords.sketchChangedElsewhere,
          );
        if (now.readOnly) return stop(workspaceWords.sketchConflictReadOnly);
        const conflicts = changedElsewhere({ elements, base }, serverRevisions(now.elements));
        if (conflicts.some((each) => !toldConflicts.includes(each))) {
          setEdit((prev) => ({ ...prev, saving: false, conflicts }));
          void data.refresh(sketchView);
          return false;
        }
        if (tries === MAX_SAVE_TRIES) return stop(workspaceWords.sketchSaveFailed, true);
        const attemptState = nextSaveAttempt(saveAttemptRef.current, elements, Crypto.randomUUID);
        saveAttemptRef.current = attemptState;
        answer = null;
        let refused: unknown;
        try {
          answer = await saveSketch(
            signIn.client,
            data.workspaceId,
            { path, objectId, requestId: attemptState.requestId, elements },
            controller.signal,
            now,
          );
        } catch (err: unknown) {
          if (now.revision === undefined || !refusesRequest(err)) throw err;
          refused = err;
        }
        if (answer && answer.kind !== "stale") break;
        if (ended()) return false;
        now = await readNow();
        // Either these edits are refused, or the server went back to an older version, whose scenes have no revision.
        if (!answer && now.kind === "sketch" && now.objectId === objectId && now.revision)
          throw refused;
      }
      if (answer.kind === "saved" && signIn.isCurrent())
        sketchDrafts.onServer(signIn, data.workspaceId, answer.objectId, answer.elements, {
          elements: elements.filter((e) => !answer.lostElementIds.includes(e.id)),
          canvas: canvasRef.current,
        });
      if (controller.signal.aborted || !signIn.isCurrent() || !data.isOpen()) return false;
      saveAttemptRef.current = null;
      if (answer.kind === "saved") {
        sceneRef.current = answer;
        sentFresh.current = true;
        savedOnMountRef.current = true;
        // Only a read that starts now is sure to have what was saved.
        takenRef.current = data.state(sketchView).value;
        void data.refresh(sketchView);
        setActiveScene(answer);
        setFresh(true);
        const lost = preserveLostElements(elements, answer);
        const draft = {
          elements: lost,
          base: Object.fromEntries(lost.map((e) => [e.id, base[e.id] ?? null])),
        };
        turnRef.current += 1;
        if (keepsDraft) keepDraft(draft);
        const hasConflicts = answer.lostElementIds.length > 0;
        const revisions = serverRevisions(answer.elements);
        setEdit({
          dirty: hasConflicts,
          saving: false,
          error: null,
          conflicts: answer.lostElementIds.map((id) => revisions.get(id) ?? id),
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
      releaseFeedReads();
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
    problemText,
    sendScene,
    signIn,
    sketchDrafts,
    sketchView,
    toldConflicts,
  ]);

  const discardDraft = useCallback(() => {
    turnRef.current += 1;
    if (keepsDraft) keepDraft(null);
  }, [keepDraft, keepsDraft]);

  const discardConflicts = useCallback(() => {
    // A Save under way may already have sent them.
    if (!sceneRef.current || saveAbortRef.current?.signal.aborted === false) return;
    saveAttemptRef.current = null;
    discardDraft();
    sendScene(sceneRef.current, "__dohcSketchApplySaved", true, { draft: null, keeps: keepsDraft });
    setEdit((prev) => ({ ...prev, dirty: false, conflicts: [], error: null }));
  }, [discardDraft, keepsDraft, sendScene]);

  const retry = () => {
    if (assetError) setAttempt((n) => n + 1);
    if (viewState.problem !== null || (activeScene === null && refusal !== null)) retryView();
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

  const webShown = failure === null && uri !== null;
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
      setWebPhase("idle");
      setEdit(CLEAN_EDIT);
    };
  }, [cancelCollect, heard, uri, webShown]);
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
        const told = Array.isArray(msg.conflicts) ? (msg.conflicts as string[]) : prev.conflicts;
        const conflicts = dirty ? told : CLEAN_EDIT.conflicts;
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
    edit.conflicts.length > 0
      ? {
          key: "conf",
          icon: "lock" as const,
          text: workspaceWords.sketchSaveConflict(edit.conflicts.length),
          action: documentWords.discardEdits,
          onAction: edit.saving ? undefined : discardConflicts,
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
      workspaceId: data.workspaceId,
      path,
      subjectName: sketchTitle(path),
      ...(objectId ? { expectedObjectId: objectId } : {}),
      isLive: () => data.isOpen(),
      showToast,
    });
  };
  const headerActions = useLatest({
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
  });
  const saving = edit.saving;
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
                {canEditFiles ? (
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
    [path, theme.bg, canSave, canShareLink, canEditFiles, saving],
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
            pointerEvents={edit.saving || mutating ? "none" : "auto"}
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
