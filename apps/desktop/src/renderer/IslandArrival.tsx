import { useLayoutEffect, useRef, useState } from "react";
import poster from "./assets/workshop-island-poster.png";
import { islandView, WORLD } from "./islandView";

// Loaded as the window starts and held, so the cover's first frame already has the picture. An image nothing holds can
// leave the memory cache, and the cover would then show its sea alone while the file loads again.
const preloaded = new Image();
preloaded.src = poster;

// Play in the manager window opens its workspace in a new window, which takes the arrival once as it starts.
const ARRIVAL_KEY = "dohc.islandArrival";
export function passArrival(workspaceId: string): void {
  try {
    localStorage.setItem(ARRIVAL_KEY, workspaceId);
  } catch {
    // Without storage, the new window opens on the usual Preparing cover.
  }
}
export function takeArrival(): string | null {
  try {
    const workspaceId = localStorage.getItem(ARRIVAL_KEY);
    localStorage.removeItem(ARRIVAL_KEY);
    return workspaceId;
  } catch {
    return null;
  }
}

/**
 * Workshop Island's opening scene, placed where the game will draw it in the box `inset` from this one's corner.
 * `arrive` fades it in, already part-way in on its first frame; `leaving` fades it out, then calls `onLeft`.
 */
export function IslandArrival(props: {
  inset?: { left: number; top: number };
  arrive?: boolean;
  leaving?: boolean;
  onLeft?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<{ size: number; x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const element = box.current!;
    const measure = () => {
      const dpr = window.devicePixelRatio || 1;
      const { scale, left, top } = islandView(element.clientWidth, element.clientHeight, dpr);
      setView({ size: scale / dpr, x: (-left * scale) / dpr, y: (-top * scale) / dpr });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      aria-hidden
      data-testid="island-arrival"
      className={`dohc-island-sea pointer-events-none absolute inset-0 overflow-hidden ${props.leaving ? "dohc-island-leave" : ""}`}
      onAnimationEnd={(event) =>
        props.leaving && event.target === event.currentTarget && props.onLeft?.()
      }
    >
      <div
        ref={box}
        className="absolute bottom-0 right-0"
        style={{ left: props.inset?.left ?? 0, top: props.inset?.top ?? 0 }}
      >
        {view ? (
          <img
            src={poster}
            alt=""
            decoding="sync"
            className={`absolute left-0 top-0 max-w-none [image-rendering:pixelated] ${props.arrive ? "dohc-island-arrive" : ""}`}
            style={{
              width: WORLD.width * view.size,
              transform: `translate(${view.x}px, ${view.y}px)`,
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
