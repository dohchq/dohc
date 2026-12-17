import {
  ChevronDown,
  ChevronRight,
  List,
  Settings,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { shortcutText } from "../../../../desktop/src/shortcuts/shortcutRegistry";
import { activityPin, desktopPins } from "../../../../desktop/src/testPins";
import { ROW_PRESS } from "../../../../desktop/src/renderer/ui/controls";
import { middleClick } from "../../../../desktop/src/renderer/ui/middleClick";
import { VIEW_IDENTITY } from "./viewIdentity";
import type { ViewId } from "../../../../desktop/src/renderer/workbench/workbenchState";

function ShelfButton(props: {
  kind: "panel" | "canvas" | "action";
  label: string;
  title?: string;
  testId: string;
  active?: boolean;
  badge?: "danger" | "unread" | undefined;
  count?: number;
  onClick: (() => void) | undefined;
  onMiddleClick?: () => void;
  onPoint?: () => void;
  Icon: LucideIcon;
  text?: string | undefined;
}) {
  const selected = props.active && (props.kind === "canvas" || !props.text);
  return (
    <button
      type="button"
      data-testid={props.testId}
      title={props.title ?? props.label}
      aria-label={props.label}
      aria-pressed={props.kind === "panel" ? Boolean(props.active) : undefined}
      aria-current={props.kind === "canvas" && props.active ? "page" : undefined}
      onPointerEnter={props.onPoint}
      onFocus={props.onPoint}
      disabled={!props.onClick}
      onClick={props.onClick}
      {...middleClick(props.onMiddleClick)}
      className={`dohc-focus-row relative flex h-8 items-center gap-2 rounded-lg text-[13px] transition-colors ${ROW_PRESS} ${props.text ? "min-w-0 flex-1 px-2.5" : "w-8 shrink-0 justify-center"} ${selected ? "bg-selected font-medium text-ink forced-colors:outline" : props.active ? "font-medium text-ink hover:bg-hover" : "text-muted enabled:hover:bg-hover enabled:hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"}`}
    >
      <props.Icon size={16} className="shrink-0" strokeWidth={1.85} aria-hidden />
      {props.text ? <span className="truncate">{props.text}</span> : null}
      {props.count ? (
        <span
          data-testid={`${props.testId}-count`}
          aria-hidden
          className={`pointer-events-none inline-flex min-w-4 items-center justify-center rounded-md bg-ink px-1 text-[10px] font-semibold leading-4 tabular-nums text-bg ${props.text ? "ml-auto" : "absolute -right-0.5 -top-0.5"}`}
        >
          {props.count > 99 ? "99+" : props.count}
        </span>
      ) : props.badge ? (
        <span
          aria-hidden
          data-testid={`${props.testId}-dot`}
          className={`size-1.5 shrink-0 rounded-full ${props.text ? "ml-auto" : "absolute top-1 right-1"} ${props.badge === "danger" ? "bg-danger" : "bg-ink"}`}
        />
      ) : null}
    </button>
  );
}

export function ActivityBar(props: {
  activeView: ViewId;
  sidebarVisible: boolean;
  graphActive: boolean;
  chatsActive: boolean;
  showChats: boolean;
  showSharing: boolean;
  hasConflict: boolean;
  chatsUnreadCount: number;
  chatsActivity: boolean;
  onSelectView: (view: ViewId) => void;
  onOpenChats: () => void;
  onViewPointed: (view: ViewId) => void;
  onOpenGraph: () => void;
  onOpenGraphBeside: () => void;
  onGraphPointed: () => void;
  onOpenSettings?: () => void;
  notices: ReactNode;
  viewsDisabled: boolean;
  children: ReactNode;
}) {
  const platform = window.dohcDesktop?.platform;
  const wide = props.sidebarVisible;
  const unread = props.chatsUnreadCount
    ? `${props.chatsUnreadCount} unread`
    : props.chatsActivity
      ? "unread messages"
      : "";
  const listOpen = wide && props.activeView === "chats";
  function panel(view: Exclude<ViewId, "chats">) {
    const { label, Icon } = VIEW_IDENTITY[view];
    const active = wide && props.activeView === view;
    const conflict =
      props.hasConflict && (view === "sharing" || (!props.showSharing && view === "explorer"));
    const key =
      view === "search"
        ? shortcutText("show-search", platform)
        : active
          ? shortcutText("toggle-sidebar", platform)
          : "";
    return (
      <ShelfButton
        kind="panel"
        testId={activityPin(view)}
        Icon={Icon}
        label={conflict ? label + ", sync conflict" : label}
        text={wide && view === "explorer" ? label : undefined}
        title={label + (key ? " (" + key + ")" : "") + (conflict ? "\nSync conflict" : "")}
        active={active}
        badge={conflict ? "danger" : undefined}
        onPoint={() => props.onViewPointed(view)}
        onClick={() => props.onSelectView(view)}
      />
    );
  }
  const listLabel = listOpen ? "Hide chat list" : "Show chat list";
  return (
    <div
      data-testid={desktopPins.activityBar}
      className={`dohc-window-chrome flex shrink-0 flex-col bg-panel ${wide ? "" : "w-12"}`}
    >
      <nav
        aria-label="Workspace"
        inert={props.viewsDisabled || undefined}
        className={`flex min-h-0 flex-1 flex-col ${wide ? "" : "overflow-y-auto"}`}
      >
        <div className="flex shrink-0 flex-col gap-0.5 p-2 [contain:inline-size]">
          <div className={`flex gap-1 ${wide ? "" : "flex-col"}`}>
            {panel("explorer")}
            {panel("search")}
          </div>
          {props.showChats ? (
            <div className={`flex gap-1 ${wide ? "" : "flex-col"}`}>
              <ShelfButton
                kind="canvas"
                testId={activityPin("chats")}
                Icon={VIEW_IDENTITY.chats.Icon}
                label={unread ? "Chats, " + unread : "Chats"}
                text={wide ? "Chats" : undefined}
                active={props.chatsActive}
                count={props.chatsUnreadCount}
                badge={props.chatsActivity ? "unread" : undefined}
                onClick={props.onOpenChats}
              />
              <ShelfButton
                kind="panel"
                testId={activityPin("chat-list")}
                Icon={!wide ? List : listOpen ? ChevronDown : ChevronRight}
                active={listOpen}
                label={listLabel}
                onClick={() => props.onSelectView("chats")}
              />
            </div>
          ) : null}
        </div>
        {props.children}
      </nav>
      <div className="mx-1 flex shrink-0 flex-wrap items-center justify-around gap-y-1 border-t border-line py-1.5 [contain:inline-size]">
        <div className="contents" inert={props.viewsDisabled || undefined}>
          {panel("history")}
          {props.showSharing ? panel("sharing") : null}
          <ShelfButton
            kind="canvas"
            testId={activityPin("graph")}
            label="Graph"
            active={props.graphActive}
            onPoint={props.onGraphPointed}
            onClick={props.onOpenGraph}
            onMiddleClick={props.onOpenGraphBeside}
            Icon={Waypoints}
          />
        </div>
        {props.notices}
        <ShelfButton
          kind="action"
          testId={activityPin("settings")}
          label="Settings"
          title={
            props.onOpenSettings
              ? `Settings (${shortcutText("settings", platform)})`
              : "Settings unavailable"
          }
          onClick={props.onOpenSettings}
          Icon={Settings}
        />
      </div>
    </div>
  );
}
