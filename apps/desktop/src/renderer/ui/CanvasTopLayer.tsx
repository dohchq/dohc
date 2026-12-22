import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { MODAL_CLASS, PortalOverlays } from "../Overlay";
import { onOverlayClose, onOverlayOpen } from "../overlayStack";

/**
 * Whether the canvas holding this subtree is the one on screen. A hidden warm
 * canvas keeps its editors mounted, so their popovers must stay away: the top
 * layer would draw them over the visible canvas, and pickers answer keys for
 * the whole window.
 */
export const CanvasVisible = createContext(true);

/**
 * Whether a dialog that `box` is not in is open. Every editor on a canvas asks
 * this at once, so it reads the browser's live list, which is searched once and
 * never out of date. It stops at the first such dialog: reading the list back
 * and forth would search the page again for each editor.
 */
function underDialog(box: Element): boolean {
  for (const modal of document.getElementsByClassName(MODAL_CLASS))
    if (!modal.contains(box)) return true;
  return false;
}

/**
 * Holds popovers that place themselves with `position: fixed` in window
 * coordinates, such as the editor's slash menu. On the canvas, the plane's
 * transform is the containing block for fixed descendants, so they would land
 * as far from their anchor as the widget is from the plane's corner. There,
 * they draw in the top layer, which takes no clicks of its own. A dialog the
 * editor is not in covers them, as it covers the editor, and they leave until
 * it closes so their keys don't answer for it. Elsewhere they draw in place.
 * Inside a hidden or inert box, such as a hidden warm canvas, they never show.
 */
export function CanvasTopLayer(props: { children: ReactNode }) {
  const onCanvas = useContext(PortalOverlays);
  const visible = useContext(CanvasVisible);
  const layer = useRef<HTMLDivElement | null>(null);
  const [covered, setCovered] = useState(false);
  useLayoutEffect(() => {
    const box = layer.current;
    if (!onCanvas || !box) return;
    const place = () => {
      const cover =
        !visible ||
        box.closest("[hidden], [inert]") !== null ||
        underDialog(box);
      box.togglePopover?.(!cover);
      setCovered(cover);
    };
    place();
    // A box around the editor can hide or go inert without a dialog, such as
    // the other widgets while one is expanded.
    const around = new MutationObserver(place);
    for (let node = box.parentElement; node; node = node.parentElement)
      around.observe(node, { attributeFilter: ["hidden", "inert"] });
    const stops = [onOverlayOpen(place), onOverlayClose(place)];
    return () => {
      around.disconnect();
      stops.forEach((stop) => stop());
    };
  }, [onCanvas, visible]);
  if (!onCanvas) return props.children;
  return (
    <div ref={layer} popover="manual" className="dohc-canvas-top-layer">
      {covered || !visible ? null : props.children}
    </div>
  );
}
