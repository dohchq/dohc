import { ArrowUpRight, LockKeyhole } from "lucide-react";
import { useLayoutEffect, useRef, type RefObject } from "react";
import { cleanStartPageUrl } from "./browserUrl";
import { enclosingBounds, footerRoom } from "./stageGeometry";
import type { CameraLink, Placement } from "./types";

// Follow the selection at screen size, even when the camera moves without a React render.
export function SelectionCanvas({
  action,
  selected,
  camera,
  ink,
  onCreate,
}: {
  action: RefObject<HTMLButtonElement | null>;
  selected: readonly Placement[];
  camera: CameraLink;
  ink: boolean;
  onCreate(ids: readonly string[]): void;
}) {
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = element.current!;
    const stage = panel.parentElement!;
    const box = enclosingBounds(selected.map((p) => p.bounds));
    let area: DOMRect;
    let size: DOMRect;
    const follow = () => {
      const { x, y, zoom } = camera.get();
      const middle = x + (box.x + box.width / 2) * zoom;
      const above = y + box.y * zoom - 14 - size.height;
      // Leave the next card's grip free when the selection is against the top edge.
      const inside = y + (box.y + box.height) * zoom - size.height - 14;
      const floor = area.height - footerRoom(area.width) - size.height - 6;
      const top = above >= 72 ? above : inside;
      const left = Math.max(12, Math.min(middle - size.width / 2, area.width - size.width - 12));
      panel.style.translate = `${Math.round(left)}px ${Math.round(Math.max(72, Math.min(top, floor)))}px`;
    };
    const measure = () => {
      area = stage.getBoundingClientRect();
      size = panel.getBoundingClientRect();
      follow();
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(stage);
    observer?.observe(panel);
    const stop = camera.subscribe(follow);
    return () => {
      stop();
      observer?.disconnect();
    };
  }, [camera, selected]);

  const included = selected.filter(
    ({ source, privateThread }) =>
      !privateThread && source && (source.kind !== "browser" || cleanStartPageUrl(source.url)),
  );
  const addresses = included.filter((p) => p.source?.kind === "browser").length;
  const room = included.some((p) => p.source?.kind === "room");
  const linked = included.length - addresses - Number(room);
  const threads = selected.filter((p) => p.privateThread).length;
  const comparisons = selected.filter((p) => p.decision).length;
  const unavailable = selected.length - included.length - threads - comparisons;
  const useful = linked + addresses > 0;
  const details = [
    linked && `${linked} linked widget${linked === 1 ? "" : "s"}`,
    addresses && `${addresses} saved address${addresses === 1 ? "" : "es"}`,
    room && (useful ? "Fresh Room" : "Room history stays here"),
    threads && "Private threads stay here",
    comparisons && "Comparisons stay here",
    unavailable && `${unavailable} unavailable`,
    ink && "Ink stays here",
  ]
    .filter(Boolean)
    .join(" · ");
  const mac = window.dohcDesktop?.platform === "darwin";
  const help = [
    "Start with a fresh Room. Access stays the same.",
    linked && "Edits to linked work appear on both canvases.",
    addresses && "Only saved web addresses come along. Pages start paused.",
    included.some((p) => p.source?.kind === "app") && "Apps start paused for this session.",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="cv-selection cv-glass" ref={element}>
      {useful ? (
        <button
          ref={action}
          className="cv-btn"
          aria-label="New private canvas"
          aria-description={details + ". " + help}
          aria-keyshortcuts={mac ? "Meta+Enter" : "Control+Enter"}
          title={help + (mac ? " (⌘ Enter)" : " (Ctrl+Enter)")}
          onClick={() => onCreate(included.map((p) => p.id))}
        >
          <LockKeyhole size={16} />
          <span>
            New private canvas<small>{details}</small>
          </span>
          <ArrowUpRight size={16} />
        </button>
      ) : (
        <span role="status">{details}</span>
      )}
    </div>
  );
}
