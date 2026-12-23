import {
  CaptureUpdateAction,
  Excalidraw,
  MainMenu,
  getNonDeletedElements,
  isInvisiblySmallElement,
  restoreAppState,
  restoreElements,
  serializeAsJSON,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import "./excalidrawTheme.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  BinaryFileData,
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";
import { EXCALIDRAW_EXPORTABLE_APP_STATE } from "@dohc/excalidraw-scene";
import { openElements, restoreUpdate } from "@dohc/excalidraw-scene/opening";
import type * as Y from "yjs";
import type { ExcalidrawDocument } from "./excalidrawDocument";
import { openLinkExternally } from "./linkActivation";
import { ExcalidrawSceneBinding } from "./collab/excalidrawSceneAdapter";
import {
  bindExcalidrawPresence,
  type ExcalidrawPointerUpdate,
  type ExcalidrawPresenceBinding,
  type ExcalidrawPresenceCollaboration,
} from "./collab/excalidrawPresence";
import { useAsyncResponseEffect } from "./useAsyncResponseEffect";
import { useColorScheme } from "./useColorScheme";

export type ExcalidrawCanvasProps = {
  document: ExcalidrawDocument;
  readOnly: boolean;
  receivedShare?: boolean;
  autoFocus?: boolean;
  onChange?: (serialized: string) => void;
  onLazyChange?: (serialize: () => string) => void;
  sceneDoc?: Y.Doc;
  hydrateAssets?: () => Promise<readonly BinaryFileData[]>;
  onAssetRefusedChange?: (refused: boolean) => void;
  presence?: ExcalidrawPresenceCollaboration & { topic: string };
};

// The sketch keeps plain zoom buttons in place of the minimap.
const CANVAS_UI = { disabled: { minimap: true } };
// Excalidraw otherwise starts a small canvas on the lasso.
const SELECTION_TOOL = { type: "selection", initialized: true } as const;

type LocalElementRevision = {
  id: unknown;
  version: number;
  versionNonce: number;
  updated: unknown;
  isDeleted: unknown;
};

type LocalFileRevision = {
  id: unknown;
  dataURL: unknown;
  mimeType: unknown;
};

type LocalSceneRevision = {
  elements: readonly LocalElementRevision[];
  appState: readonly unknown[];
  files: ReadonlyMap<string, LocalFileRevision>;
};

type LocalSceneRaw = {
  elements: readonly unknown[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
};

// Snapshot scalar revision fields instead of retaining element object references:
// Excalidraw mutates element coordinates, version, and versionNonce in place.
function captureLocalSceneRevision(
  elements: readonly unknown[],
  appState: Record<string, unknown>,
  files: Record<string, unknown>,
): LocalSceneRevision | null {
  const elementRevisions: LocalElementRevision[] = new Array(elements.length);
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i] as Record<string, unknown> | undefined;
    if (!el || typeof el.version !== "number" || typeof el.versionNonce !== "number") {
      return null;
    }
    elementRevisions[i] = {
      id: el.id,
      version: el.version,
      versionNonce: el.versionNonce,
      updated: el.updated,
      isDeleted: el.isDeleted,
    };
  }
  const appStateValues = EXCALIDRAW_EXPORTABLE_APP_STATE.map((key) => appState[key]);
  const fileRevisions = new Map<string, LocalFileRevision>();
  for (const key of Object.keys(files)) {
    const file = files[key] as Record<string, unknown> | undefined;
    fileRevisions.set(key, {
      id: file?.id,
      dataURL: file?.dataURL,
      mimeType: file?.mimeType,
    });
  }
  return { elements: elementRevisions, appState: appStateValues, files: fileRevisions };
}

