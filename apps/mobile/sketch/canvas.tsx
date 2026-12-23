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
  __dohcSketchInitial?: SketchPayload;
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
  const changed = collectDelta(elements, base);
  return {
    scene: { ...scene, elements: [...elements] },
    saved: { base, server, kept, turn: payload.turn },
    dirty: changed.length > 0,
    conflicts: payload.fresh ? changedElsewhere(draftOf(changed, server, kept), server) : 0,
  };
}

type Loaded = { mount: number; readOnly: boolean; scene: ReturnType<typeof restoreScene> };

/** The scene the host handed over before the page loaded, so a cached sketch draws on its first frame. */
function takeInitial() {
  const payload = host.__dohcSketchInitial;
  if (!payload) return null;
  const { scene, ...prepared } = prepare(payload);
  document.documentElement.dataset.theme = payload.theme;
  return {
    ...prepared,
    loaded: { mount: 1, readOnly: payload.readOnly, scene } satisfies Loaded,
    theme: payload.theme,
    fileIds: fileIds(scene.files),
    appState: JSON.stringify(exportableAppState(scene.appState)),
  };
}

type UpdateScene = Parameters<ExcalidrawImperativeAPI["updateScene"]>[0];

type Saved = ReturnType<typeof prepare>["saved"];

function SketchCanvas() {
  const [initial] = useState(takeInitial);
  const [loaded, setLoaded] = useState<Loaded | null>(initial?.loaded ?? null);
  const [theme, setTheme] = useState<"light" | "dark">(initial?.theme ?? "light");
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const apiMountRef = useRef(0);
  const mountRef = useRef(initial?.loaded.mount ?? 0);
  const shownMountRef = useRef(0);
  const savedRef = useRef<Saved>(
    initial?.saved ?? { base: new Map(), server: new Map(), kept: null, turn: null },
  );
  const loadedFileIdsRef = useRef<Set<string>>(initial?.fileIds ?? new Set());
  const appStateRef = useRef(initial?.appState ?? "");
  const lastElementsRef = useRef<readonly ElementSnapshot[] | null>(null);
  const lastVersionSumRef = useRef(0);
  const dirtyWitnessRef = useRef<{ index: number; id: string } | null>(null);
  const dirtyRef = useRef(initial?.dirty ?? false);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftedRef = useRef<{ elements: readonly ElementSnapshot[]; sum: number } | null>(null);
  const paintedMountRef = useRef(0);
  const startedRef = useRef(false);
  const paintPendingRef = useRef(false);
  const readOnlyRef = useRef(true);
  readOnlyRef.current = loaded?.readOnly ?? true;

  const setDirty = (next: boolean) => {
    if (dirtyRef.current === next) return;
    dirtyRef.current = next;
    post("dirty", { dirty: next });
  };

  /** Tells the host how a scene it handed over stands, once per scene: the host holds what the last one left. */
  const loadedAs = (dirty: boolean, conflicts?: number) => {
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
    if (!elements) return kept ?? { elements: [], base: {} };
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

  /** The server's elements plus a new text box still open here: empty, it isn't a change yet, but what's typed next needs it. */
  const withOpenText = (elements: readonly ElementSnapshot[], base: Saved["base"]) => {
    const id = apiRef.current?.getAppState().editingTextElement?.id;
    const open = canvasElements()?.find((e) => e.id === id && !e.isDeleted && !base.has(e.id));
    return withDraft(elements, open ? { elements: [open], base: {} } : null);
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
    delete host.__dohcSketchInitial;
    const load = (next: SketchPayload) => {
      delete host.__dohcSketchInitial;
      const { scene, saved, dirty, conflicts } = prepare(next);
      setSaved(saved);
      loadedFileIdsRef.current = fileIds(scene.files);
      appStateRef.current = JSON.stringify(exportableAppState(scene.appState));
      setTheme(next.theme);
      const mount = ++mountRef.current;
      setLoaded({ mount, readOnly: next.readOnly, scene });
      loadedAs(dirty, conflicts);
    };
    host.__dohcSketchLoad = load;
    host.__dohcSketchRefresh = (next) => {
      // Unsaved changes stay on the canvas they were made on, unless the server turns out to have them all.
      const edited = dirtyRef.current;
      if (edited) {
        const { dirty, conflicts } = prepare({ ...next, draft: currentDraft(canvasElements()) });
        if (dirty) {
          post("dirty", { dirty, conflicts });
          setTheme(next.theme);
          return;
        }
      }
      if (mountRef.current === 0 || next.readOnly !== readOnlyRef.current) {
        load(next);
        return;
      }
      const { scene, saved } = prepare(next);
      const appState = exportableAppState(scene.appState);
      const appStateKey = JSON.stringify(appState);
      const filesKnown = Object.values(scene.files).every((f) =>
        loadedFileIdsRef.current.has(f.id),
      );
      // The same scene again keeps the canvas as it is, pan and zoom included (even before `onExcalidrawAPI` fires).
      if (
        !edited &&
        filesKnown &&
        appStateKey === appStateRef.current &&
        sameBase(saved.base, savedRef.current.base)
      ) {
        setTheme(next.theme);
        return;
      }
      const api = apiRef.current;
      if (!api || apiMountRef.current !== mountRef.current) {
        load(next);
        return;
      }
      setTheme(next.theme);
      const elements = withOpenText(scene.elements, savedRef.current.base);
      setSaved(saved);
      if (edited) loadedAs(false);
      appStateRef.current = appStateKey;
      addNewFiles(api, scene.files);
      api.updateScene({
        elements: elements as unknown as UpdateScene["elements"],
        appState: appState as unknown as UpdateScene["appState"],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      api.history.clear();
    };
    host.__dohcSketchTheme = (next) => setTheme(next);
    host.__dohcSketchApplySaved = (next) => {
      const { scene, saved, dirty } = prepare(next);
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
    startedRef.current = true;
    // `initial` tells the host this page already holds its scene, so it must not load it again.
    post("started", { initial: initial !== null });
    if (initial) loadedAs(initial.dirty, initial.conflicts);
    if (paintPendingRef.current) {
      paintPendingRef.current = false;
      post("painted");
    }
  }, []);

  if (!loaded) return null;
  const initialData = {
    ...loaded.scene,
    appState: { ...loaded.scene.appState, preferredSelectionTool: SELECTION_TOOL },
    scrollToContent: loaded.scene.elements.length > 0,
  } as unknown as ExcalidrawInitialDataState;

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
          // A first-frame scene can paint before the bridge handlers exist; the host hears "started" first.
          if (startedRef.current) post("painted");
          else paintPendingRef.current = true;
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
        onChange={
          loaded.readOnly
            ? undefined
            : (elements) => {
                shownMountRef.current = loaded.mount;
                if (readOnlyRef.current) return;
                keepDraft();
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
              }
        }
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
