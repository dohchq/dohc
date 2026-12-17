import { useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { PortalOverlays } from "../Overlay";

/**
 * Holds popovers that place themselves with `position: fixed` in window
 * coordinates, such as the editor's slash menu. On the canvas, the plane's
 * transform is the containing block for fixed descendants, so they would land
 * as far from their anchor as the widget is from the plane's corner. There,
 * they draw in the top layer, which takes no clicks of its own. Elsewhere they
 * draw in place.
 */
export function CanvasTopLayer(props: { children: ReactNode }) {
  const onCanvas = useContext(PortalOverlays);
  const layer = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (onCanvas) layer.current?.showPopover?.();
  }, [onCanvas]);
  if (!onCanvas) return props.children;
  return (
    <div ref={layer} popover="manual" className="dohc-canvas-top-layer">
      {props.children}
    </div>
  );
}
