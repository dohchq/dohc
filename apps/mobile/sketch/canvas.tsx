import {
  EXCALIDRAW_EXPORTABLE_APP_STATE,
  type ElementSnapshot,
  type JsonObject,
} from "@dohc/excalidraw-scene";
import { openElements } from "@dohc/excalidraw-scene/opening";
import {
  CaptureUpdateAction,
  Excalidraw,
  isInvisiblySmallElement,
  MainMenu,
  restoreAppState,
  restoreElements,
} from "@excalidraw/excalidraw";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  AppState,
  BinaryFileData,
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";
import {
  changedElsewhere,
  collectDelta,
  draftOf,
  isChangedElement,
  serverRevisions,
  snapshot,
  withDraft,
  type SketchDraft,
} from "../src/sketches/sketchDelta";

interface SketchPayload {
  elements: ElementSnapshot[];
  appState: JsonObject;
  files: Record<string, BinaryFileData>;
  readOnly: boolean;
  theme: "light" | "dark";
  /** Unsaved changes to put back over the server's elements. */
  draft?: SketchDraft | null;
  /** Whether the server answered with this scene since the sketch opened. An older one lacks what was saved after it. */
  fresh: boolean;
  /** Every draft this page posts carries it, so the host can tell one from before a Save or a Discard. Null: post none. */
  turn: number | null;
}

interface SketchHostWindow extends Window {
  ReactNativeWebView?: { postMessage?: (message: string) => void };
  __dohcSketchLoad?: (payload: SketchPayload) => void;
  __dohcSketchRefresh?: (payload: SketchPayload) => void;
  __dohcSketchApplySaved?: (payload: SketchPayload) => void;
  __dohcSketchCollect?: (token: number) => void;
  __dohcSketchTheme?: (theme: "light" | "dark") => void;
}

/** How long after a change the page posts what isn't saved. */
const DRAFT_MS = 500;
const CANVAS_UI = { disabled: { minimap: true } };
// Excalidraw otherwise starts a phone on the lasso.
const SELECTION_TOOL = { type: "selection", initialized: true };

const host = window as SketchHostWindow;
const post = (kind: string, payload: Record<string, unknown> = {}) =>
  host.ReactNativeWebView?.postMessage?.(JSON.stringify({ kind, ...payload }));

function restoreScene(payload: SketchPayload) {
  const elements = openElements(
    payload.elements as unknown as Parameters<typeof isInvisiblySmallElement>[0][],
    { restoreElements, isInvisiblySmallElement },
  );
  const appState = restoreAppState(
    payload.appState as unknown as ExcalidrawInitialDataState["appState"],
    null,
  );
  return {
    elements: elements as unknown as ElementSnapshot[],
    appState: appState as unknown as Record<string, unknown>,
    files: payload.files ?? {},
  };
}

function exportableAppState(appState: Record<string, unknown>) {
  return Object.fromEntries(
    EXCALIDRAW_EXPORTABLE_APP_STATE.flatMap((k) =>
      appState[k] === undefined ? [] : [[k, appState[k]]],
    ),
  );
}

function sameBase(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>) {
  if (a.size !== b.size) return false;
  for (const [id, key] of a) if (b.get(id) !== key) return false;
  return true;
}

function fileIds(files: Record<string, BinaryFileData>) {
  return new Set(Object.values(files).map((f) => f.id));
}

/** Versions only grow when Excalidraw mutates an element in place, so an unchanged sum on the same array means no
 * element changed since the last look. */
function versionSum(elements: readonly ElementSnapshot[]) {
  let sum = 0;
  for (const e of elements) sum += e.version;
  return sum;
}

/** A payload as the canvas shows it: the server's scene with the draft over it, and what the server's own copy holds. */
function prepare(payload: SketchPayload) {
  const scene = restoreScene(payload);
  const base = snapshot(scene.elements);
  const server = serverRevisions(payload.elements);
  const kept = payload.draft ?? null;
  // Only the server can say a kept deletion is done: an older scene may never have had what it deletes.
  if (!payload.fresh)
    for (const e of kept?.elements ?? []) {
      const from = kept?.base[e.id];
      if (e.isDeleted && from && !base.has(e.id)) base.set(e.id, from);
    }
  const elements = withDraft(scene.elements, kept);
  // Only what still isn't saved: a later edit to the rest starts from this server copy.
  const unsaved = draftOf(collectDelta(elements, base), server, kept);
  return {
    scene: { ...scene, elements: [...elements] },
    saved: { base, server, kept: unsaved, turn: payload.turn },
    dirty: unsaved.elements.length > 0,
    conflicts: payload.fresh ? changedElsewhere(unsaved, server) : [],
  };
}

