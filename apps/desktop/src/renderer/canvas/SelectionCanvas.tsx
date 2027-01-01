import {
  ArrowUpRight,
  Columns2,
  Download,
  LayoutGrid,
  LockKeyhole,
  Maximize,
  MessageCirclePlus,
} from "lucide-react";
import { useLayoutEffect, useRef, type RefObject } from "react";
import { cleanStartPageUrl } from "./browserUrl";
import { enclosingBounds, footerRoom } from "./stageGeometry";
import type { CameraLink, Placement } from "./types";

// Room links point to the source, never a browser's address or a widget's contents.
export function roomLink({ source, reference, privateThread, decision }: Placement) {
  if (privateThread || decision) return;
  return source && source.kind !== "room" && source.kind !== "browser" ? reference : undefined;
}

// Follow the selection at screen size, even when the camera moves without a React render.
export function SelectionCanvas({
  onFit,
  onCompare,
  onCopy,
  onTidy,
  action,
  askAction,
  onAsk,
  selected,
  camera,
  ink,
  onCreate,
}: {
  onFit: () => void;
  onCompare?: () => void;
  onCopy?: () => void;
  onTidy?: (ids: readonly string[]) => void;
  action: RefObject<HTMLButtonElement | null>;
  askAction: RefObject<HTMLButtonElement | null>;
  onAsk?: (references: readonly string[]) => void;
  selected: readonly Placement[];
  camera: CameraLink;
  ink: boolean;
  onCreate?: (ids: readonly string[]) => void;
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
  const links = [...new Set(selected.map(roomLink).filter((link): link is string => !!link))];
  const omitted = [
    room && "Room history",
    selected.some((p) => p.source?.kind === "browser") && "web pages",
    threads && "private threads",
    comparisons && "comparisons",
    selected.some((p) => !p.source && !p.privateThread && !p.decision) && "unavailable widgets",
    ink && "ink",
  ]
    .filter(Boolean)
    .join(", ");
  const summary = `Draft with ${links.length} link${links.length === 1 ? "" : "s"}${omitted ? " · Skips " + omitted : ""}`;
  const askHelp =
    "Add links to your private Room draft, then mention an agent. Nothing is sent yet.";
  const help = [
    "Start with a fresh Room. Access stays the same.",
    linked && "Edits to linked work appear on both canvases.",
    addresses && "Only saved web addresses come along. Pages start paused.",
    included.some((p) => p.source?.kind === "app") && "Apps start paused for this session.",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="cv-selection cv-glass" ref={element} data-copy={onCopy ? "" : undefined}>
      {onAsk && links.length > 0 && (
        <button
          ref={askAction}
          className="cv-btn cv-ask-room"
          aria-label="Ask in Room"
          aria-description={summary + ". " + askHelp}
          aria-keyshortcuts={mac ? "Meta+Shift+Enter" : "Control+Shift+Enter"}
          title={askHelp + (mac ? " (⌘ ⇧ Enter)" : " (Ctrl+Shift+Enter)")}
          onClick={() => onAsk(links)}
        >
          <MessageCirclePlus size={16} />
          <span>
            Ask in Room<small>{summary}</small>
          </span>
        </button>
      )}
      {onCreate && useful ? (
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
      ) : onCreate ? (
        <span role="status">{details}</span>
      ) : null}
      {onAsk && !links.length && useful && omitted && (
        <span role="status">Room skips {omitted}.</span>
      )}
      <div className="cv-arrange">
        {onCopy && (
          <button
            className="cv-btn"
            onClick={onCopy}
            title="Review the selected files and save one offline HTML file"
          >
            <Download size={16} /> Save playable copy
          </button>
        )}
        {onCompare && (
          <button className="cv-btn" onClick={onCompare} title="Compare these two files">
            <Columns2 size={16} /> Compare
          </button>
        )}
        <button
          className="cv-btn"
          aria-label="Fit selection"
          title="Fit selection · Shift+2"
          aria-keyshortcuts="Shift+2"
          onClick={onFit}
        >
          <Maximize size={16} />
        </button>
        {onTidy && selected.length > 1 && (
          <button
            className="cv-btn"
            aria-label={`Tidy ${selected.length} widgets`}
            title="Line up the selected widgets without resizing them"
            onClick={() => onTidy(selected.map((p) => p.id))}
          >
            <LayoutGrid size={16} /> Tidy {selected.length}
          </button>
        )}
      </div>
    </div>
  );
}
