import { Excalidraw, restoreAppState, restoreElements } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";
import type { PublicExcalidrawScene } from "./excalidraw";
import { Icon } from "./icons";

const DARK_MEDIA = "(prefers-color-scheme: dark)";
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 4;
const VIEWER_UI = { disabled: { minimap: true } };

type ZoomValue = ReturnType<ExcalidrawImperativeAPI["getAppState"]>["zoom"]["value"];

function usePrefersDark(): boolean {
  const [dark, setDark] = useState(() => window.matchMedia?.(DARK_MEDIA).matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.(DARK_MEDIA);
    if (!query) return;
    const update = () => setDark(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return dark;
}

export default function ExcalidrawView(props: { scene: PublicExcalidrawScene }) {
  const dark = usePrefersDark();
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const initialData = useMemo(() => {
    const scene = props.scene as unknown as ExcalidrawInitialDataState;
    return {
      elements: restoreElements(scene.elements, null, { repairBindings: true }),
      appState: restoreAppState(scene.appState, null),
      files: {},
      scrollToContent: true,
    } satisfies ExcalidrawInitialDataState;
  }, [props.scene]);

  const handleApi = useCallback((instance: ExcalidrawImperativeAPI | null) => {
    apiRef.current = instance;
    setApi(instance);
  }, []);

  const fitView = useCallback(() => {
    const current = apiRef.current;
    const elements = current?.getSceneElements() ?? [];
    if (!current || elements.length === 0) return;
    const { width, height } = current.getAppState();
    const [x, y] = [width * 0.05, height * 0.05];
    current.setViewport({
      target: elements,
      fit: "scale-down",
      offsets: { top: y, right: x, bottom: y, left: x },
      animation: false,
    });
  }, []);

  useEffect(() => {
    if (!api) return;
    const frame = window.requestAnimationFrame(() => fitView());
    return () => window.cancelAnimationFrame(frame);
  }, [api, fitView]);

  const stepZoom = (factor: number) => {
    const current = apiRef.current;
    if (!current) return;
    const { zoom, scrollX, scrollY, width, height } = current.getAppState();
    const currentZoom = zoom.value;
    const value = (
      factor < 1
        ? Math.min(currentZoom, Math.max(MIN_ZOOM, currentZoom * factor))
        : Math.max(currentZoom, Math.min(MAX_ZOOM, currentZoom * factor))
    ) as ZoomValue;
    if (value === currentZoom) return;
    const delta = 1 / value - 1 / currentZoom;
    current.updateScene({
      appState: {
        zoom: { value },
        scrollX: scrollX + (width / 2) * delta,
        scrollY: scrollY + (height / 2) * delta,
      },
    });
  };

  return (
    <div className="excalidraw-view">
      <Excalidraw
        initialData={initialData}
        onExcalidrawAPI={handleApi}
        theme={dark ? "dark" : "light"}
        viewModeEnabled
        autoFocus={false}
        aiEnabled={false}
        ui={VIEWER_UI}
        validateEmbeddable={() => false}
        renderEmbeddable={() => null}
        onLinkOpen={(_element, event) => event.preventDefault()}
        UIOptions={{
          canvasActions: {
            loadScene: false,
            saveToActiveFile: false,
            export: false,
          },
        }}
      />
      <div className="excalidraw-controls" role="group" aria-label="Drawing zoom">
        <button
          type="button"
          className="icon-button"
          aria-label="Zoom out"
          onClick={() => stepZoom(0.8)}
        >
          <Icon name="minus" size={16} />
        </button>
        <button type="button" className="icon-button" aria-label="Reset view" onClick={fitView}>
          <Icon name="refresh" size={15} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Zoom in"
          onClick={() => stepZoom(1.25)}
        >
          <Icon name="plus" size={16} />
        </button>
      </div>
    </div>
  );
}
