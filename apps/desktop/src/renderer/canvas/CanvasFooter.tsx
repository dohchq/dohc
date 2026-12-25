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
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isPathTaken, isUnanswered } from "../../ipc/errorWords";
import { nextPagePath, pageFileStem } from "../workbench/new-file-name";
import { bridge } from "../bridge";
import { captureOrphanedDraft } from "../orphanedDrafts";
import { basenameOf } from "../path";
import {
  notifyPendingEditorDraftSettled,
  registerPendingEditorDraft,
} from "../pendingEditorDrafts";
import { refuse } from "../reducedMotion";
import { isContextMenuKey } from "../ui/keys";
import { Menu, type MenuEntry } from "../ui/Menu";
import { registerMenuCloser } from "../ui/useDismiss";
import { importCanvasFiles } from "./canvasImport";
import { addToNote, type NoteFile } from "./canvasStore";
import { useTabDrag } from "./tabDrag";
import { holdTypeAhead, keepTypeAhead, type TypeAheadHold } from "./typeAhead";
import { pageTitle, quoteExcerpt } from "./browserUrl";
import type { CanvasContext, Point } from "./types";
import { CanvasPicture } from "./CanvasBackground";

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

// The note opens ready to type. What is typed while it is created and loads
// lands in it (focusCreatedFile in CanvasShell).
export async function createMarkdown(
  ctx: CanvasContext,
  options: {
    title?: string;
    initialText?: string;
    at?: Point;
    caret?: TypeAheadHold["caret"];
  } = {},
) {
  const hold = holdTypeAhead();
  hold.caret = options.caret ?? "start";
  const used = new Set(
    [...ctx.files.map((f) => f.path), ...ctx.folders].map((path) => path.toLowerCase()),
  );
  for (;;) {
    const path = nextPagePath(ctx.folder, options.title ?? "Untitled", used, bridge().platform);
    try {
      const file = await bridge().createWorkspaceFile({
        workspaceId: ctx.workspaceId,
        relativePath: path,
        initialText: options.initialText ?? "",
        exclusive: true,
      });
      ctx.refresh();
      ctx.open({ kind: "file", path: file.path }, options.at, "edit", hold);
      return;
    } catch (cause) {
      if (isPathTaken(cause)) {
        used.add(path.toLowerCase());
        continue;
      }
      // There is no file to keep the words in, so Try again starts the note with them.
      keepTypeAhead(hold, () => undefined);
      ctx.refresh();
      if (!isUnanswered(cause)) ctx.refuseAdd();
      const tryAgain = () => {
        hold.end();
        const words = typedText(hold.text);
        const initialText = [options.initialText, words].filter(Boolean).join("\n\n");
        void createMarkdown(ctx, words ? { ...options, initialText, caret: "end" } : options);
      };
      // Another note that fails must not replace this notice, which has the words.
      ctx.report("Couldn’t create a note.", cause, tryAgain, "create-note:" + crypto.randomUUID());
      return;
    }
  }
}

// A page's words show as written, never as links, images, lists or HTML.
const literal = (text: string) => text.replace(/[\\`*_{}[\]()<>#+!|~&.:@$-]/g, "\\$&");

// Protect indented lines from code blocks and keep blank lines as hard breaks.
const plainText = (text: string) =>
  literal(text.replace(/\r\n?/g, "\n"))
    .replace(/=/g, "\\=")
    .replace(/^[ \t]/gm, (first) => (first === " " ? "&#32;" : "&#9;"))
    .replace(/\n+/g, (breaks, offset, source) =>
      offset + breaks.length === source.length ? breaks : "\\\n".repeat(breaks.length),
    );

export function pasteOnCanvas(ctx: CanvasContext, text: string, files: File[]) {
  if (files.length) return importCanvasFiles(ctx, files);
  return createMarkdown(ctx, { initialText: plainText(text) });
}

// As in an open note, typing doesn't start with a space.
const typedText = (typed: string) => plainText(typed.replace(/^ +/, ""));

/**
 * Adds what is typed for a note that isn't open to the end of its file, once
 * typing ends. A version change or an exit waits for that. Words the file
 * can't take are set aside, and the note shows them.
 */
export function keepTyped(hold: TypeAheadHold, note: NoteFile, report: CanvasContext["report"]) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const setAside = () =>
    captureOrphanedDraft(note.workspaceId, note.path, hold.text, undefined, note.versionId);
  let kept = false;
  const unregister = registerPendingEditorDraft(
    () => !kept && hold.text !== "",
    () => {
      hold.end();
      return promise;
    },
    setAside,
  );
  hold.kept = promise;
  keepTypeAhead(hold, (typed) => {
    const words = typedText(typed);
    void (words ? addToNote(note, words) : Promise.resolve())
      .catch((cause: unknown) => {
        setAside();
        const name = basenameOf(note.path);
        report(`Couldn’t add what you typed to ${name}. Open the note to copy it.`, cause, null);
      })
      .finally(() => {
        kept = true;
        unregister();
        notifyPendingEditorDraftSettled();
        resolve();
      });
  });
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
  /** What waits for the person's answer in this home, beside the tabs. */
  needsYou?: ReactNode;
  createLabel: string;
  tabs: {
    id: string;
    title: string;
    style?: Style | "Custom";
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
  function renderStrip() {
    return (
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
        <nav className="cv-tabs" aria-label="Open canvases" ref={scrollTabsWithWheel}>
          {tabs.map((tab, index) => {
            const movable =
              tabs[index - 1]?.pinned === tab.pinned || tabs[index + 1]?.pinned === tab.pinned;
            return (
              <button
                key={tab.id}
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
                    [...event.currentTarget.parentElement!.children].filter(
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
              </button>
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
    );
  }
  return (
    <footer className="cv-footer">
      {renderStrip()}
      {/* Outside the tabs, so it comes and goes without moving one from under the pointer. */}
      <div className="cv-needs-place">{needsYou}</div>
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
