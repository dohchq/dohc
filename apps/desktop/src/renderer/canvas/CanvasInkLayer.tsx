import {
  ArrowUpRight,
  Check,
  Circle,
  Eraser,
  MessageCircle,
  PenLine,
  Redo2,
  Scan,
  Square,
  Type,
  Undo2,
  X,
} from "lucide-react";
import {
  useId,
  useRef,
  useMemo,
  useLayoutEffect,
  useSyncExternalStore,
  useState,
  type PointerEvent,
  type RefObject,
} from "react";
import { formatChatFileReferenceToken } from "@dohc/workspace-contracts/chat-mentions";
import type { Layout } from "../../canvasLayout";
import { drawingPalette } from "../tokens";
import { excalidrawAssetPath } from "../excalidrawFonts";
import { bridge } from "../bridge";
import { useEngineDoc } from "../collab/useEngineDoc";
import { generateAssetFilename } from "../editor/imagePaste";
import { appendDrawingDraft } from "./CanvasRoom";
import type { Bounds, CanvasContext, Placement, Point } from "./types";
import {
  bounds,
  createMark,
  inkPath,
  inkScene,
  intersects,
  liveInk,
  snap,
  type InkTool,
  type Mark,
} from "./canvasInk";
import { inkBounds, inkPathData, selectionImage } from "./inkGeometry";
import "./ink.css";

export type InkProps = {
  ctx: CanvasContext;
  active: boolean;
  close: () => void;
  cards: Layout["cards"];
};
type Props = InkProps & {
  placements: readonly Placement[];
  boundsRef: RefObject<Bounds | undefined>;
};
const tools = {
  Pen: PenLine,
  Arrow: ArrowUpRight,
  Rectangle: Square,
  Ellipse: Circle,
  Text: Type,
  Erase: Eraser,
  Select: Scan,
};
const { inks, fills } = drawingPalette;
const colors = Object.entries(inks);
const empty = () => () => {};
const safe = (color: string | undefined) =>
  color && /^#[a-f0-9]{6}$/i.test(color) ? color : undefined;

function Shape({ m }: { m: Mark }) {
  const uid = useId();
  const { x, y, width, height } = m.box;
  const d = inkPathData(m.type, m.box, m.points);
  const fill = safe(m.backgroundColor);
  const color = safe(m.strokeColor) ?? inks.Graphite;
  const radius = Math.min(height / 4, width / 4, 15);
  return (
    <g
      data-mark={m.id}
      data-ink={color}
      style={{ "--mark": color } as React.CSSProperties}
      transform={
        m.angle
          ? `rotate(${(m.angle * 180) / Math.PI} ${x + width / 2} ${y + height / 2})`
          : undefined
      }
      strokeDasharray={m.proposal || m.detached ? "6 6" : undefined}
    >
      {m.type === "text" ? (
        <text x={x} y={y + 20} fill="currentColor" stroke="none" className="cv-ink-label">
          {m.text?.split("\n").map((line, i) => (
            <tspan x={x} dy={i ? 25 : 0} key={i}>
              {line}
            </tspan>
          ))}
        </text>
      ) : (
        <>
          {fill && (
            <>
              <defs>
                <pattern
                  id={uid + "h"}
                  width="5"
                  height="5"
                  patternUnits="userSpaceOnUse"
                  patternTransform="rotate(34)"
                >
                  <rect width="2.6" height="5" fill={fill} />
                </pattern>
                <clipPath id={uid}>
                  <path d={d} />
                </clipPath>
              </defs>
              <path d={d} stroke="none" fill={fill} opacity={0.31} />
              <g clipPath={`url(#${uid})`}>
                <path
                  d={
                    d +
                    " " +
                    inkPathData(
                      m.type,
                      { x: x - radius * 0.55, y: y - radius * 0.55, width, height },
                      m.points,
                    )
                  }
                  fill={`url(#${uid}h)`}
                  stroke="none"
                  fillRule="evenodd"
                />
              </g>
            </>
          )}
          <path d={d} stroke="currentColor" />
          <path d={d} stroke="transparent" strokeWidth="14" className="cv-ink-hit" />
          {m.type === "arrow" && m.bind?.start && m.points[0] && (
            <circle cx={m.points[0].x} cy={m.points[0].y} r={5} fill="currentColor" />
          )}
        </>
      )}
    </g>
  );
}
const noScene = () => undefined;