/** Whether someone is in the middle of a change. Excalidraw finishes it from the elements it started with, and only then
 * puts it in the undo history. */
const midChange = (s: AppState) =>
  !!(
    s.newElement ||
    s.multiElement ||
    s.resizingElement ||
    s.isResizing ||
    s.isRotating ||
    s.selectedElementsAreBeingDragged ||
    s.selectedLinearElement?.isDragging ||
    s.selectedLinearElement?.isEditing ||
    s.editingTextElement ||
    s.isCropping
  );

type Loaded = {
  mount: number;
  readOnly: boolean;
  scene: ReturnType<typeof restoreScene>;
};

type UpdateScene = Parameters<ExcalidrawImperativeAPI["updateScene"]>[0];

type Saved = ReturnType<typeof prepare>["saved"];

function SketchCanvas() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  /** The canvas size the scene is centred for. */
  const centredRef = useRef<{ width: number; height: number } | null>(null);
  const touchedRef = useRef(false);
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const apiMountRef = useRef(0);
  const mountRef = useRef(0);
  const shownMountRef = useRef(0);
  const savedRef = useRef<Saved>({
    base: new Map(),
    server: new Map(),
    kept: { elements: [], base: {} },
    turn: null,
  });
  const loadedFileIdsRef = useRef<Set<string>>(new Set());
  const appStateRef = useRef("");
  const lastElementsRef = useRef<readonly ElementSnapshot[] | null>(null);
  const lastVersionSumRef = useRef(0);
  const dirtyWitnessRef = useRef<{ index: number; id: string } | null>(null);
  const dirtyRef = useRef(false);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftedRef = useRef<{ elements: readonly ElementSnapshot[]; sum: number } | null>(null);
  const paintedMountRef = useRef(0);
  /** Fingers on the page. */
  const pressedRef = useRef(new Set<number>());
  /** The newest scene the host sent while someone was in the middle of a change. */
  const waitingRef = useRef<SketchPayload | null>(null);
  const waitingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const readOnlyRef = useRef(true);
  readOnlyRef.current = loaded?.readOnly ?? true;

  const setDirty = (next: boolean) => {
    if (dirtyRef.current === next) return;
    dirtyRef.current = next;
    post("dirty", { dirty: next });
  };

  /** Tells the host how a scene it handed over stands, once per scene: the host holds what the last one left. */
  const loadedAs = (dirty: boolean, conflicts?: readonly string[]) => {
    dirtyRef.current = dirty;
    post("dirty", { dirty, conflicts });
    keepDraft();
  };

  const setSaved = (next: Saved) => {
    savedRef.current = next;
    dirtyWitnessRef.current = null;
    lastElementsRef.current = null;
    draftedRef.current = null;
  };

  /** The canvas's elements, or null while Excalidraw still has to take the scene it was given: until then it has none. */
  const canvasElements = () =>
    shownMountRef.current === mountRef.current && apiRef.current
      ? (apiRef.current.getSceneElementsIncludingDeleted() as unknown as readonly ElementSnapshot[])
      : null;

  const currentDraft = (elements: readonly ElementSnapshot[] | null): SketchDraft => {
    const { base, server, kept } = savedRef.current;
    if (!elements) return kept;
    return draftOf(collectDelta(elements, base), server, kept);
  };

  const postDraft = () => {
    const { turn } = savedRef.current;
    const elements = canvasElements();
    // A canvas not shown yet calls keepDraft again once it is.
    if (turn === null || !elements) return;
    const sum = versionSum(elements);
    // A pan or a zoom changes no element.
    if (draftedRef.current?.elements === elements && draftedRef.current.sum === sum) return;
    draftedRef.current = { elements, sum };
    post("draft", { turn, ...currentDraft(elements) });
  };

  /** Posts what isn't saved within DRAFT_MS of a change. More changes don't put it off. */
  const keepDraft = () => {
    if (draftTimerRef.current !== null || savedRef.current.turn === null) return;
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null;
      postDraft();
    }, DRAFT_MS);
  };

  const busy = () =>
    pressedRef.current.size > 0 || (!!apiRef.current && midChange(apiRef.current.getAppState()));

  /** Shows the scene that waited, once Excalidraw has finished with the change it waited for. */
  const showWaiting = () => {
    if (!waitingRef.current || waitingTimerRef.current !== null) return;
    waitingTimerRef.current = setTimeout(() => {
      waitingTimerRef.current = null;
      if (waitingRef.current && !busy()) host.__dohcSketchRefresh?.(waitingRef.current);
    }, 0);
  };

  /** The spare has the window's size until a sketch shows it, which can be after the scene opened. What is in the
   * middle stays there as the size changes, until the person touches the canvas. */
  const keepCentred = ({ width, height, scrollX, scrollY, zoom }: AppState) => {
    const from = centredRef.current;
    if (!from || touchedRef.current || (from.width === width && from.height === height)) return;
    centredRef.current = { width, height };
    apiRef.current?.updateScene({
      appState: {
        scrollX: scrollX + (width - from.width) / 2 / zoom.value,
        scrollY: scrollY + (height - from.height) / 2 / zoom.value,
      },
    });
  };

  const addNewFiles = (api: ExcalidrawImperativeAPI, files: Record<string, BinaryFileData>) => {
    const fresh = Object.values(files).filter((f) => !loadedFileIdsRef.current.has(f.id));
    if (fresh.length === 0) return;
    for (const f of fresh) loadedFileIdsRef.current.add(f.id);
    api.addFiles(fresh);
  };

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const pressed = (event: PointerEvent) => {
      touchedRef.current = true;
      // A first finger means none is left from before, even if the page never heard it lift.
      if (event.isPrimary) pressedRef.current.clear();
      pressedRef.current.add(event.pointerId);
    };
    const lifted = (event: PointerEvent) => {
      pressedRef.current.delete(event.pointerId);
      showWaiting();
    };
    window.addEventListener("pointerdown", pressed, true);
    window.addEventListener("pointerup", lifted, true);
    window.addEventListener("pointercancel", lifted, true);
    return () => {
      window.removeEventListener("pointerdown", pressed, true);
      window.removeEventListener("pointerup", lifted, true);
      window.removeEventListener("pointercancel", lifted, true);
    };
  }, []);

  useEffect(() => {
    const load = (next: SketchPayload) => {
      const { scene, saved, dirty, conflicts } = prepare(next);
      waitingRef.current = null;
      setSaved(saved);
      loadedFileIdsRef.current = fileIds(scene.files);
      appStateRef.current = JSON.stringify(exportableAppState(scene.appState));
      setTheme(next.theme);
      // At once: the page is uncovered before React's effects run, and a spare has no theme yet.
      document.documentElement.dataset.theme = next.theme;
      centredRef.current = null;
      touchedRef.current = false;
      const mount = ++mountRef.current;
      setLoaded({ mount, readOnly: next.readOnly, scene });
      loadedAs(dirty, conflicts);
    };
    host.__dohcSketchLoad = load;
    host.__dohcSketchRefresh = (next) => {
      waitingRef.current = null;
      // Everything is the server's but what isn't saved: that stays as it is here.
      const edited = dirtyRef.current;
      const elements = canvasElements();
      const merged = edited ? { ...next, draft: currentDraft(elements) } : next;
      const { scene, saved, dirty, conflicts } = prepare(merged);
      const otherMode = next.readOnly !== readOnlyRef.current;
      if (dirty && otherMode) {
        post("dirty", { dirty, conflicts });
        setTheme(next.theme);
        return;
      }
      if (mountRef.current === 0 || otherMode) {
        load(next);
        return;
      }
      const appState = exportableAppState(scene.appState);
      const appStateKey = JSON.stringify(appState);
      const filesKnown = Object.values(scene.files).every((f) =>
        loadedFileIdsRef.current.has(f.id),
      );
      // The same scene again keeps the canvas as it is, pan and zoom included (even before `onExcalidrawAPI` fires).
      if (
        edited === dirty &&
        filesKnown &&
        appStateKey === appStateRef.current &&
        sameBase(saved.base, savedRef.current.base)
      ) {
        if (dirty) post("dirty", { dirty, conflicts });
        setTheme(next.theme);
        return;
      }
      const api = apiRef.current;
      if (!api || apiMountRef.current !== mountRef.current || (edited && !elements)) {
        load(merged);
        return;
      }
      setTheme(next.theme);
      if (busy()) {
        waitingRef.current = next;
        if (dirty) post("dirty", { dirty, conflicts });
        return;
      }
      const drafted =
        elements !== null &&
        draftedRef.current?.elements === elements &&
        draftedRef.current.sum === versionSum(elements);
      setSaved(saved);
      if (dirty) post("dirty", { dirty, conflicts });
      else if (edited) loadedAs(false);
      appStateRef.current = appStateKey;
      addNewFiles(api, scene.files);
      api.updateScene({
        elements: scene.elements as unknown as UpdateScene["elements"],
        appState: appState as unknown as UpdateScene["appState"],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      // Changes already posted aren't posted again: the same sketch open above this one may have kept more since.
      const shown = canvasElements();
      if (dirty && drafted && shown)
        draftedRef.current = { elements: shown, sum: versionSum(shown) };
    };
    host.__dohcSketchTheme = (next) => setTheme(next);
    host.__dohcSketchApplySaved = (next) => {
      const { scene, saved, dirty } = prepare(next);
      waitingRef.current = null;
      setSaved(saved);
      // The answer to the Save said how many changes it didn't take.
      loadedAs(dirty);
      const api = apiRef.current;
      if (!api) return;
      addNewFiles(api, scene.files);
      const appState = exportableAppState(scene.appState);
      appStateRef.current = JSON.stringify(appState);
      api.updateScene({
        elements: scene.elements as unknown as UpdateScene["elements"],
        appState: appState as unknown as UpdateScene["appState"],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    };
    host.__dohcSketchCollect = (token) => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      requestAnimationFrame(() => {
        post("collected", { token, ...currentDraft(canvasElements()) });
      });
    };
    post("started");
  }, []);

  if (!loaded) return null;
  // Excalidraw centres the scene for the size it has as it takes it, and draws that in a later task. Its size can change
  // in between, so this notes the one it used.
  const initialData = async () => {
    // Asked for as it mounts, just before it hands over its API.
    await Promise.resolve();
    const state = apiRef.current?.getAppState();
    if (state) centredRef.current = { width: state.width, height: state.height };
    return {
      ...loaded.scene,
      appState: { ...loaded.scene.appState, preferredSelectionTool: SELECTION_TOOL },
      scrollToContent: loaded.scene.elements.length > 0,
    } as unknown as ExcalidrawInitialDataState;
  };

  return (
    <div style={{ position: "fixed", inset: 0 }}>
      <Excalidraw
        key={loaded.mount}
        initialData={initialData}
        theme={theme}
        viewModeEnabled={loaded.readOnly}
        autoFocus={false}
        aiEnabled={false}
        ui={CANVAS_UI}
        validateEmbeddable={false}
        onLinkOpen={(_element, event) => event.preventDefault()}
        langCode="en"
        onExcalidrawAPI={(api) => {
          apiRef.current = api;
          if (!api) return;
          apiMountRef.current = loaded.mount;
          if (paintedMountRef.current === loaded.mount) return;
          paintedMountRef.current = loaded.mount;
          const files = Object.values(loaded.scene.files);
          if (files.length > 0) api.addFiles(files);
          post("painted");
        }}
        UIOptions={{
          canvasActions: {
            loadScene: false,
            saveToActiveFile: false,
            export: false,
            toggleTheme: false,
          },
          tools: { image: false },
        }}
        onChange={(elements, appState) => {
          keepCentred(appState);
          if (loaded.readOnly) return;
          shownMountRef.current = loaded.mount;
          if (readOnlyRef.current) return;
          keepDraft();
          showWaiting();
          const list = elements as unknown as readonly ElementSnapshot[];
          const { base } = savedRef.current;
          const witness = dirtyWitnessRef.current;
          if (dirtyRef.current && witness) {
            const e = list[witness.index];
            if (e && e.id === witness.id && isChangedElement(e, base)) return;
          }
          const sum = versionSum(list);
          if (list === lastElementsRef.current && sum === lastVersionSumRef.current) return;
          lastElementsRef.current = list;
          lastVersionSumRef.current = sum;
          for (let index = 0; index < list.length; index += 1) {
            const e = list[index];
            if (e && isChangedElement(e, base)) {
              dirtyWitnessRef.current = { index, id: e.id };
              setDirty(true);
              return;
            }
          }
          dirtyWitnessRef.current = null;
          // The host may load another scene once this one is clean, so it hears first that nothing is left to keep.
          if (dirtyRef.current) postDraft();
          setDirty(false);
        }}
      >
        {loaded.readOnly ? null : (
          <MainMenu>
            <MainMenu.DefaultItems.ClearCanvas />
          </MainMenu>
        )}
      </Excalidraw>
    </div>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<SketchCanvas />);
