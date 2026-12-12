import { House, Settings, SquareMenu, Waypoints, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { shortcutName } from "../../shortcuts/shortcutNames";
import { shortcutText } from "../../shortcuts/shortcutRegistry";
import { activityPin, desktopPins } from "../../testPins";
import { ROW_PRESS } from "../ui/controls";
import { middleClick } from "../ui/middleClick";
import { VIEW_IDENTITY } from "./viewIdentity";
import { VIEW_IDS, type ViewId } from "./workbenchState";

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
          className="absolute left-0 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-r-full bg-accent"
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
  homeActive?: boolean;
  onOpenHome?: () => void;
  onOpenCommands?: () => void;
  graphActive: boolean;
  showChats?: boolean;
  showSharing?: boolean;
  hasConflict?: boolean;
  chatsUnreadCount?: number;
  chatsActivity?: boolean;
  onSelectView: (view: ViewId) => void;
  onViewPointed?: (view: ViewId) => void;
  onOpenGraph: () => void;
  onOpenGraphBeside?: () => void;
  onGraphPointed?: () => void;
  onOpenSettings?: () => void;
  notices?: ReactNode;
  viewsDisabled?: boolean;
}) {
  const platform = window.dohcDesktop?.platform;
  const commands = shortcutName("command-palette");
  const showSharing = props.showSharing !== false;
  return (
    <nav
      aria-label="Activity bar"
      data-testid={desktopPins.activityBar}
      className="dohc-window-chrome flex w-12 shrink-0 flex-col items-center gap-1 border-r border-line bg-panel-2 pb-2 pt-1"
    >
      <div
        inert={props.viewsDisabled || undefined}
        className="flex min-h-0 w-full flex-col items-center gap-1 overflow-y-auto overflow-x-hidden py-1"
      >
        {VIEW_IDS.map((view) => {
          if (view === "chats" && props.showChats === false) return null;
          if (view === "sharing" && !showSharing) return null;
          const active = props.sidebarVisible && props.activeView === view;
          const { label: baseLabel, Icon } = VIEW_IDENTITY[view];
          const count = view === "chats" ? (props.chatsUnreadCount ?? 0) : 0;
          const activity = view === "chats" && props.chatsActivity === true;
          const conflict =
            props.hasConflict === true &&
            (view === "sharing" || (!showSharing && view === "explorer"));
          const unread = count > 0 ? `${count} unread` : activity ? "unread messages" : null;
          const label = [baseLabel, unread, conflict ? "sync conflict" : null]
            .filter((part): part is string => part !== null)
            .join(", ");
          const key =
            view === "search"
              ? shortcutText("show-search", platform)
              : active
                ? shortcutText("toggle-sidebar", platform)
                : undefined;
          const titleBase = unread ? `${baseLabel}, ${unread}` : baseLabel;
          const title = `${key ? `${titleBase} (${key})` : titleBase}${conflict ? "\nSync conflict" : ""}`;
          return (
            <RailButton
              key={view}
              kind="panel"
              testId={activityPin(view)}
              label={label}
              title={title}
              active={active}
              count={count}
              badge={conflict ? "danger" : activity ? "unread" : undefined}
              onPoint={
                props.onViewPointed && !props.viewsDisabled
                  ? () => props.onViewPointed?.(view)
                  : undefined
              }
              onClick={() => props.onSelectView(view)}
              Icon={Icon}
            />
          );
        })}
        <div aria-hidden className="my-1 h-px w-6 shrink-0 bg-line" />
        {props.onOpenHome ? (
          <RailButton
            kind="canvas"
            testId={activityPin("home")}
            label="Home"
            active={props.homeActive}
            onClick={props.onOpenHome}
            Icon={House}
          />
        ) : null}
        <RailButton
          kind="canvas"
          testId={activityPin("graph")}
          label="Graph"
          active={props.graphActive}
          onPoint={
            props.onGraphPointed && !props.viewsDisabled
              ? () => props.onGraphPointed?.()
              : undefined
          }
          onClick={props.onOpenGraph}
          onMiddleClick={props.onOpenGraphBeside}
          Icon={Waypoints}
        />
        {props.onOpenCommands ? (
          <RailButton
            kind="action"
            testId={activityPin("commands")}
            label={commands}
            title={`${commands} (${shortcutText("command-palette", platform)})`}
            onClick={props.onOpenCommands}
            Icon={SquareMenu}
          />
        ) : null}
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
