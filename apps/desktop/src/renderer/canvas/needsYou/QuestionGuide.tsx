import { noticesWords } from "@dohc/interface-words/notices";
import { ArrowRight } from "lucide-react";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { popMark } from "../../reducedMotion";
import { viewport } from "../stageGeometry";
import type { CameraLink, Placement } from "../types";
import { chatQuestionId, type NeedsYouStack, type WaitingQuestion } from "./needsYouStack";
import { direction, sides, type Side } from "./questionDirections";
import "./questionGuide.css";

export type Visit = (questions: readonly WaitingQuestion[]) => void;
type Destination = { placement: Placement; name: string; questions: WaitingQuestion[] };
type Guide = { targets: Map<string, Destination>; visit: Visit; focus?: WaitingQuestion };
const Questions = createContext<Guide | null>(null);
const ignore = () => () => {};

export function QuestionGuide(props: {
  stack: NeedsYouStack;
  visible: boolean;
  canvas: string;
  channel: string;
  placements: readonly Placement[];
  visit: Visit;
  focus?: WaitingQuestion;
  children: ReactNode;
}) {
  const { stack, visible, canvas, channel, placements, visit, focus } = props;
  const pending = useSyncExternalStore(visible ? stack.subscribe : ignore, () =>
    visible ? stack.view().pending : null,
  );
  const guide = useMemo(() => {
    if (!pending?.length) return null;
    const targets = new Map<string, Destination>();
    const room = placements.find((p) => p.source?.kind === "room");
    const widgets = new Map(placements.filter((p) => p.privateThread).map((p) => [p.id, p]));
    const comparisons = new Map<string, Placement>();
    for (const p of placements)
      if (p.decision) {
        const key = chatQuestionId(p.decision.threadId, p.decision.messageId);
        if (!comparisons.has(key)) comparisons.set(key, p);
      }
    for (const question of pending) {
      const source = question.kind === "thread" ? question.source : null;
      const placement =
        source?.from === "widget"
          ? source.canvasId === canvas
            ? widgets.get("thread:" + source.linkId)
            : undefined
          : (question.kind === "chat" ? question.channelId : source?.channelId) === channel
            ? question.kind === "chat" && !question.post
              ? (comparisons.get(question.id) ?? room)
              : room
            : undefined;
      if (!placement) continue;
      const target = targets.get(placement.id);
      if (target) target.questions.push(question);
      else
        targets.set(placement.id, {
          placement,
          name: placement.decision
            ? "Comparison"
            : question.kind === "thread" && placement.privateThread
              ? question.title
              : "Room",
          questions: [question],
        });
    }
    return targets.size ? { targets, visit, focus } : null;
  }, [pending, canvas, channel, placements, visit, focus]);
  return <Questions value={guide}>{props.children}</Questions>;
}

export function QuestionPin({ id }: { id: string }) {
  const guide = useContext(Questions);
  const target = guide?.targets.get(id);
  const ref = useRef<HTMLButtonElement>(null);
  const focus = guide?.focus;
  const here = target?.questions.some((q) => q.id === focus?.id);
  useLayoutEffect(() => {
    if (!here || !ref.current) return;
    const dot = ref.current.querySelector("b");
    if (dot) popMark(dot);
  }, [focus, here]);
  if (!target || !guide) return null;
  const n = target.questions.length;
  const label = target.name + " · " + noticesWords.questionsNeedYou(n, false);
  return (
    <button
      ref={ref}
      type="button"
      className="cv-question-pin"
      title={label}
      aria-label={label}
      onClick={() => guide.visit(target.questions)}
    >
      <b>{n > 1 ? (n > 99 ? "99+" : n) : "?"}</b>
    </button>
  );
}

// One arrow on each occupied edge, aimed at that side's longest-waiting
// widget. Nothing in a widget has to render as the camera moves.
export function QuestionEdges({ camera, tabs }: { camera: CameraLink; tabs?: boolean }) {
  const guide = useContext(Questions);
  const root = useRef<HTMLDivElement>(null);
  const groups = useRef(new Map<Side, Destination[]>());
  useLayoutEffect(() => {
    const node = root.current;
    if (!node || !guide) return;
    const buttons = node.querySelectorAll("button");
    let area = viewport({ width: node.clientWidth, height: node.clientHeight }, tabs);
    const place = () => {
      const c = camera.get();
      const bySide = groups.current;
      bySide.clear();
      for (const target of guide.targets.values()) {
        const point = direction(target.placement.bounds, c, area);
        if (!point) continue;
        const { side, x, y, angle } = point;
        const group = bySide.get(side);
        if (group) {
          group.push(target);
          continue;
        }
        bySide.set(side, [target]);
        const button = buttons[sides.indexOf(side)]!;
        button.style.transform = "translate(" + Math.round(x) + "px," + Math.round(y) + "px)";
        button.style.setProperty("--aim", angle + "rad");
      }
      sides.forEach((side, i) => {
        const button = buttons[i]!;
        const group = bySide.get(side);
        if (button.hidden === !!group) button.hidden = !group;
        if (!group) return;
        const n = group.reduce((count, t) => count + t.questions.length, 0);
        const label =
          "Go to " +
          group[0]!.name +
          " · " +
          side +
          " · " +
          noticesWords.questionsNeedYou(n, false);
        if (button.title !== label) {
          button.title = label;
          button.setAttribute("aria-label", label);
          button.querySelector("b")!.textContent = n > 1 ? (n > 99 ? "99+" : String(n)) : "";
        }
      });
    };
    place();
    const observer = new ResizeObserver(([entry]) => {
      if (entry) area = viewport(entry.contentRect, tabs);
      place();
    });
    observer.observe(node);
    const stop = camera.subscribe(place);
    return () => {
      observer.disconnect();
      stop();
    };
  }, [guide, camera, tabs]);
  if (!guide) return null;
  return (
    <div className="cv-question-edges" ref={root}>
      {sides.map((side) => (
        <button
          key={side}
          type="button"
          hidden
          data-side={side}
          onClick={() => {
            const target = groups.current.get(side)?.[0];
            if (target) guide.visit(target.questions);
          }}
        >
          <span>
            <ArrowRight size={18} strokeWidth={2.5} aria-hidden />
            <b />
          </span>
        </button>
      ))}
    </div>
  );
}
