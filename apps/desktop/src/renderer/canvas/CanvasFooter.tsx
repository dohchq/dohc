import {
  AppWindow,
  CalendarDays,
  Check,
  ChevronDown,
  Eye,
  FileUp,
  MessageCircle,
  Plus,
  Pin,
  ScanEye,
  FileText,
  Globe,
  SquareKanban,
  Table2,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithRef,
  type ReactNode,
} from "react";
import { isPathTaken, isUnanswered } from "../../ipc/errorWords";
import { nextPagePath, pageFileStem } from "../workbench/new-file-name";
import { bridge } from "../bridge";
import { openVersionOf } from "../documentVersionKey";
import { refuse } from "../reducedMotion";
import { isContextMenuKey } from "../ui/keys";
import { Menu, type MenuEntry } from "../ui/Menu";
import { registerMenuCloser } from "../ui/useDismiss";
import { clipboardBitmap, importCanvasFiles } from "./canvasImport";
import type { QuestionControls } from "./needsYou/NeedsYou";
import type { createAgentWatch } from "./agentWatch";
import type { SeenCanvas } from "./seen";
import { useTabDrag } from "./tabDrag";
import { holdTypeAhead, refuseTypeAhead, renameTypeAhead } from "./typeAhead";
import { pageTitle, quoteExcerpt } from "./browserUrl";
import { literal, paperText } from "./paperText";
import type { CanvasContext, Point, TypeAheadHold } from "./types";
import { CanvasPicture } from "./CanvasBackground";

type Activity = {
  watch: ReturnType<typeof createAgentWatch> | undefined;
  canvas: string;
  room: string;
  unread: boolean;
  seen: SeenCanvas | undefined;
};

const quiet = () => () => {};
const unchanged = () => false;

