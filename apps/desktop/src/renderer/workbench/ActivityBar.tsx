import { desktopPins, activityPin } from "../../testPins";
import { shortcutText } from "../../shortcuts/shortcutRegistry";
import { Settings, Users, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ROW_PRESS } from "../ui/controls";
import { pinnedAppInitial, type PinnedApp } from "./pinnedApps";
import { VIEW_IDENTITY } from "./viewIdentity";
import { appViewId, SHARING_VIEW_ID, type ActivityViewId, type ViewId } from "./workbenchState";

function RailGlyph(props: { Icon: LucideIcon }) {
  return <props.Icon size={18} strokeWidth={1.9} aria-hidden />;
}

export function RailCountBadge(props: { count: number; testId?: string }) {
  if (props.count <= 0) return null;
  return (
    <span
      data-testid={props.testId}
      aria-hidden
      className="pointer-events-none absolute right-px top-px inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-ink px-1 text-[10px] font-semibold leading-none tabular-nums text-bg"
    >
      {props.count > 9 ? "9+" : props.count}
    </span>
  );
}

const BADGE_FILL = { danger: "bg-danger", unread: "bg-ink" } as const;

function RailButton(props: {
  label: string;
  title?: string;
  testId: string;
  active?: boolean;
  badge?: keyof typeof BADGE_FILL;
  count?: number;
  onClick?: () => void;
  onPoint?: () => void;
  onContextMenu?: () => void;
  // A node, not a component: dohc's views draw a lucide glyph and a pinned
  // app draws its initial.
  icon: ReactNode;
}) {
  const className = `relative grid size-9 place-items-center rounded-lg transition-colors ${
    props.active
      ? "bg-selected text-ink font-medium"
      : props.onClick
        ? "text-subtle hover:bg-hover hover:text-ink"
        : "text-subtle"
  } ${props.onClick ? ROW_PRESS : ""}`;
  const content = (
    <>
      {props.icon}
      {props.count && props.count > 0 ? (
        <RailCountBadge count={props.count} testId={`${props.testId}-count`} />
      ) : props.badge ? (
        <span
          aria-hidden
          data-testid={`${props.testId}-dot`}
          className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${BADGE_FILL[props.badge]}`}
        />
      ) : null}
    </>
  );
  // The active bar sits on the rail's left edge, outside the tile, so it
  // belongs to a full-width row rather than to the tile.
  return (
    <div className="relative flex w-full justify-center">
      {props.active ? (
        <span
          aria-hidden
          className="absolute left-0 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-r-full bg-ink"
        />
      ) : null}
      {props.onClick ? (
        <button
          type="button"
          data-testid={props.testId}
          title={props.title ?? props.label}
          aria-label={props.label}
          aria-current={props.active ? "page" : undefined}
          onPointerEnter={props.onPoint}
          onFocus={props.onPoint}
          onClick={props.onClick}
          onContextMenu={
            props.onContextMenu
              ? (event) => {
                  event.preventDefault();
                  props.onContextMenu?.();
                }
              : undefined
          }
          className={className}
        >
          {content}
        </button>
      ) : (
        <span data-testid={props.testId} aria-hidden="true" className={className}>
          {content}
        </span>
      )}
    </div>
  );
}

export function ActivityBar(props: {
  // dohc's own views the person keeps in the sidebar, in their order.
  views: readonly ViewId[];
  activeView: ActivityViewId;
  sidebarVisible: boolean;
  hasConflict: boolean;
  chatsUnreadCount?: number;
  chatsActivity?: boolean;
  // Apps pinned in this workspace, after dohc's own views.
  pinnedApps?: readonly PinnedApp[];
  onPinnedAppMenu?: (appRoot: string) => void;
  onSelectView: (view: ActivityViewId) => void;
  onViewPointed?: (view: ActivityViewId) => void;
  onOpenSettings?: () => void;
  notices?: ReactNode;
  viewsDisabled?: boolean;
  showSharing?: boolean;
}) {
  const platform = window.dohcDesktop?.platform;
  const sidebarKey = shortcutText("toggle-sidebar", platform);
  const settingsKey = shortcutText("settings", platform);
  const pinnedApps = props.pinnedApps ?? [];
  const conflictOnSharing = props.showSharing !== false;
  const pointFor = (view: ActivityViewId) =>
    props.onViewPointed && !props.viewsDisabled ? () => props.onViewPointed?.(view) : undefined;
  return (
    <nav
      aria-label="Activity bar"
      data-testid={desktopPins.activityBar}
      className="dohc-window-chrome flex w-12 shrink-0 flex-col items-center gap-1 border-r border-line bg-panel pb-2 pt-1"
    >
      {/* The view list scrolls, so enough pinned apps never push the
          Sharing and Settings buttons off the rail. It spans the rail and pads
          its ends, so the clip keeps the active bar and the focus ring, and
          never scrolls sideways. */}
      <div
        inert={props.viewsDisabled || undefined}
        className="flex min-h-0 w-full flex-col items-center gap-1 overflow-y-auto overflow-x-hidden py-1"
      >
        {props.views.map((view) => {
          const active = props.sidebarVisible && props.activeView === view;
          const baseLabel = VIEW_IDENTITY[view].label;
          const count = view === "chats" ? (props.chatsUnreadCount ?? 0) : 0;
          const activity = view === "chats" && props.chatsActivity === true;
          const unread = count > 0 ? `${count} unread` : activity ? "unread messages" : null;
          const label = unread ? `${baseLabel}, ${unread}` : baseLabel;
          return (
            <RailButton
              key={view}
              testId={activityPin(view)}
              label={label}
              title={active ? `${label} (${sidebarKey})` : label}
              // The rail reflects a collapsed panel: no active mark while hidden.
              active={active}
              count={count}
              badge={
                !conflictOnSharing && view === "explorer" && props.hasConflict
                  ? "danger"
                  : activity
                    ? "unread"
                    : undefined
              }
              onPoint={pointFor(view)}
              onClick={() => props.onSelectView(view)}
              icon={<RailGlyph Icon={VIEW_IDENTITY[view].Icon} />}
            />
          );
        })}
        {pinnedApps.length > 0 && props.views.length > 0 ? (
          <div aria-hidden className="my-1 h-px w-6 shrink-0 bg-line" />
        ) : null}
        {pinnedApps.map((app) => {
          const viewId = appViewId(app.root);
          const active = props.sidebarVisible && props.activeView === viewId;
          return (
            <RailButton
              key={viewId}
              testId="activity-pinned-app"
              label={app.label}
              title={active ? `${app.label} (${sidebarKey})` : app.label}
              active={active}
              onPoint={pointFor(viewId)}
              onClick={() => props.onSelectView(viewId)}
              onContextMenu={
                props.onPinnedAppMenu ? () => props.onPinnedAppMenu?.(app.root) : undefined
              }
              // The app's initial tells pinned apps apart; its title is the
              // button's name and tooltip.
              icon={
                <span
                  aria-hidden
                  className="grid size-[18px] place-items-center rounded-md border-[1.5px] border-current text-[11px] font-semibold leading-none"
                >
                  {pinnedAppInitial(app.label)}
                </span>
              }
            />
          );
        })}
      </div>
      <div className="mt-auto flex flex-col items-center gap-1 border-t border-line pt-2">
        {/* Sharing opens a view like the ones above, so it goes inert with them. */}
        {props.showSharing !== false ? (
          <div inert={props.viewsDisabled || undefined} className="flex w-full justify-center">
            <RailButton
              testId={activityPin(SHARING_VIEW_ID)}
              label="Sharing"
              title={
                props.sidebarVisible && props.activeView === SHARING_VIEW_ID
                  ? `Sharing (${sidebarKey})`
                  : "Sharing"
              }
              active={props.sidebarVisible && props.activeView === SHARING_VIEW_ID}
              badge={props.hasConflict ? "danger" : undefined}
              onPoint={pointFor(SHARING_VIEW_ID)}
              onClick={() => props.onSelectView(SHARING_VIEW_ID)}
              icon={<RailGlyph Icon={Users} />}
            />
          </div>
        ) : null}
        {props.notices}
        <RailButton
          testId={activityPin("settings")}
          label="Settings"
          title={`Settings (${settingsKey})`}
          onClick={props.onOpenSettings}
          icon={<RailGlyph Icon={Settings} />}
        />
      </div>
    </nav>
  );
}
