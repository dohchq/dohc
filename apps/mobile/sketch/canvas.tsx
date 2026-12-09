import {
  EXCALIDRAW_EXPORTABLE_APP_STATE,
  revisionKey,
  type ElementSnapshot,
  type JsonObject,
} from "@dohc/excalidraw-scene";
import { CaptureUpdateAction, Excalidraw, MainMenu, restore } from "@excalidraw/excalidraw";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  BinaryFileData,
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";

interface SketchPayload {
  elements: ElementSnapshot[];
  appState: JsonObject;
  files: Record<string, BinaryFileData>;
  readOnly: boolean;
  theme: "light" | "dark";
  preserved?: ElementSnapshot[];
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

const host = window as SketchHostWindow;
const post = (kind: string, payload: Record<string, unknown> = {}) =>
  host.ReactNativeWebView?.postMessage?.(JSON.stringify({ kind, ...payload }));

function snapshot(elements: readonly ElementSnapshot[]) {
  const base = new Map<string, string>();
  for (const e of elements) {
    if (!e.isDeleted) base.set(e.id, revisionKey(e.id, e.version, e.versionNonce));
  }
  return base;
}

function isChangedElement(e: ElementSnapshot, base: ReadonlyMap<string, string>) {
  if (e.type === "text" && e.isDeleted !== true && (typeof e.text !== "string" || !e.text))
    return false;
  const prev = base.get(e.id);
  if (prev === undefined && e.isDeleted) return false;
  return prev !== revisionKey(e.id, e.version, e.versionNonce);
}

function collectDelta(elements: readonly ElementSnapshot[], base: ReadonlyMap<string, string>) {
  const changed: ElementSnapshot[] = [];
  for (const e of elements) {
    if (isChangedElement(e, base)) changed.push(JSON.parse(JSON.stringify(e)) as ElementSnapshot);
  }
  return changed;
}

function restoreScene(payload: SketchPayload) {
  const r = restore(
    {
      elements: payload.elements,
      appState: payload.appState,
      files: payload.files,
    } as unknown as ExcalidrawInitialDataState,
    null,
    null,
    { repairBindings: true },
  );
  return {
    elements: r.elements as unknown as ElementSnapshot[],
    appState: r.appState as unknown as Record<string, unknown>,
    files: r.files ?? payload.files,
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

type Loaded = { mount: number; readOnly: boolean; scene: ReturnType<typeof restoreScene> };

/** The scene the host handed over before the page loaded, so a cached sketch draws on its first frame. */
function takeInitial() {
  const payload = host.__dohcSketchInitial;
  if (!payload) return null;
  const scene = restoreScene(payload);
  document.documentElement.dataset.theme = payload.theme;
  return {
    loaded: { mount: 1, readOnly: payload.readOnly, scene } satisfies Loaded,
    theme: payload.theme,
    base: snapshot(scene.elements),
    fileIds: fileIds(scene.files),
    appState: JSON.stringify(exportableAppState(scene.appState)),
  };
}

type UpdateScene = Parameters<ExcalidrawImperativeAPI["updateScene"]>[0];

function mergePreserved(
  remote: readonly ElementSnapshot[],
  preserved: readonly ElementSnapshot[] | undefined,
) {
  if (!preserved || preserved.length === 0) return remote;
  const byId = new Map(preserved.map((e) => [e.id, e]));
  const merged = remote.map((e) => {
    const kept = byId.get(e.id);
    if (!kept) return e;
    byId.delete(e.id);
    return kept;
  });
  for (const kept of byId.values()) merged.push(kept);
  return merged;
}

function SketchCanvas() {
  const [initial] = useState(takeInitial);
  const [loaded, setLoaded] = useState<Loaded | null>(initial?.loaded ?? null);
  const [theme, setTheme] = useState<"light" | "dark">(initial?.theme ?? "light");
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const apiMountRef = useRef(0);
  const mountRef = useRef(initial?.loaded.mount ?? 0);
  const baseRef = useRef<Map<string, string>>(initial?.base ?? new Map());
  const loadedFileIdsRef = useRef<Set<string>>(initial?.fileIds ?? new Set());
  const appStateRef = useRef(initial?.appState ?? "");
  const lastElementsRef = useRef<readonly ElementSnapshot[] | null>(null);
  const lastVersionSumRef = useRef(0);
  const dirtyWitnessRef = useRef<{ index: number; id: string } | null>(null);
  const dirtyRef = useRef(false);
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

  const setBase = (next: Map<string, string>) => {
    baseRef.current = next;
    dirtyWitnessRef.current = null;
    lastElementsRef.current = null;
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
      const scene = restoreScene(next);
      setBase(snapshot(scene.elements));
      loadedFileIdsRef.current = fileIds(scene.files);
      appStateRef.current = JSON.stringify(exportableAppState(scene.appState));
      setDirty(false);
      setTheme(next.theme);
      const mount = ++mountRef.current;
      setLoaded({ mount, readOnly: next.readOnly, scene });
    };
    host.__dohcSketchLoad = load;
    host.__dohcSketchRefresh = (next) => {
      if (mountRef.current === 0 || next.readOnly !== readOnlyRef.current) {
        load(next);
        return;
      }
      const scene = restoreScene(next);
      const nextBase = snapshot(scene.elements);
      const appState = exportableAppState(scene.appState);
      const appStateKey = JSON.stringify(appState);
      const filesKnown = Object.values(scene.files).every((f) =>
        loadedFileIdsRef.current.has(f.id),
      );
      // The same scene again keeps the canvas as it is, pan and zoom included (even before `excalidrawAPI` fires).
      if (
        filesKnown &&
        appStateKey === appStateRef.current &&
        sameBase(nextBase, baseRef.current)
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
      setBase(nextBase);
      appStateRef.current = appStateKey;
      setDirty(false);
      addNewFiles(api, scene.files);
      api.updateScene({
        elements: scene.elements as unknown as UpdateScene["elements"],
        appState: appState as unknown as UpdateScene["appState"],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      api.history.clear();
    };
    host.__dohcSketchTheme = (next) => setTheme(next);
    host.__dohcSketchApplySaved = (next) => {
      const scene = restoreScene(next);
      setBase(snapshot(scene.elements));
      const elements = mergePreserved(scene.elements, next.preserved);
      setDirty((next.preserved?.length ?? 0) > 0);
      const api = apiRef.current;
      if (!api) return;
      addNewFiles(api, scene.files);
      const appState = exportableAppState(scene.appState);
      appStateRef.current = JSON.stringify(appState);
      api.updateScene({
        elements: elements as unknown as UpdateScene["elements"],
        appState: appState as unknown as UpdateScene["appState"],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    };
    host.__dohcSketchCollect = (token) => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      requestAnimationFrame(() => {
        const api = apiRef.current;
        const elements = api
          ? collectDelta(
              api.getSceneElementsIncludingDeleted() as unknown as ElementSnapshot[],
              baseRef.current,
            )
          : [];
        post("collected", { token, elements });
      });
    };
    startedRef.current = true;
    // `initial` tells the host this page already holds its scene, so it must not load it again.
    post("started", { initial: initial !== null });
    if (paintPendingRef.current) {
      paintPendingRef.current = false;
      post("painted");
    }
  }, []);

  if (!loaded) return null;
  const initialData = {
    ...loaded.scene,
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
        validateEmbeddable={false}
        onLinkOpen={(_element, event) => event.preventDefault()}
        langCode="en"
        excalidrawAPI={(api) => {
          apiRef.current = api;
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
                if (readOnlyRef.current) return;
                const list = elements as unknown as readonly ElementSnapshot[];
                const base = baseRef.current;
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