function sameLocalSceneRevision(
  prev: LocalSceneRevision | null,
  elements: readonly unknown[],
  appState: Record<string, unknown>,
  files: Record<string, unknown>,
): boolean {
  if (!prev) return false;
  if (prev.elements.length !== elements.length) return false;
  for (let i = 0; i < elements.length; i += 1) {
    const a = prev.elements[i]!;
    const b = elements[i] as Record<string, unknown> | undefined;
    if (
      !b ||
      typeof b.version !== "number" ||
      typeof b.versionNonce !== "number" ||
      a.id !== b.id ||
      a.version !== b.version ||
      a.versionNonce !== b.versionNonce ||
      a.updated !== b.updated ||
      a.isDeleted !== b.isDeleted
    ) {
      return false;
    }
  }
  for (let i = 0; i < EXCALIDRAW_EXPORTABLE_APP_STATE.length; i += 1) {
    if (!Object.is(prev.appState[i], appState[EXCALIDRAW_EXPORTABLE_APP_STATE[i]!])) {
      return false;
    }
  }
  const nextKeys = Object.keys(files);
  if (prev.files.size !== nextKeys.length) return false;
  for (const key of nextKeys) {
    const prevFile = prev.files.get(key);
    if (!prevFile) return false;
    const nextFile = files[key] as Record<string, unknown> | undefined;
    if (
      !Object.is(prevFile.id, nextFile?.id) ||
      !Object.is(prevFile.dataURL, nextFile?.dataURL) ||
      !Object.is(prevFile.mimeType, nextFile?.mimeType)
    ) {
      return false;
    }
  }
  return true;
}

type DrawnElement = Parameters<typeof isInvisiblySmallElement>[0];

function restoreElementsForOpening(elements: readonly unknown[]) {
  return openElements(elements as DrawnElement[], { restoreElements, isInvisiblySmallElement });
}

/** The file holds no deleted elements. Excalidraw writes whatever it is given. */
function serializeLocalScene(
  elements: readonly unknown[],
  appState: Parameters<typeof serializeAsJSON>[1],
  files: Parameters<typeof serializeAsJSON>[2],
): string {
  return serializeAsJSON(
    getNonDeletedElements(elements as DrawnElement[]),
    appState,
    files,
    "local",
  );
}

