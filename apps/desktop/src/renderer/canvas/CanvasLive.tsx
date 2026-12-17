import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { AppViewBody, useAppView } from "../AppView";
import { bridge } from "../bridge";
import { OwnerAppReviewDialog, useReviewStatus } from "../OwnerAppPublication";
import { basenameOf } from "../path";
import { PreloadableFallback } from "../preloadableLazy";
import { LazyTransactionalCollection } from "../shell/lazyViews";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { KeepTablesHere, useKeepTablesHere } from "./CanvasAdd";
import { useRoomAgentId } from "./CanvasRoom";
import { savedView, tableView } from "./canvasPlacement";
import type { CollectionTableView } from "../collectionTableViews";
import type { CanvasContext, Placement } from "./types";
import "./add.css";

type LiveProps = {
  ctx: CanvasContext;
  placement: Placement;
  expanded: boolean;
  focused: boolean;
  visible: boolean;
  onTitle?: (title: string) => void;
};

function CanvasApp({
  ctx,
  placement,
  appRoot,
  focused,
  visible,
  onTitle,
}: LiveProps & { appRoot: string }) {
  const { workspaceId, report } = ctx;
  const [review, setReview] = useState(false);
  const [approvals, changed] = useState(0);
  const site = useWorkspaceQuery(useWorkspaceSession(), {
    key: appRoot,
    load: () => bridge().getSitePackage({ workspaceId, path: appRoot }),
  });
  const title = site.value?.root === appRoot ? site.value.title : basenameOf(appRoot);
  useEffect(() => onTitle?.(title), [onTitle, title]);
  useEffect(
    () =>
      bridge().onLocalAppsChanged((event) => {
        if (event.workspaceId === workspaceId) changed((count) => count + 1);
      }),
    [workspaceId],
  );
  const roomAgentId = useRoomAgentId(workspaceId, ctx.channel, ctx.settings);
  const view = useAppView({
    workspaceId,
    appRoot,
    versionId: "main",
    canvasPlacementId: placement.id,
    agentId: roomAgentId,
    enabled: true,
    visible,
    focused,
    focusRequest: 0,
    approvals,
    holdFocus: review,
    onOpenFile: (path) => ctx.open({ kind: "file", path }),
    onOpenCollection: ({ datasetPath: path, datasetId, tableId }) =>
      ctx.open({ kind: "table", path, datasetId, tableId }),
    onOpenAccess: () => setReview(true),
    onAgentSetup: (agentId) => ctx.openSettings(agentId ? { agentId } : "add"),
    onOpenChat: (channelId) => ctx.openChat?.({ channelId }),
    reportError: report,
    notices: {
      report: ({ message, cause, retry }) => report(message, cause, retry),
      appNotice: ({ message, detail }) => report(`${title}: ${message}`, detail),
      clear() {},
    },
  });
  const source = useReviewStatus(
    workspaceId,
    appRoot,
    visible && !review && view.state.status === "open",
  );
  return (
    <div className="cv-live">
      {view.state.status === "open" && source?.status === "changed" && (
        <button type="button" className="cv-row justify-center" onClick={() => setReview(true)}>
          Review changes
        </button>
      )}
      {view.ended && (
        <div role="status" className="cv-app-ended">
          Connection lost
          <button onClick={view.relaunch}>Reload app</button>
        </div>
      )}
      {view.state.status === "failed" && view.state.canKeep ? (
        <div className="cv-app-ended flex-1 flex-col p-4 text-center" role="status">
          {view.state.message}
          <KeepTablesHere ctx={ctx} onKept={view.relaunch} />
        </div>
      ) : (
        <AppViewBody view={view} onReview={() => setReview(true)} />
      )}
      {review &&
        createPortal(
          <OwnerAppReviewDialog
            workspaceId={workspaceId}
            appRoot={appRoot}
            title={title}
            localApproval="tab"
            reportError={report}
            onLocalChange={() => changed((count) => count + 1)}
            onCollectionsChange={ctx.refresh}
            visible={visible}
            onClose={() => setReview(false)}
            onReopen={() => setReview(true)}
          />,
          document.body,
        )}
    </div>
  );
}

// Tables re-render only for their source, view and layout width; apps also follow focus and visibility.
const sameLive = (a: LiveProps, b: LiveProps) => {
  const [x, y] = [a.placement.source, b.placement.source];
  const same = (keys: (keyof CanvasContext)[]) => keys.every((key) => a.ctx[key] === b.ctx[key]);
  if (a.placement.id !== b.placement.id || a.onTitle !== b.onTitle) return false;
  if (x?.kind === "app" && y?.kind === "app")
    return (
      x.path === y.path &&
      a.expanded === b.expanded &&
      a.focused === b.focused &&
      a.visible === b.visible &&
      same([
        "workspaceId",
        "channel",
        "settings",
        "title",
        "report",
        "refresh",
        "open",
        "openSettings",
        "openChat",
      ])
    );
  if (x?.kind === "table" && y?.kind === "table")
    return (
      x.path === y.path &&
      x.datasetId === y.datasetId &&
      x.tableId === y.tableId &&
      JSON.stringify(x.view) === JSON.stringify(y.view) &&
      compactFor(a) === compactFor(b) &&
      same(["workspaceId", "report", "notice", "refresh", "open", "openSettings", "changeView"])
    );
  return x === y;
};
const compactFor = (props: LiveProps) => !props.expanded && props.placement.bounds.width < 520;

export const CanvasLive = memo(function CanvasLive(props: LiveProps) {
  const { ctx, placement, onTitle } = props;
  const { keep, busy } = useKeepTablesHere(ctx);
  const { source } = placement;
  const { open, changeView } = ctx;
  const compact = compactFor(props);
  // Saved search, filters and sort live in the view too, so key on all of it.
  const viewKey = source?.kind === "table" ? JSON.stringify(source.view ?? null) : "";
  const placementView = useMemo(
    () => ({
      compact,
      value: tableView(placement.id, JSON.parse(viewKey || "null") ?? undefined),
      change: (view: CollectionTableView) => changeView?.(placement.id, savedView(view)),
    }),
    [compact, placement.id, viewKey, changeView],
  );
  const onOpenFile = useCallback((path: string) => open({ kind: "file", path }), [open]);
  const onFormCreated = useCallback((path: string) => open({ kind: "app", path }), [open]);
  const openSettings = ctx.openSettings;
  const onOpenScheduleSettings = useCallback(() => openSettings("automations"), [openSettings]);
  if (source?.kind === "app")
    return <CanvasApp key={placement.id} {...props} appRoot={source.path} />;
  if (source?.kind !== "table") return null;
  return (
    <div className="cv-live cv-live-table">
      <PreloadableFallback fallback={<p role="status">Opening table…</p>}>
        <LazyTransactionalCollection
          workspaceId={ctx.workspaceId}
          datasetPath={source.path}
          expectedDatasetId={source.datasetId}
          onKeepCollections={busy ? undefined : keep}
          tableId={source.tableId}
          placementView={placementView}
          onError={ctx.report}
          onTitle={onTitle}
          onNotice={ctx.notice}
          onLifecycleChanged={ctx.refresh}
          onOpenFile={onOpenFile}
          onFormCreated={onFormCreated}
          onOpenScheduleSettings={onOpenScheduleSettings}
        />
      </PreloadableFallback>
    </div>
  );
}, sameLive);
