import { useEffect, useLayoutEffect, useState } from "react";
import { registerCanvasApp } from "../RecoveryCloseGuard";
import { createPortal } from "react-dom";
import { AppViewBody, useAppView } from "../AppView";
import { bridge } from "../bridge";
import type { CollectionTableView } from "../collectionTableViews";
import { OwnerAppReviewDialog, useReviewStatus } from "../OwnerAppPublication";
import { basenameOf } from "../path";
import { PreloadableFallback } from "../preloadableLazy";
import { LazyTransactionalCollection } from "../shell/lazyViews";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { KeepTablesHere, useKeepTablesHere } from "./CanvasAdd";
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
  const view = useAppView({
    workspaceId,
    appRoot,
    versionId: "main",
    canvasPlacementId: placement.id,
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
  const launch = view.state.status === "open" ? view.state.launch : null;
  useLayoutEffect(() => {
    if (launch !== null)
      return registerCanvasApp(
        "canvas-app:" + view.viewId + ":" + launch,
        title + " · " + ctx.title,
      );
  }, [launch, view.viewId, title, ctx.title]);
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

export function CanvasLive(props: LiveProps) {
  const { ctx, placement, onTitle } = props;
  const { keep, busy } = useKeepTablesHere(ctx);
  const { source } = placement;
  if (source.kind === "app")
    return <CanvasApp key={placement.id} {...props} appRoot={source.path} />;
  if (source.kind !== "table") return null;
  const { kind = "table", field, search = "", filters = [], sort = null } = source.view ?? {};
  function change(view: CollectionTableView) {
    const field =
      view.kind === "board" ? view.groupBy : view.kind === "calendar" ? view.dateField : undefined;
    ctx.changeView?.(placement.id, {
      kind: view.kind,
      ...(field && { field }),
      ...(view.search && { search: view.search }),
      ...(view.filters.length && { filters: view.filters }),
      ...(view.sort && { sort: view.sort }),
    });
  }
  return (
    <div className="cv-live cv-live-table">
      <PreloadableFallback fallback={<p role="status">Opening table…</p>}>
        <LazyTransactionalCollection
          workspaceId={ctx.workspaceId}
          datasetPath={source.path}
          expectedDatasetId={source.datasetId}
          onKeepCollections={busy ? undefined : keep}
          tableId={source.tableId}
          placementView={{
            compact: !props.expanded && placement.bounds.width < 520,
            value: {
              viewId: placement.id,
              name: kind,
              kind,
              search,
              filters,
              sort,
              ...(kind === "board" && { groupBy: field }),
              ...(kind === "calendar" && { dateField: field }),
            },
            change,
          }}
          onError={ctx.report}
          onTitle={onTitle}
          onNotice={ctx.notice}
          onLifecycleChanged={ctx.refresh}
          onOpenFile={(path) => ctx.open({ kind: "file", path })}
          onFormCreated={(path) => ctx.open({ kind: "app", path })}
          onOpenScheduleSettings={ctx.openSettings}
        />
      </PreloadableFallback>
    </div>
  );
}