export default function ExcalidrawCanvas(props: ExcalidrawCanvasProps) {
  const theme = useColorScheme();
  const sceneBinding = useMemo(
    () => (props.sceneDoc ? new ExcalidrawSceneBinding(props.sceneDoc) : null),
    [props.sceneDoc],
  );
  // Restore once here so our first serialized snapshot matches the normalized
  // scene Excalidraw mounts. Opening an old but valid file must not rewrite it
  // until the scene actually changes.
  // Capture once on mount so toggling onLazyChange (e.g., peer pane open/close)
  // never re-runs the restore or serializeAsJSON() unnecessarily.
  const [eagerBaseline] = useState(() => !props.onLazyChange);
  const initial = useMemo(() => {
    if (sceneBinding) {
      const scene = sceneBinding.canvas();
      return {
        scene: {
          elements: restoreElementsForOpening(scene.elements),
          appState: { ...scene.appState, preferredSelectionTool: SELECTION_TOOL },
          files: {},
          scrollToContent: scene.elements.length > 0,
        } as unknown as ExcalidrawInitialDataState,
        raw: null as LocalSceneRaw | null,
        revision: null as LocalSceneRevision | null,
        serialized: "" as string | null,
      };
    }
    const source = props.document as ExcalidrawInitialDataState;
    const restored = {
      elements: restoreElementsForOpening(source.elements ?? []),
      appState: {
        ...restoreAppState(source.appState, null),
        preferredSelectionTool: SELECTION_TOOL,
      },
      files: source.files ?? {},
    };
    const appState = restored.appState as unknown as Record<string, unknown>;
    const files = restored.files as unknown as Record<string, unknown>;
    return {
      scene: {
        ...restored,
        scrollToContent: true,
      },
      raw: {
        elements: restored.elements,
        appState,
        files,
      } as LocalSceneRaw | null,
      revision: captureLocalSceneRevision(restored.elements, appState, files),
      // In eager onChange mode, serialize once before Excalidraw can mutate
      // restored.elements in place; in lazy mode, revision snapshots detect edits.
      serialized: eagerBaseline
        ? serializeLocalScene(restored.elements, restored.appState, restored.files)
        : null,
    };
  }, [props.document, sceneBinding, eagerBaseline]);
  const lastSerialized = useRef<string | null>(initial.serialized);
  const lastLocalRevision = useRef<LocalSceneRevision | null>(initial.revision);
  const latestLocalScene = useRef<LocalSceneRaw | null>(initial.raw);
  const serializeLatestLocalScene = useCallback(() => {
    const latest = latestLocalScene.current;
    if (!latest) return lastSerialized.current ?? "";
    const serialized = serializeLocalScene(
      latest.elements,
      latest.appState as Parameters<typeof serializeAsJSON>[1],
      latest.files as Parameters<typeof serializeAsJSON>[2],
    );
    lastSerialized.current = serialized;
    return serialized;
  }, []);
  const readOnlyRef = useRef(props.readOnly);
  readOnlyRef.current = props.readOnly;
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const mountedRef = useRef(false);
  const [readyApi, setReadyApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [presenceBound, setPresenceBound] = useState(false);
  // Per-canvas, not module-global: two panes of one document share one
  // Y.Doc, and each pane must treat only its own transactions as local — the
  // other pane's edits are remote to this one and must render here.
  const localOrigin = useRef<symbol>(Symbol("dohc.localExcalidrawChange"));
  const hydratedFileIds = useRef<Set<string>>(new Set());
  const activeSceneBinding = useRef(sceneBinding);
  activeSceneBinding.current = sceneBinding;
  const pendingSceneChange = useRef<{
    binding: ExcalidrawSceneBinding;
    elements: readonly unknown[];
    appState: Record<string, unknown>;
    files: Record<string, unknown>;
  } | null>(null);
  const sceneChangeFrame = useRef<number | null>(null);
  const presenceBinding = useRef<ExcalidrawPresenceBinding | null>(null);
  const presenceHandoff = useRef<Promise<void>>(Promise.resolve());
  const boundSceneDoc = useRef(props.sceneDoc);
  const sceneDocGeneration = useRef(0);
  if (boundSceneDoc.current !== props.sceneDoc) {
    boundSceneDoc.current = props.sceneDoc;
    hydratedFileIds.current.clear();
    // Remount the canvas below. Excalidraw's imperative API can add files but
    // never remove them, so a replacement document that reuses a fileId would
    // otherwise show the retired lineage's bytes until — or forever, if — its
    // own asset read lands.
    sceneDocGeneration.current += 1;
  }

  useLayoutEffect(() => {
    mountedRef.current = true;
    if (apiRef.current) setReadyApi(apiRef.current);
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    if (props.readOnly && sceneChangeFrame.current !== null) {
      cancelAnimationFrame(sceneChangeFrame.current);
      sceneChangeFrame.current = null;
      pendingSceneChange.current = null;
    }
    return () => {
      if (sceneChangeFrame.current !== null) {
        cancelAnimationFrame(sceneChangeFrame.current);
        sceneChangeFrame.current = null;
      }
      pendingSceneChange.current = null;
    };
  }, [props.readOnly, sceneBinding]);

  const renderSceneDoc = useCallback(
    (transaction?: Y.Transaction) => {
      if (!sceneBinding || !readyApi) return;
      const scene = sceneBinding.remote(transaction);
      // An edit reaches the document a frame after it is made. Someone else's update must not undo it before then.
      const edited = new Map(
        transaction && !readOnlyRef.current
          ? readyApi.getSceneElementsIncludingDeleted().map((e) => [e.id, e])
          : [],
      );
      readyApi.updateScene({
        // An element's connections depend on what else has arrived, so each update restores the whole scene.
        elements: restoreUpdate(scene.elements as unknown as DrawnElement[], {
          restoreElements,
        }).map((element) => {
          const edit = edited.get(element.id);
          return edit && edit.version > element.version ? edit : element;
        }),
        appState: scene.appState as unknown as Parameters<
          ExcalidrawImperativeAPI["updateScene"]
        >[0]["appState"],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    },
    [sceneBinding, readyApi],
  );
  const renderSceneDocRef = useRef(renderSceneDoc);
  renderSceneDocRef.current = renderSceneDoc;
  const onAssetRefusedChangeRef = useRef(props.onAssetRefusedChange);
  onAssetRefusedChangeRef.current = props.onAssetRefusedChange;

  useEffect(() => {
    const doc = props.sceneDoc;
    if (!doc || !sceneBinding || !readyApi) return;
    const onTransaction = (transaction: Y.Transaction) => {
      if (transaction.origin === localOrigin.current) return;
      renderSceneDoc(transaction);
    };
    doc.on("afterTransaction", onTransaction);
    sceneBinding.refresh();
    renderSceneDoc();
    return () => doc.off("afterTransaction", onTransaction);
  }, [props.sceneDoc, readyApi, renderSceneDoc, sceneBinding]);

  useEffect(() => {
    if (!readyApi) return;
    const fit = () => {
      const elements = readyApi.getSceneElements();
      if (elements.length === 0) return;
      const { width, height } = readyApi.getAppState();
      const [x, y] = [width * 0.05, height * 0.05];
      readyApi.setViewport({
        target: elements,
        fit: "scale-down",
        offsets: { top: y, right: x, bottom: y, left: x },
        animation: false,
      });
    };
    if (!readyApi.getAppState().isLoading) {
      fit();
      return;
    }
    const stop = readyApi.onChange(() => {
      if (readyApi.getAppState().isLoading) return;
      stop();
      fit();
    });
    return stop;
  }, [readyApi]);

  useAsyncResponseEffect(
    () => {
      hydratedFileIds.current.clear();
      if (!props.sceneDoc || !props.hydrateAssets || !readyApi) return null;
      return props.hydrateAssets();
    },
    {
      onSuccess: (files) => {
        if (!readyApi || apiRef.current !== readyApi) return;
        for (const file of files) hydratedFileIds.current.add(file.id);
        try {
          readyApi.addFiles([...files]);
        } catch {
          // Asset hydration is optional. A rejected file cannot break the scene.
        }
      },
      onError: () => {
        if (!readyApi || apiRef.current !== readyApi) return;
        props.onAssetRefusedChange?.(true);
      },
    },
    [props.hydrateAssets, props.onAssetRefusedChange, props.sceneDoc, readyApi],
  );

  useEffect(() => {
    setPresenceBound(false);
    if (props.readOnly || !props.sceneDoc || !props.presence || !readyApi) return;
    const { sceneDoc, presence } = props;
    let binding: ExcalidrawPresenceBinding | null = null;
    let cancelled = false;
    // Rebinding reuses the same topic and client id, so the new binding must
    // wait out the old one's leave: publishing first would let that leave
    // delete the fresh relay entry and peers would lose this editor until the
    // next pointer update or heartbeat.
    presenceHandoff.current = presenceHandoff.current.then(() => {
      if (cancelled) return;
      try {
        binding = bindExcalidrawPresence({
          doc: sceneDoc,
          transport: presence.transport,
          topic: presence.topic,
          clientId: presence.clientId,
          displayName: presence.displayName,
          getApi: () => (apiRef.current === readyApi ? readyApi : null),
        });
      } catch {
        // Presence is optional. A binding failure cannot affect the scene.
        return;
      }
      presenceBinding.current = binding;
      setPresenceBound(true);
    });
    return () => {
      cancelled = true;
      const current = binding;
      if (!current) return;
      if (presenceBinding.current === current) presenceBinding.current = null;
      // Detach synchronously; only the channel's leave is the rebind barrier.
      const stopped = current.destroy();
      presenceHandoff.current = presenceHandoff.current.then(() => stopped);
    };
  }, [props.presence, props.readOnly, props.sceneDoc, readyApi]);

  return (
    <div
      className="absolute inset-0"
      data-testid="excalidraw-canvas"
      data-no-images={props.sceneDoc ? "" : undefined}
    >
      <Excalidraw
        key={sceneDocGeneration.current}
        initialData={initial.scene}
        theme={theme}
        isCollaborating={presenceBound}
        onPointerUpdate={
          presenceBound
            ? (update) => {
                if (readOnlyRef.current) return;
                presenceBinding.current?.updatePointer(update as ExcalidrawPointerUpdate);
              }
            : undefined
        }
        onExcalidrawAPI={(api) => {
          apiRef.current = api;
          queueMicrotask(() => {
            if (!mountedRef.current || apiRef.current !== api) return;
            setReadyApi(api);
          });
        }}
        viewModeEnabled={props.readOnly}
        autoFocus={!props.readOnly && (props.autoFocus ?? true)}
        aiEnabled={false}
        ui={CANVAS_UI}
        validateEmbeddable={false}
        onLinkOpen={(element, event) => {
          // The audited bridge allowlists exactly http(s) and mailto; other
          // schemes stay refused by the shell's window handler.
          if (!element.link || !/^(?:https?:\/\/|mailto:)/iu.test(element.link)) {
            return;
          }
          // Excalidraw otherwise calls window.open, which the desktop shell
          // denies. Keep navigation inside dohc's audited URL bridge.
          event.preventDefault();
          void openLinkExternally(
            element.link,
            props.receivedShare ? { forceConfirm: true } : undefined,
          );
        }}
        UIOptions={{
          canvasActions: {
            loadScene: false,
            saveToActiveFile: false,
            export: false,
            toggleTheme: false,
          },
          ...(props.sceneDoc ? { tools: { image: false } } : {}),
        }}
        onChange={
          props.readOnly
            ? undefined
            : (elements, appState, files) => {
                if (readOnlyRef.current) return;
                presenceBinding.current?.updateSelection(appState.selectedElementIds);
                if (sceneBinding) {
                  pendingSceneChange.current = {
                    binding: sceneBinding,
                    elements,
                    appState: appState as unknown as Record<string, unknown>,
                    files: files as unknown as Record<string, unknown>,
                  };
                  if (sceneChangeFrame.current === null) {
                    sceneChangeFrame.current = requestAnimationFrame(() => {
                      sceneChangeFrame.current = null;
                      const pending = pendingSceneChange.current;
                      pendingSceneChange.current = null;
                      if (
                        !pending ||
                        readOnlyRef.current ||
                        activeSceneBinding.current !== pending.binding
                      ) {
                        return;
                      }
                      const result = pending.binding.apply({
                        elements: pending.elements,
                        appState: pending.appState,
                        files: pending.files,
                        hydratedFileIds: hydratedFileIds.current,
                        origin: localOrigin.current,
                      });
                      if (result.assetsRefused) {
                        onAssetRefusedChangeRef.current?.(true);
                        renderSceneDocRef.current();
                      } else if (result.changed) {
                        onAssetRefusedChangeRef.current?.(false);
                      }
                    });
                  }
                  return;
                }
                const appStateRecord = appState as unknown as Record<string, unknown>;
                const filesRecord = files as unknown as Record<string, unknown>;
                if (
                  sameLocalSceneRevision(
                    lastLocalRevision.current,
                    elements,
                    appStateRecord,
                    filesRecord,
                  )
                ) {
                  return;
                }
                lastLocalRevision.current = captureLocalSceneRevision(
                  elements,
                  appStateRecord,
                  filesRecord,
                );
                latestLocalScene.current = {
                  elements,
                  appState: appStateRecord,
                  files: filesRecord,
                };
                if (props.onLazyChange) {
                  props.onLazyChange(serializeLatestLocalScene);
                  return;
                }
                const serialized = serializeLocalScene(elements, appState, files);
                if (serialized === lastSerialized.current) return;
                lastSerialized.current = serialized;
                props.onChange?.(serialized);
              }
        }
      >
        <MainMenu>
          <MainMenu.DefaultItems.ClearCanvas />
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.DefaultItems.ChangeCanvasBackground />
          <MainMenu.DefaultItems.Help />
        </MainMenu>
      </Excalidraw>
    </div>
  );
}
