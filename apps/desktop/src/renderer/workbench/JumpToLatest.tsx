import { chatWords } from "@dohc/interface-words/notices";
import { ArrowDown } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessageRecord } from "../../ipc/bridgeContract";
import { PRESS } from "../ui/controls";
import { chatAuthorLabel } from "./chatMessages";

// Within this of its end, a conversation shows its newest message. LegendList
// keeps a list at its end within the same distance.
const AT_END_PX = 40;

const fromEnd = (node: HTMLElement) => node.scrollHeight - node.scrollTop - node.clientHeight;

// Over the composer while the reader is scrolled up. Its parent places it.
export function JumpToLatest(props: {
  testId: string;
  shown: boolean;
  arrivals: ReturnType<typeof useArrivals>;
  onJump: () => void;
}) {
  const { count, heard } = props.arrivals;
  const arrived = count > 0 ? `${count} ${count === 1 ? "new message" : "new messages"}` : "";
  return (
    <div className="relative h-0">
      <span role="status" aria-live="polite" className="sr-only">
        {/* Keyed so a second message from the same author is read too. */}
        {arrived ||
          (heard ? <span key={heard.id}>New message from {chatAuthorLabel(heard)}</span> : null)}
      </span>
      {props.shown ? (
        <button
          type="button"
          data-testid={props.testId}
          aria-label={arrived ? undefined : chatWords.jumpToLatest}
          title={chatWords.jumpToLatest}
          onClick={props.onJump}
          className={`dohc-popover dohc-pop-in absolute bottom-2 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full border border-line bg-panel px-2.5 py-1 text-[12px] font-medium transition-colors hover:bg-hover hover:text-ink active:bg-selected ${arrived ? "text-ink tabular-nums" : "text-muted"} ${PRESS}`}
        >
          <ArrowDown size={13} aria-hidden />
          {arrived || chatWords.latest}
        </button>
      ) : null}
    </div>
  );
}

// While the reader is scrolled up, how many messages arrived. At the end, the
// newest one someone else sent, for a screen reader to hear. Nothing for the
// first list after the key changes.
export function useArrivals(up: boolean, messages: readonly ChatMessageRecord[], resetKey: string) {
  const ids = messages.map((message) => message.id).join("\n");
  const from = () => (messages.length === 0 ? 0 : Math.min(...messages.map((m) => m.createdAtMs)));
  const [seen, setSeen] = useState(() => ({
    key: resetKey,
    ids,
    fromMs: from(),
    heard: null as ChatMessageRecord | null,
  }));
  const counting = up && seen.key === resetKey && seen.ids !== "";
  const arrived = () => {
    const had = new Set(seen.ids.split("\n"));
    return messages.filter((m) => !had.has(m.id) && m.createdAtMs >= seen.fromMs);
  };
  if (!counting && (seen.key !== resetKey || seen.ids !== ids)) {
    const heard =
      seen.key === resetKey && seen.ids !== ""
        ? arrived().findLast((m) => !(m.presentation.self && m.authorKind === "human"))
        : undefined;
    setSeen({ key: resetKey, ids, fromMs: from(), heard: heard ?? null });
  }
  return { count: counting ? arrived().length : 0, heard: seen.heard };
}

// Whether the reader has scrolled away from the newest message. Only a scroll
// takes them away: a list that grows at its end catches up on its own.
// `list` names the list showing, or is null while none does.
export function useScrolledUp(getNode: () => HTMLElement | null | undefined, list: string | null) {
  const [up, setUp] = useState(false);
  const get = useRef(getNode);
  get.current = getNode;
  useEffect(() => {
    setUp(false);
    if (list === null) return;
    let node: HTMLElement | null = null;
    let resized: ResizeObserver | null = null;
    const onScroll = () => node && setUp(fromEnd(node) > AT_END_PX);
    const onResize = () => node && fromEnd(node) <= AT_END_PX && setUp(false);
    // A list mounts its scroller after its first layout.
    const frame = requestAnimationFrame(() => {
      node = get.current() ?? null;
      if (!node) return;
      node.addEventListener("scroll", onScroll, { passive: true });
      // Tests' DOMs have no ResizeObserver.
      resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onResize);
      resized?.observe(node);
    });
    return () => {
      cancelAnimationFrame(frame);
      node?.removeEventListener("scroll", onScroll);
      resized?.disconnect();
    };
  }, [list]);
  return up;
}

// A conversation that isn't a list, such as a post and its replies. It opens
// at its newest message and stays there as messages arrive or settle, until
// the reader scrolls up. `hold` keeps it where a message link puts it.
export function EndScroller(props: {
  resetKey: string;
  hold: boolean;
  testId: string;
  messages: readonly ChatMessageRecord[];
  children: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const stuck = useRef(!props.hold);
  const hold = useRef(props.hold);
  hold.current = props.hold;
  const [up, setUp] = useState(false);
  const arrivals = useArrivals(up, props.messages, props.resetKey);
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    stuck.current = !hold.current;
    if (stuck.current) node.scrollTop = node.scrollHeight;
    setUp(!stuck.current && fromEnd(node) > AT_END_PX);
  }, [props.resetKey]);
  useLayoutEffect(() => {
    if (props.hold) stuck.current = false;
  }, [props.hold]);
  useEffect(() => {
    const node = scroller.current;
    if (!node || !content.current) return;
    const onScroll = () => {
      stuck.current = fromEnd(node) <= AT_END_PX;
      setUp(!stuck.current);
    };
    // Replies that load under a message link put the end further away with
    // no scroll.
    const onResize = () => {
      if (stuck.current) node.scrollTop = node.scrollHeight;
      else if (fromEnd(node) > AT_END_PX) setUp(true);
      else if (!hold.current) onScroll();
    };
    node.addEventListener("scroll", onScroll, { passive: true });
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onResize);
    resized?.observe(node);
    resized?.observe(content.current);
    return () => {
      node.removeEventListener("scroll", onScroll);
      resized?.disconnect();
    };
  }, []);
  return (
    <>
      <div ref={scroller} data-testid={props.testId} className="min-h-0 flex-1 overflow-y-auto">
        <div ref={content}>{props.children}</div>
      </div>
      <JumpToLatest
        testId={`${props.testId}-jump`}
        shown={up}
        arrivals={arrivals}
        onJump={() => {
          const node = scroller.current;
          if (!node) return;
          stuck.current = true;
          node.scrollTop = node.scrollHeight;
          setUp(false);
        }}
      />
    </>
  );
}
