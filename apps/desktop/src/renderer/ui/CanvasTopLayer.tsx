import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { PortalOverlays } from "../Overlay";
import { onOverlayClose, onOverlayOpen } from "../overlayStack";

/**
 * Holds popovers that place themselves with `position: fixed` in window
 * coordinates, such as the editor's slash menu. On the canvas, the plane's
 * transform is the containing block for fixed descendants, so they would land
 * as far from their anchor as the widget is from the plane's corner. There,
 * they draw in the top layer, which takes no clicks of its own. A dialog the
 * editor is not in covers them, as it covers the editor, and they leave until
 * it closes so their keys don't answer for it. Elsewhere they draw in place.
 */
export function CanvasTopLayer(props: { children: ReactNode }) {
  const onCanvas = useContext(PortalOverlays);
  const layer = useRef<HTMLDivElement | null>(null);
  const [covered, setCovered] = useState(false);
  useLayoutEffect(() => {
    const box = layer.current;
    if (!onCanvas || !box) return;
    const place = () => {
      const cover = [...document.querySelectorAll("[data-dohc-modal]")].some(
        (modal) => !modal.contains(box),
      );
      box.togglePopover?.(!cover);
      setCovered(cover);
    };
    place();
    const stops = [onOverlayOpen(place), onOverlayClose(place)];
    return () => stops.forEach((stop) => stop());
  }, [onCanvas]);
  if (!onCanvas) return props.children;
  return (
    <div ref={layer} popover="manual" className="dohc-canvas-top-layer">
      {covered ? null : props.children}
    </div>
  );
}
