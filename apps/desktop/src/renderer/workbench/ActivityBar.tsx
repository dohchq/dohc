import { History, House, Settings, Users, Waypoints, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { shortcutText } from "../../shortcuts/shortcutRegistry";
import { activityPin, desktopPins } from "../../testPins";
import { ROW_PRESS } from "../ui/controls";
import { middleClick } from "../ui/middleClick";
import { VIEW_IDENTITY } from "./viewIdentity";
import { VIEW_IDS, type ViewId } from "./workbenchState";

export type CanvasDestination = "home" | "graph" | "history" | "sharing";

const CANVAS_ITEMS: readonly { id: CanvasDestination; label: string; Icon: LucideIcon }[] = [
  { id: "home", label: "Home", Icon: House },
  { id: "graph", label: "Graph", Icon: Waypoints },
  { id: "history", label: "History", Icon: History },
  { id: "sharing", label: "Sharing", Icon: Users },
];

function RailButton(props: {
  kind: "panel" | "canvas" | "action";
  label: string;
  title?: string;
  testId: string;
  active?: boolean;
  badge?: "danger" | "unread";
  count?: number;
  onClick: () => void;
  onMiddleClick?: () => void;
  onPoint?: () => void;
  Icon: LucideIcon;
}) {
  return (
    <div className="relative flex w-full justify-center">
      {props.kind === "panel" && props.active ? (
        <span
          aria-hidden
          className="absolute left-0 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-r-full bg-ink"
        />
      ) : null}
      <button
        type="button"
        data-testid={props.testId}
        title={props.title ?? props.label}
        aria-label={props.label}
        aria-pressed={props.kind === "panel" ? Boolean(props.active) : undefined}
        aria-current={props.kind === "canvas" && props.active ? "page" : undefined}
        onPointerEnter={props.onPoint}
        onFocus={props.onPoint}
        onClick={props.onClick}
        {...middleClick(props.onMiddleClick)}
        className={`relative grid size-9 place-items-center rounded-lg transition-colors ${ROW_PRESS} ${
          props.active
            ? "bg-selected font-medium text-ink"
            : "text-subtle hover:bg-hover hover:text-ink"
        }`}
      >
        <props.Icon size={18} strokeWidth={1.9} aria-hidden />
        {props.count && props.count > 0 ? (
          <span
            data-testid={`${props.testId}-count`}
            aria-hidden
            className="pointer-events-none absolute right-px top-px inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-ink px-1 text-[10px] font-semibold leading-none tabular-nums text-bg"
          >
            {props.count > 9 ? "9+" : props.count}
          </span>
        ) : props.badge ? (
          <span
            aria-hidden
            data-testid={`${props.testId}-dot`}
            className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${props.badge === "danger" ? "bg-danger" : "bg-ink"}`}
          />
        ) : null}
      </button>
    </div>
  );
}

export function ActivityBar(props: {
  activeView: ViewId;
  sidebarVisible: boolean;
  activeCanvas: CanvasDestination | null;
  showChats?: boolean;
  showHistory?: boolean;
  showSharing?: boolean;
  hasConflict?: boolean;
  chatsUnreadCount?: number;
  chatsActivity?: boolean;
  onSelectView: (view: ViewId) => void;
  onOpenCanvas: (dest: CanvasDestination) => void;
  onOpenCanvasBeside?: (dest: CanvasDestination) => void;
  onCanvasPointed?: (dest: CanvasDestination) => void;
  onOpenSettings?: () => void;
  notices?: ReactNode;
  viewsDisabled?: boolean;
}) {
  const platform = window.dohcDesktop?.platform;
  const showSharing = props.showSharing !== false;
  return (
    <nav
      aria-label="Activity bar"
      data-testid={desktopPins.activityBar}
      className="dohc-window-chrome flex w-12 shrink-0 flex-col items-center gap-1 border-r border-line bg-panel pb-2 pt-1"
    >
      <div
        inert={props.viewsDisabled || undefined}
        className="flex min-h-0 w-full flex-col items-center gap-1 overflow-y-auto overflow-x-hidden py-1"
      >
        {VIEW_IDS.map((view) => {
          if (view === "chats" && props.showChats === false) return null;
          const active = props.sidebarVisible && props.activeView === view;
          const { label: baseLabel, Icon } = VIEW_IDENTITY[view];
          const count = view === "chats" ? (props.chatsUnreadCount ?? 0) : 0;
          const activity = view === "chats" && props.chatsActivity === true;
          const unread = count > 0 ? `${count} unread` : activity ? "unread messages" : null;
          const label = unread ? `${baseLabel}, ${unread}` : baseLabel;
          const key =
            view === "search"
              ? shortcutText("show-search", platform)
              : active
                ? shortcutText("toggle-sidebar", platform)
                : undefined;
          const badge =
            !showSharing && view === "explorer" && props.hasConflict
              ? "danger"
              : activity
                ? "unread"
                : undefined;
          return (
            <RailButton
              key={view}
              kind="panel"
              testId={activityPin(view)}
              label={label}
              title={key ? `${label} (${key})` : label}
              active={active}
              count={count}
              badge={badge}
              onClick={() => props.onSelectView(view)}
              Icon={Icon}
            />
          );
        })}
        <div aria-hidden className="my-1 h-px w-6 shrink-0 bg-line" />
        {CANVAS_ITEMS.map(({ id, label, Icon }) => {
          if (
            (id === "history" && props.showHistory === false) ||
            (id === "sharing" && !showSharing)
          )
            return null;
          const conflict = id === "sharing" && props.hasConflict;
          return (
            <RailButton
              key={id}
              kind="canvas"
              testId={activityPin(id)}
              label={conflict ? `${label}, sync conflict` : label}
              title={conflict ? `${label}\nSync conflict` : label}
              active={props.activeCanvas === id}
              badge={conflict ? "danger" : undefined}
              onPoint={
                props.onCanvasPointed && !props.viewsDisabled
                  ? () => props.onCanvasPointed?.(id)
                  : undefined
              }
              onClick={() => props.onOpenCanvas(id)}
              onMiddleClick={
                props.onOpenCanvasBeside ? () => props.onOpenCanvasBeside?.(id) : undefined
              }
              Icon={Icon}
            />
          );
        })}
      </div>
      <div className="mt-auto flex flex-col items-center gap-1 border-t border-line pt-2">
        {props.notices}
        {props.onOpenSettings ? (
          <RailButton
            kind="action"
            testId={activityPin("settings")}
            label="Settings"
            title={`Settings (${shortcutText("settings", platform)})`}
            onClick={props.onOpenSettings}
            Icon={Settings}
          />
        ) : null}
      </div>
    </nav>
  );
}