export function CanvasInk(props: Props) {
  const { ctx, active, close, boundsRef, placements, cards } = props;
  const { folder, workspaceId } = ctx;
  useLayoutEffect(() => {
    if (typeof FontFace === "undefined") return;
    const url =
      excalidrawAssetPath(window.location.href) +
      "fonts/Excalifont/Excalifont-Regular-a88b72a24fb54c9f94e3b5fdaa7481c9.woff2";
    const face = new FontFace("CanvasHand", `url("${url}")`, { display: "swap" });
    document.fonts.add(face);
    return () => {
      document.fonts.delete(face);
    };
  }, []);
  const path = inkPath(folder);
  const engine = useEngineDoc({
    workspaceId,
    path,
    kind: "scene",
    enabled: true,
    reopenKey: ctx.versionEpoch,
  });
  const session = useMemo(() => engine.doc && liveInk(engine.doc, folder), [engine.doc, folder]);
  const scene = useSyncExternalStore(session?.subscribe ?? empty, session?.current ?? noScene);
  const marks = useMemo(
    () => inkScene(scene ?? [], placements, folder),
    [scene, placements, folder],
  );
  const writable = engine.engineMayEdit && session && engine.available;
  const [tool, setTool] = useState<InkTool>("Pen");
  const [color, setColor] = useState<string>(inks.Graphite);
  const [fill, setFill] = useState(0);
  const [label, setLabel] = useState<Point & { containerId?: string }>();
  const [selected, setSelected] = useState<Bounds>();
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Point[]>([]);
  const gesture = useRef<{ id: number; points: Point[] } | null>(null);
  const surface = useRef<SVGSVGElement>(null);
  const group = useRef<SVGGElement>(null);
  const request = useRef(0);
  useLayoutEffect(() => {
    boundsRef.current = inkBounds(marks.map((m) => m.box));
    return () => {
      boundsRef.current = undefined;
    };
  }, [boundsRef, marks]);
  useLayoutEffect(() => {
    gesture.current = null;
    setPreview([]);
    setSelected(undefined);
    setLabel(undefined);
    setBusy(false);
    if (active) surface.current?.closest<HTMLElement>(".cv-stage")?.focus({ preventScroll: true });
    return () => {
      request.current++;
    };
  }, [session, active]);
  const chosen = selected ? marks.filter((m) => intersects(selected, m.box)) : [];
  const proposals = (selected ? chosen : marks).filter((m) => m.proposal);
  const zoom = () => Math.abs(group.current?.getScreenCTM()?.a ?? 1);
  function attempt(action: () => void) {
    try {
      action();
    } catch (error) {
      ctx.report("Couldn’t change the drawing.", error);
    }
  }
  function undo(redo = false) {
    if (writable)
      attempt(() =>
        redo
          ? session.reverse(session.redo, session.undo)
          : session.reverse(session.undo, session.redo),
      );
  }
  useLayoutEffect(() => {
    if (!active) return;
    function key(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector('[aria-modal="true"]')
      )
        return;
      const target = event.target;
      if (
        !(target instanceof Element) ||
        !surface.current?.parentElement?.contains(target) ||
        target.closest("input,textarea,[contenteditable]")
      )
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (gesture.current) {
          gesture.current = null;
          setPreview([]);
        } else if (selected) setSelected(undefined);
        else close();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        undo(event.shiftKey);
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  function point(e: PointerEvent<SVGSVGElement>) {
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(
      group.current!.getScreenCTM()!.inverse(),
    );
    return { x: p.x, y: p.y };
  }
  function down(e: PointerEvent<SVGSVGElement>) {
    if (
      !active ||
      !writable ||
      e.button !== 0 ||
      gesture.current ||
      busy ||
      e.target instanceof HTMLInputElement
    )
      return;
    e.preventDefault();
    e.currentTarget.closest<HTMLElement>(".cv-stage")?.focus({ preventScroll: true });
    const at = point(e);
    setLabel(undefined);
    setSelected(undefined);
    const id = (e.target as Element).closest("[data-mark]")?.getAttribute("data-mark");
    const mark = marks.find((m) => m.id === id);
    if (tool === "Text") {
      const bind =
        mark &&
        !mark.proposal &&
        ["rectangle", "ellipse", "arrow"].includes(mark.type) &&
        !marks.some((m) => m.containerId === id);
      setLabel(bind ? { ...at, containerId: mark.id } : at);
      return;
    }
    if (tool === "Erase") {
      if (mark) attempt(() => session.erase([mark]));
      return;
    }
    gesture.current = { id: e.pointerId, points: [at] };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function track(e: PointerEvent<SVGSVGElement>) {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId || !writable) return;
    const at = point(e);
    const last = g.points.at(-1)!;
    if (
      tool === "Pen" &&
      Math.hypot(at.x - last.x, at.y - last.y) * zoom() < 1.5 &&
      e.type === "pointermove"
    )
      return;
    const points = tool === "Pen" ? [...g.points, at] : [g.points[0]!, at];
    if (e.type === "pointermove") {
      g.points = points;
      setPreview(points);
      return;
    }
    gesture.current = null;
    setPreview([]);
    const b = bounds(points[0]!, at);
    if (tool === "Select") {
      setSelected(b);
      return;
    }
    if (tool !== "Pen" && Math.hypot(b.width, b.height) * zoom() < 3) return;
    if (tool === "Pen" && points.length === 2 && b.width + b.height === 0) at.x += 0.1;
    attempt(() =>
      session.add(
        createMark(tool, points, color, placements, folder, 14 / zoom(), undefined, fills[fill]),
      ),
    );
  }
  function cancel() {
    gesture.current = null;
    setPreview([]);
  }
  async function ask() {
    if (!selected || !chosen.length || busy) return;
    const token = ++request.current;
    setBusy(true);
    try {
      const nearby = cards.filter(
        (c) =>
          c.reference !== "room" &&
          placements.some((p) => p.id === c.id && p.source) &&
          (intersects(selected, c.bounds) ||
            chosen.some((m) => m.bind?.start?.id === c.id || m.bind?.end?.id === c.id)),
      );
      const bytes = await selectionImage(chosen, nearby);
      if (request.current !== token) return;
      const relativePath =
        folder + "/" + generateAssetFilename("Selection.png", "image/png", bytes);
      await bridge().writeWorkspaceAsset({ workspaceId, relativePath, bytes });
      if (request.current !== token) return;
      const widgets = nearby.map(({ id, bounds, reference }, i) => ({
        number: i + 1,
        id,
        bounds,
        reference,
      }));
      const selection = chosen.map((m) => ({
        id: m.id,
        version: m.version,
        type: m.type,
        from: m.bind?.start?.id,
        to: m.bind?.end?.id,
      }));
      const file = (name: string) => formatChatFileReferenceToken({ path: name });
      appendDrawingDraft(
        ctx,
        [
          "What do you notice in this selection? " + file(relativePath),
          "To suggest a connection, add an arrow or text to " +
            file(path) +
            " using the drawing tools. Leave existing marks intact.",
          JSON.stringify({ widgets, selection }),
        ].join("\n"),
      );
      close();
    } catch (error) {
      if (request.current === token) ctx.report("Couldn’t prepare the drawing for Room.", error);
    } finally {
      if (request.current === token) setBusy(false);
    }
  }
  const box = preview.length ? bounds(preview[0]!, preview.at(-1)!) : undefined;
  const highlight = tool === "Select" && box ? box : selected;
  const near =
    tool === "Arrow" && preview.length ? snap(preview.at(-1)!, placements, 14 / zoom()) : undefined;
  const message = engine.opening
    ? "Opening drawing…"
    : !writable
      ? (engine.openRefusal ?? "Drawing unavailable")
      : (engine.saveError ?? ("reason" in engine.saveState ? engine.saveState.reason : null));
  return (
    <>
      <svg
        className="cv-ink-surface"
        ref={surface}
        data-tool={active && writable ? tool : undefined}
        aria-label="Canvas drawing"
        onPointerDown={down}
        onPointerMove={track}
        onPointerUp={track}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
      >
        <g
          ref={group}
          className="cv-ink-world"
          fill="none"
          strokeWidth={2.7}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {marks.map((m) => (
            <Shape key={m.id} m={m} />
          ))}
          {near &&
            placements
              .filter((p) => p.id === near.id)
              .map((p) => <rect key={p.id} {...p.bounds} rx={18} stroke="var(--cv-accent)" />)}
          {box && tool !== "Select" && (
            <path
              stroke="currentColor"
              data-ink={color}
              style={{ "--mark": color } as React.CSSProperties}
              d={inkPathData(tool.toLowerCase(), box, preview)}
            />
          )}
          {highlight && (
            <rect
              {...highlight}
              stroke="var(--cv-accent)"
              fill="var(--cv-accent)"
              fillOpacity={0.07}
              strokeWidth={1.4}
              strokeDasharray="5 4"
            />
          )}
          {active && label && (
            <foreignObject x={label.x} y={label.y} width={310} height={48}>
              <input
                className="cv-ink-input"
                aria-label="Drawing text"
                autoFocus
                placeholder="Write a label"
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setLabel(undefined);
                  }
                  if (e.key === "Enter" && writable) {
                    const text = e.currentTarget.value.trim();
                    if (text)
                      attempt(() =>
                        session.add(
                          createMark(
                            "Text",
                            [label],
                            color,
                            placements,
                            folder,
                            0,
                            text,
                            undefined,
                            label.containerId,
                          ),
                        ),
                      );
                    setLabel(undefined);
                  }
                }}
              />
            </foreignObject>
          )}
        </g>
      </svg>
      {(active || (!engine.opening && message) || proposals.length > 0) && (
        <div className="cv-ink-tools cv-glass" role="group" aria-label="Drawing tools">
          {message && <span role="status">{message}</span>}
          {active && writable && (
            <>
              {(Object.keys(tools) as InkTool[]).map((name) => {
                const Icon = tools[name];
                return (
                  <button
                    key={name}
                    className="cv-icon"
                    title={name}
                    aria-label={name}
                    aria-pressed={tool === name}
                    onClick={() => {
                      cancel();
                      setLabel(undefined);
                      setSelected(undefined);
                      setTool(name);
                    }}
                  >
                    <Icon size={17} />
                  </button>
                );
              })}
              <span className="cv-ink-rule" />
              {colors.map(([name, value]) => (
                <button
                  key={name}
                  className="cv-icon cv-ink-color"
                  aria-label={name}
                  title={name}
                  aria-pressed={color === value}
                  onClick={() => setColor(value)}
                >
                  <i data-ink={value} style={{ "--mark": value } as React.CSSProperties} />
                </button>
              ))}
              {(tool === "Rectangle" || tool === "Ellipse") && (
                <button className="cv-btn" onClick={() => setFill((fill + 1) % fills.length)}>
                  {["No fill", "Mint fill", "Gold fill"][fill]}
                </button>
              )}
              <span className="cv-ink-rule" />
              <button
                className="cv-icon"
                title="Undo drawing"
                aria-label="Undo drawing"
                disabled={!session.undo.length}
                onClick={() => undo()}
              >
                <Undo2 size={17} />
              </button>
              <button
                className="cv-icon"
                title="Redo drawing"
                aria-label="Redo drawing"
                disabled={!session.redo.length}
                onClick={() => undo(true)}
              >
                <Redo2 size={17} />
              </button>
              {tool === "Select" && (
                <button
                  className="cv-btn"
                  disabled={!chosen.length || busy}
                  title="Add a picture of the selected marks and widget outlines to a Room draft"
                  onClick={() => void ask()}
                >
                  <MessageCircle size={15} />
                  {busy ? "Preparing…" : "Ask in Room"}
                </button>
              )}
            </>
          )}
          {writable && proposals.length > 0 && (
            <>
              <span>Suggested marks</span>
              <button
                className="cv-btn"
                onClick={() => attempt(() => session.keep(proposals, placements))}
              >
                Keep
              </button>
              <button className="cv-btn" onClick={() => attempt(() => session.erase(proposals))}>
                Dismiss
              </button>
            </>
          )}
          {active && (
            <button
              className="cv-icon"
              title="Done drawing"
              aria-label="Done drawing"
              onClick={close}
            >
              {writable ? <Check size={18} /> : <X size={17} />}
            </button>
          )}
        </div>
      )}
    </>
  );
}
