import { Maximize, Minus, Plus } from "lucide-react";
import type { RefObject } from "react";
import type { CanvasStageHandle } from "./CanvasStage";

/** The zoom and fit controls in a canvas's dock. The stage keeps the label's percentage while it moves. */
export function CanvasZoom(props: {
  stage: RefObject<CanvasStageHandle | null>;
  label: RefObject<HTMLButtonElement | null>;
  zoom: number;
}) {
  const { stage, label, zoom } = props;
  return (
    <>
      <button
        className="cv-icon"
        aria-label="Zoom out"
        title="Zoom out"
        onClick={() => stage.current?.zoomBy(1 / 1.2)}
      >
        <Minus size={16} />
      </button>
      <button ref={label} id="cv-reset" title="Reset zoom" onClick={() => stage.current?.reset()}>
        {`${Math.round(zoom * 100)}%`}
      </button>
      <button
        className="cv-icon"
        aria-label="Zoom in"
        title="Zoom in"
        onClick={() => stage.current?.zoomBy(1.2)}
      >
        <Plus size={16} />
      </button>
      <button
        className="cv-icon"
        title="Fit to canvas · Shift+1"
        aria-label="Fit to canvas"
        onClick={() => stage.current?.fit()}
      >
        <Maximize size={15} />
      </button>
    </>
  );
}