function useActivity(activity: Activity | undefined) {
  const doing = useSyncExternalStore(activity?.watch?.subscribe ?? quiet, () => {
    const state = activity?.watch?.doing(activity.canvas, activity.room);
    return state?.waiting ? "waiting" : state?.working ? "working" : undefined;
  });
  const changed = useSyncExternalStore(
    activity?.seen?.onChange ?? quiet,
    activity?.seen?.changed ?? unchanged,
  );
  const words = [
    doing === "waiting" ? "Agent waiting" : doing === "working" ? "Agent working" : "",
    activity?.unread ? "Unread in Room" : changed ? "Changed widgets" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return { words, mark: doing ?? (words ? "changed" : undefined) };
}

export function CanvasActivity({ activity }: { activity: Activity | undefined }) {
  const { words } = useActivity(activity);
  return words ? <small>{words}</small> : null;
}

// Keep the tab name stable for keyboard navigation. Descriptions carry the
// extra context, and a status change never changes the size of a drag target.
function CanvasTab({
  activity,
  ...button
}: ComponentPropsWithRef<"button"> & { activity: Activity | undefined }) {
  const { words, mark } = useActivity(activity);
  return (
    <button
      {...button}
      data-activity={mark}
      title={words ? button.title + " · " + words : button.title}
      aria-description={[words, button["aria-description"]].filter(Boolean).join(". ") || undefined}
    />
  );
}

export const palette = ["Paper", "Mint", "Dusk", "Lakeside"] as const;
type Style = (typeof palette)[number];
export type QuickSection = "Apps" | "Table" | "Board" | "Calendar" | "Browser";

export function CanvasStyle({
  current,
  change,
  custom,
}: {
  current: Style | "Custom";
  change: (style: Style | "Custom") => void;
  // The canvas's own background, when it has one: its picture's URL, if any.
  custom?: { picture?: string };
}) {
  return (
    <div className="cv-palette">
      {custom && (
        <button
          data-paper="Custom"
          aria-pressed={current === "Custom"}
          onClick={() => change("Custom")}
        >
          <span>{custom.picture && <CanvasPicture url={custom.picture} />}</span>
          Custom
          {current === "Custom" && <Check size={15} />}
        </button>
      )}
      {palette.map((style) => (
        <button
          key={style}
          data-paper={style}
          aria-pressed={style === current}
          onClick={() => change(style)}
        >
          <span />
          {style}
          {style === current && <Check size={15} />}
        </button>
      ))}
    </div>
  );
}

// A mouse wheel only scrolls vertically, so let it move a long row of tabs. React wheel
// handlers are passive and can't stop the page scrolling too.
function scrollTabsWithWheel(nav: HTMLElement | null) {
  if (!nav) return;
  const wheel = (event: WheelEvent) => {
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || nav.scrollWidth <= nav.clientWidth)
      return;
    event.preventDefault();
    nav.scrollLeft += event.deltaY;
  };
  nav.addEventListener("wheel", wheel, { passive: false });
  // A narrower window keeps the row's scroll, which can leave the current tab out of view.
  const resized = new ResizeObserver(() => {
    const strip = nav.parentElement;
    if (strip?.matches(":hover") || strip?.querySelector(':focus-visible,[aria-expanded="true"]'))
      return;
    nav.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  resized.observe(nav);
  return () => {
    nav.removeEventListener("wheel", wheel);
    resized.disconnect();
  };
}

// Keep the Undo notice tied to the placement that took this note's typing.
// Two copies of the same words can finish in either order.
export const passageHolds = new WeakSet<TypeAheadHold>();

// The note opens ready to type. What is typed while it is created and loads
// lands in it (focusCreatedFile in CanvasShell).
export async function createMarkdown(
  ctx: CanvasContext,
  options: {
    title?: string;
    initialText?: string;
    at?: Point;
    firstLetter?: string;
    passage?: AbortSignal;
  } = {},
) {
  const used = new Set(
    [...ctx.files.map((f) => f.path), ...ctx.folders].map((path) => path.toLowerCase()),
  );
  const nextPath = () =>
    nextPagePath(ctx.folder, options.title ?? "Untitled", used, bridge().platform);
  let path = nextPath();
  const { workspaceId } = ctx;
  const hold = holdTypeAhead(
    { workspaceId, versionId: openVersionOf(workspaceId), path },
    !options.initialText,
  );
  if (options.passage) passageHolds.add(hold);
  // The key which requested the note arrived before the hold was listening.
  if (options.firstLetter) hold.text = options.firstLetter;
  for (;;) {
    try {
      const file = await bridge().createWorkspaceFile({
        workspaceId: ctx.workspaceId,
        ...(options.passage && { expectedVersionId: "main" }),
        relativePath: path,
        initialText: options.initialText ?? "",
        exclusive: true,
      });
      if (options.passage?.aborted) return hold.end();
      ctx.refresh();
      ctx.open({ kind: "file", path: file.path }, options.at, "edit", hold);
      return;
    } catch (cause) {
      if (options.passage?.aborted) return hold.end();
      if (isPathTaken(cause)) {
        used.add(path.toLowerCase());
        path = nextPath();
        renameTypeAhead(hold, path);
        continue;
      }
      refuseTypeAhead(hold);
      ctx.refresh();
      if (!isUnanswered(cause)) ctx.refuseAdd();
      ctx.report(
        "Couldn’t create a note.",
        cause,
        options.passage
          ? null
          : () => void createMarkdown(ctx, { ...options, firstLetter: undefined }),
      );
      return;
    }
  }
}

export function looksLikeCells(text: string, files: File[], spreadsheet: boolean) {
  const body = text.replace(/(?:\r\n?|\n)$/, "");
  // Without a spreadsheet hint, leave ordinary lines and tab-indented notes alone.
  if (spreadsheet) {
    if (!/[\t\r\n]/.test(body)) return false;
  } else {
    const first = body.indexOf("\t");
    const nextLine = body.indexOf("\n", first);
    if (first < 0 || nextLine < 0 || !body.includes("\t", nextLine) || !/^[^\t\r\n]+\t/m.test(body))
      return false;
  }
  // Excel may include a bitmap of the range. A file from disk always wins.
  return !files.length || clipboardBitmap(files);
}

export function pasteOnCanvas(ctx: CanvasContext, text: string, files: File[]) {
  if (files.length) return importCanvasFiles(ctx, files);
  return createMarkdown(ctx, { initialText: paperText(text) });
}

/** A note beside a web page with its title, address and what was selected on it. */
export function clipBrowserToNote(
  ctx: CanvasContext,
  clip: { url: string; title?: string; selectionText?: string; at?: Point },
) {
  const title = pageTitle(clip.title) || new URL(clip.url).host;
  const quote = quoteExcerpt(clip.selectionText).replace(
    /^> (.*)$/gm,
    (_, line: string) => `> ${literal(line)}`,
  );
  // At most 180 bytes, whole characters, so the folder still fits in a path.
  const encoder = new TextEncoder();
  let bytes = 0;
  const name = Array.from(title.replace(/#/g, " "))
    .filter((char) => (bytes += encoder.encode(char).length) <= 180)
    .join("");
  return createMarkdown(ctx, {
    title: pageFileStem(name, bridge().platform),
    initialText: `# ${literal(title)}\n\nSource: <${clip.url}>\n` + (quote ? `\n${quote}\n` : ""),
    at: clip.at,
  });
}

export function CanvasFooter({
  ctx,
  id,
  tabs,
  picker,
  createLabel,
  moveCanvas,
  select,
  create,
  creating,
  add,
  children,
  expanded,
  focusMode,
  toggleFocus,
  needsYou,
}: {
  focusMode: boolean;
  toggleFocus: () => void;
  ctx: CanvasContext;
  id: string;
  expanded: boolean;
  picker: ReactNode;
  needsYou?: QuestionControls;
  createLabel: string;
  tabs: {
    id: string;
    title: string;
    style?: Style | "Custom";
    activity?: Activity | undefined;
    pinned: boolean;
    actions: () => MenuEntry[];
  }[];
  moveCanvas: (from: string, to: string) => void;
  select: (id: string) => void;
  create: () => void;
  creating: boolean;
  add: (section?: QuickSection) => void;
  children: ReactNode;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const currentIndex = tabs.findIndex((tab) => tab.id === id);
  const plus = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  // Quick add with keyboard focus in it is an open menu ⌘W closes. Shown on
  // hover alone, it is not.
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!open || !focused) return;
    return registerMenuCloser(() => {
      plus.current?.focus();
      setOpen(false);
    });
  }, [open, focused]);
  const [menu, setMenu] = useState<{
    id: string;
    at: { x: number; y: number };
    keyboard: boolean;
  }>();
  const target = menu && tabs.find((tab) => tab.id === menu.id);
  if (menu && !target) setMenu(undefined);
  const drag = useTabDrag(tabs.map((tab) => tab.id + tab.pinned).join(), moveCanvas);
  useLayoutEffect(() => {
    current.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    setOpen(false);
    setMenu(undefined);
  }, [id, currentIndex, ctx.title, tabs.length, focusMode]);
  const moved = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    moved.current?.focus();
    moved.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    moved.current = null;
  }, [tabs]);
  const actions = [
    { label: "Note", icon: FileText, run: () => void createMarkdown(ctx) },
    { label: "Room", icon: MessageCircle, run: () => ctx.open({ kind: "room" }) },
    { label: "Apps", icon: AppWindow, run: () => add("Apps") },
    { label: "Table", icon: Table2, run: () => add("Table") },
    { label: "Board", icon: SquareKanban, run: () => add("Board") },
    { label: "Calendar", icon: CalendarDays, run: () => add("Calendar") },
    { label: "Browser", icon: Globe, run: () => add("Browser") },
    { label: "Import files", icon: FileUp, run: () => void importCanvasFiles(ctx) },
  ];
  function revealCurrent(focus: Node | null) {
    if (!focusMode || !strip.current) return;
    if (menu || strip.current.querySelector('[aria-expanded="true"]')) return;
    if (
      focus instanceof Element &&
      focus !== current.current &&
      strip.current.contains(focus) &&
      focus.matches(":focus-visible")
    )
      return;
    current.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  const expandedControl = useRef(false);
  useLayoutEffect(() => {
    const isExpanded = !!menu || !!strip.current?.querySelector('[aria-expanded="true"]');
    const wasExpanded = expandedControl.current;
    expandedControl.current = isExpanded;
    if (!wasExpanded || isExpanded) return;
    let cancelled = false;
    // Run after useFocusReturn restores focus when a menu or popover unmounts.
    queueMicrotask(() => {
      if (!cancelled && !strip.current?.matches(":hover")) revealCurrent(document.activeElement);
    });
    return () => {
      cancelled = true;
    };
  });
  return (
    <footer className="cv-footer">
      <div
        ref={strip}
        className="cv-strip"
        onPointerLeave={() => revealCurrent(document.activeElement)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget) && !e.currentTarget.matches(":hover"))
            revealCurrent(e.relatedTarget);
        }}
      >
        {picker}
        {needsYou?.badge()}
        <nav className="cv-tabs" aria-label="Open canvases" ref={scrollTabsWithWheel}>
          {tabs.map((tab, index) => {
            const movable =
              tabs[index - 1]?.pinned === tab.pinned || tabs[index + 1]?.pinned === tab.pinned;
            return (
              <div className="cv-tab-slot" key={tab.id} data-cv-slot={tab.id}>
                <CanvasTab
                  activity={tab.id === id ? undefined : tab.activity}
                  data-cv-tab={tab.id}
                  ref={tab.id === id ? current : undefined}
                  aria-current={tab.id === id ? "page" : undefined}
                  className="cv-btn"
                  title={tab.title}
                  aria-description={
                    movable ? "Drag or press Alt plus Left or Right Arrow to move." : undefined
                  }
                  onPointerDown={(event) =>
                    drag.press(
                      event,
                      [...event.currentTarget.closest("nav")!.children].filter(
                        (_, i) => tabs[i]?.pinned === tab.pinned,
                      ) as HTMLElement[],
                    )
                  }
                  onPointerMove={drag.track}
                  onPointerUp={drag.track}
                  onPointerCancel={drag.track}
                  onLostPointerCapture={drag.track}
                  aria-haspopup="menu"
                  aria-expanded={target?.id === tab.id}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    drag.cancel();
                    event.currentTarget.focus({ preventScroll: true });
                    setMenu({
                      id: tab.id,
                      at: { x: event.clientX, y: event.clientY },
                      keyboard: false,
                    });
                  }}
                  onKeyDown={(event) => {
                    if (isContextMenuKey(event)) {
                      event.preventDefault();
                      drag.cancel();
                      const box = event.currentTarget.getBoundingClientRect();
                      setMenu({ id: tab.id, at: { x: box.left, y: box.top }, keyboard: true });
                      return;
                    }
                    if (!event.altKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight"))
                      return;
                    event.preventDefault();
                    const next = tabs[index + (event.key === "ArrowLeft" ? -1 : 1)];
                    if (next?.pinned !== tab.pinned) {
                      if (!event.repeat) refuse(event.currentTarget);
                      return;
                    }
                    moved.current = event.currentTarget;
                    moveCanvas(tab.id, next.id);
                  }}
                  onClick={(event) => {
                    if (drag.dragged(event)) return;
                    if (expanded || tab.id !== id) select(tab.id);
                  }}
                  onDoubleClick={(event) => {
                    if (drag.dragged(event)) return;
                    for (const entry of tab.actions())
                      if (typeof entry === "object" && "onSelect" in entry && entry.id === "rename")
                        entry.onSelect();
                  }}
                >
                  <i aria-hidden data-swatch={tab.style} />
                  <span>{tab.title}</span>
                  {tab.pinned && <Pin size={12} aria-hidden />}
                  {focusMode && tab.id === id && <ChevronDown className="cv-more-tabs" size={13} />}
                </CanvasTab>
                {needsYou?.badge({ id: tab.id, title: tab.title })}
              </div>
            );
          })}
        </nav>
        {menu && target && (
          <Menu
            key={target.id}
            label={target.title}
            open
            topLayer
            width={245}
            at={menu.at}
            fromKeyboard={menu.keyboard}
            onOpenChange={() => setMenu(undefined)}
            items={target.actions()}
          />
        )}
        <button
          className="cv-icon cv-new"
          aria-label={createLabel}
          disabled={creating}
          title={createLabel}
          onClick={create}
        >
          <Plus size={16} />
        </button>
      </div>
      {needsYou?.panel}
      <div className="cv-actions">
        <nav className="cv-dock" aria-label="Canvas tools">
          <div className="cv-zoom">
            {expanded ? (
              <button className="cv-btn" onClick={() => select(id)}>
                Back to canvas
              </button>
            ) : (
              children
            )}
          </div>
          <button
            className="cv-icon cv-focus-toggle"
            aria-label="Focus mode"
            aria-pressed={focusMode}
            title={focusMode ? "Exit focus mode (Esc)" : "Focus mode"}
            onClick={toggleFocus}
          >
            {focusMode ? <Eye size={17} /> : <ScanEye size={17} />}
          </button>
        </nav>
        <div
          className="cv-launch"
          onPointerEnter={(e) => {
            if (e.pointerType === "mouse") setOpen(true);
          }}
          onPointerLeave={(e) => {
            if (!e.currentTarget.contains(document.activeElement)) setOpen(false);
          }}
          onFocus={() => setFocused(true)}
          onBlur={(e) => {
            if (e.currentTarget.contains(e.relatedTarget)) return;
            setFocused(false);
            setOpen(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && open) {
              e.preventDefault();
              plus.current?.focus();
              setOpen(false);
            }
          }}
        >
          <button
            ref={plus}
            className="cv-add-button"
            aria-label="Add"
            title="Add to canvas"
            onKeyUp={(e) => {
              if (e.key === "Tab") setOpen(true);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setOpen(true);
              }
            }}
            onClick={() => {
              setOpen(false);
              add();
            }}
          >
            <Plus size={23} />
          </button>
          {open && (
            <div
              className="cv-quick"
              role="group"
              aria-label="Quick add"
              popover="manual"
              ref={(node) => {
                if (node?.showPopover && node.isConnected && !node.matches(":popover-open"))
                  node.showPopover();
              }}
            >
              {actions.map(({ label, icon: Icon, run }) => (
                <button
                  key={label}
                  className="cv-row"
                  onClick={() => {
                    setOpen(false);
                    run();
                  }}
                >
                  <Icon size={16} />
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </footer>
  );
}
