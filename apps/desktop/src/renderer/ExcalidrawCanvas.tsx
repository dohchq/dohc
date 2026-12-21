import {
  CaptureUpdateAction,
  Excalidraw,
  MainMenu,
  restore,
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

type LocalSceneSnapshot = {
  elements: readonly unknown[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
};

function sameLocalScene(prev: LocalSceneSnapshot | null, next: LocalSceneSnapshot): boolean {
  if (!prev) return false;
  if (prev.elements !== next.elements) {
    if (prev.elements.length !== next.elements.length) return false;
    for (let i = 0; i < next.elements.length; i += 1) {
      const a = prev.elements[i] as Record<string, unknown> | undefined;
      const b = next.elements[i] as Record<string, unknown> | undefined;
      if (a === b) continue;
      if (
        !a ||
        !b ||
        typeof a.version !== "number" ||
        typeof b.version !== "number" ||
        typeof a.versionNonce !== "number" ||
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
  }
  if (prev.appState !== next.appState) {
    for (const key of EXCALIDRAW_EXPORTABLE_APP_STATE) {
      if (!Object.is(prev.appState[key], next.appState[key])) return false;
    }
  }
  if (prev.files !== next.files) {
    const prevKeys = Object.keys(prev.files);
    const nextKeys = Object.keys(next.files);
    if (prevKeys.length !== nextKeys.length) return false;
    for (const key of nextKeys) {
      if (!Object.is(prev.files[key], next.files[key])) return false;
    }
  }
  return true;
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
  const initial = useMemo(() => {
    if (sceneBinding) {
      const scene = sceneBinding.canvas();
      return {
        scene: {
          elements: scene.elements,
          appState: scene.appState,
          files: {},
          scrollToContent: scene.elements.length > 0,
        } as unknown as ExcalidrawInitialDataState,
        snapshot: null as LocalSceneSnapshot | null,
        serialized: "" as string | null,
      };
    }
    const restored = restore(props.document as ExcalidrawInitialDataState, null, null, {
      repairBindings: true,
    });
    return {
      scene: {
        ...restored,
        scrollToContent: true,
      },
      snapshot: {
        elements: restored.elements,
        appState: restored.appState as unknown as Record<string, unknown>,
        files: restored.files as unknown as Record<string, unknown>,
      } as LocalSceneSnapshot | null,
      serialized: null as string | null,
    };
  }, [props.document, sceneBinding]);
  const lastSerialized = useRef<string | null>(initial.serialized);
  const lastLocalScene = useRef<LocalSceneSnapshot | null>(initial.snapshot);
  const ensureInitialSerialized = () => {
    if (lastSerialized.current === null && initial.snapshot) {
      lastSerialized.current = serializeAsJSON(
        initial.snapshot.elements as Parameters<typeof serializeAsJSON>[0],
        initial.snapshot.appState as Parameters<typeof serializeAsJSON>[1],
        initial.snapshot.files as Parameters<typeof serializeAsJSON>[2],
        "local",
      );
    }
    return lastSerialized.current;
  };
  const serializeLatestLocalScene = useCallback(() => {
    const latest = lastLocalScene.current;
    if (!latest) return ensureInitialSerialized() ?? "";
    const serialized = serializeAsJSON(
      latest.elements as Parameters<typeof serializeAsJSON>[0],
      latest.appState as Parameters<typeof serializeAsJSON>[1],
      latest.files as Parameters<typeof serializeAsJSON>[2],
      "local",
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
      readyApi.updateScene({
        elements: scene.elements as unknown as Parameters<
          ExcalidrawImperativeAPI["updateScene"]
        >[0]["elements"],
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
      readyApi.scrollToContent(elements, {
        fitToContent: true,
        viewportZoomFactor: 0.9,
        animate: false,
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
    <div className="absolute inset-0" data-testid="excalidraw-canvas">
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
        excalidrawAPI={(api) => {
          apiRef.current = api;
          queueMicrotask(() => {
            if (!mountedRef.current || apiRef.current !== api) return;
            setReadyApi(api);
          });
        }}
        viewModeEnabled={props.readOnly}
        autoFocus={!props.readOnly && (props.autoFocus ?? true)}
        aiEnabled={false}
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
                const nextLocal: LocalSceneSnapshot = {
                  elements,
                  appState: appState as unknown as Record<string, unknown>,
                  files: files as unknown as Record<string, unknown>,
                };
                if (sameLocalScene(lastLocalScene.current, nextLocal)) return;
                lastLocalScene.current = nextLocal;
                if (props.onLazyChange) {
                  props.onLazyChange(serializeLatestLocalScene);
                  return;
                }
                const baseline = ensureInitialSerialized();
                const serialized = serializeAsJSON(elements, appState, files, "local");
                if (serialized === baseline) return;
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
