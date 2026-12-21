import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AppViewBody, useAppView } from "../AppView";
import type { AppViewVisitor } from "../../ipc/bridgeContract";
import { AppInspectionError, readAppInspectionError } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { pendingEditorDraftPaths } from "../pendingEditorDrafts";
import { retainedOrphanedDraftPaths } from "../orphanedDrafts";
import { AppAccessSummary } from "../AppPermissionsCard";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { useRequestSequence } from "../useRequestSequence";
import { basenameOf } from "../path";
import { PreloadableFallback } from "../preloadableLazy";
import { LazyTransactionalCollection } from "../shell/lazyViews";
import type { MenuEntry } from "../ui/Menu";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { KeepTablesHere, useKeepTablesHere } from "./keepTablesHere";
import { LazyOwnerAppReviewDialog } from "./lazyModals";
import { useReviewStatus } from "./useReviewStatus";
import { useRoomAgentId } from "./CanvasRoom";
import type { DateChoice } from "../collections/calendarDateChoice";
import { savedView, tableView } from "./canvasPlacement";
import { WidgetMenuItems } from "./WidgetSettings";
import type { CollectionTableView } from "../collectionTableViews";
import type { CanvasContext, Placement } from "./types";
import "./add.css";

export type OpenAppRequest = {
  key: string;
  root: string;
  consume: (start?: (current: () => boolean) => Promise<void>) => void;
};

type LiveProps = {
  ctx: CanvasContext;
  placement: Placement;
  expanded: boolean;
  focused: boolean;
  visible: boolean;
  openingApp?: OpenAppRequest;
  openRequest?: { current: number };
  cancelAppOpen?: () => void;
  onTitle?: (title: string) => void;
  offerHistory?: (id: string, name: string, open: () => void) => () => void;
};

async function inspectApp(workspaceId: string, appRoot: string, current: () => boolean) {
  const source = { workspaceId, appRoot, versionId: "main" };
  const status = await bridge()
    .publishOwnerApp({ action: "checkLocal", ...source, sourceIfApproved: true })
    .catch(() => {
      throw new AppInspectionError("Couldn’t check this app’s access.");
    });
  if (
    !current() ||
    status.kind !== "localChecked" ||
    status.staged ||
    status.approval ||
    status.ended.length
  )
    return null;
  return bridge().publishOwnerApp({ action: "prepareLocal", ...source, opening: "inspect" });
}

async function openCandidate(
  workspaceId: string,
  appRoot: string,
  candidateDigest: string,
  current: () => boolean,
  direct = false,
) {
  const app = await bridge().publishOwnerApp({
    action: "prepareLocal",
    workspaceId,
    appRoot,
    versionId: "main",
    opening: direct ? { direct: candidateDigest } : candidateDigest,
  });
  if (app.kind !== "prepared" || !app.local) throw new Error("Open App access to try again.");
  const { approvalId } = app;
  if (!current()) {
    await bridge().publishOwnerApp({ action: "cancel", workspaceId, approvalId });
    return;
  }
  const result = await bridge().publishOwnerApp({
    action: "approve",
    workspaceId,
    approvalId,
    candidateDigest,
  });
  if (result.kind !== "published" || !result.local) throw new Error("Could not open this app.");
}

// Only an Open click starts this request. On a failed inspection the widget shows the ordinary repair or review.
export async function openStandaloneApp(
  workspaceId: string,
  appRoot: string,
  current: () => boolean,
) {
  const checked = await inspectApp(workspaceId, appRoot, current).catch(() => null);
  if (current() && checked?.kind === "openingAccess" && !checked.capabilities.length)
    await openCandidate(workspaceId, appRoot, checked.candidateDigest, current, true);
}

function OpenApp({
  ctx,
  appRoot,
  details,
  opened,
}: {
  ctx: CanvasContext;
  appRoot: string;
  details: () => void;
  opened: () => void;
}) {
  const { workspaceId, appEdits } = ctx;
  const requests = useRequestSequence([workspaceId, appRoot]);
  const [opening, setOpening] = useState(false);
  const [editing, setEditing] = useState(false);
  const busy = opening || editing;
  const relativePath = appRoot + "/index.html";
  const {
    value: inspection,
    pending,
    error,
    retry,
  } = useWorkspaceQuery(useWorkspaceSession(), {
    key: appRoot,
    load: async (signal) => {
      const result = await inspectApp(workspaceId, appRoot, () => !signal.aborted);
      if (!result) return null;
      if (result.kind === "missingDoctype" && !signal.aborted) {
        const read = await bridge()
          .readWorkspaceText({ workspaceId, relativePath, expectedVersionId: "main" })
          .catch(() => null);
        if (!read || read.truncated || read.contentHash !== result.contentHash)
          throw new AppInspectionError("The page changed or couldn’t be read. Check it again.");
        return { ...result, text: read.text };
      }
      return result.kind === "openingAccess" ? result : null;
    },
  });
  useLayoutEffect(() => {
    if (!appEdits) return;
    const update = (root: string) => {
      if (root !== appRoot) return;
      const writing = appEdits.pending.has(root);
      setEditing(writing);
      if (!writing) void retry();
    };
    setEditing(appEdits.pending.has(appRoot));
    appEdits.listeners.add(update);
    return () => {
      appEdits.listeners.delete(update);
    };
  }, [appEdits, appRoot, retry]);
  const value = !error && inspection?.kind === "openingAccess" ? inspection : null;
  const repair = !error && inspection?.kind === "missingDoctype" ? inspection : null;
  const edit = async (text: string, expectedContentHash: string, undo?: string) => {
    if (!appEdits?.live.current || appEdits.pending.has(appRoot)) return;
    if (
      pendingEditorDraftPaths(workspaceId).includes(relativePath) ||
      retainedOrphanedDraftPaths(workspaceId).includes(relativePath)
    ) {
      ctx.report("Save or recover your edits to " + relativePath + " first.", null);
      return;
    }
    appEdits.pending.add(appRoot);
    for (const update of appEdits.listeners) update(appRoot);
    try {
      const saved = await bridge().writeWorkspaceText({
        workspaceId,
        relativePath,
        text,
        expectedContentHash,
        localMainOnly: true,
      });
      if (!appEdits.live.current) return;
      if (saved.status !== "written") {
        ctx.report("The page changed. Check " + relativePath + " before trying again.", null);
      } else if (undo !== undefined) {
        ctx.notice(
          "Added the first line to " + relativePath + ".",
          () => void edit(undo, saved.contentHash),
        );
      } else {
        ctx.notice("Removed the added line from " + relativePath + ".");
      }
    } catch (cause) {
      if (appEdits.live.current) ctx.report("Couldn’t update " + relativePath + ".", cause);
    } finally {
      appEdits.pending.delete(appRoot);
      if (appEdits.live.current) for (const update of appEdits.listeners) update(appRoot);
    }
  };
  const addDoctype = () => {
    if (!repair || busy) return;
    const { text, contentHash } = repair;
    const newline = text.match(/\r\n?|\n/)?.[0] ?? "\n";
    const fixed = text.replace(/^\uFEFF?/, (bom) => bom + "<!doctype html>" + newline);
    void edit(fixed, contentHash, text);
  };
  const open = async () => {
    if (!value || busy) return;
    const mine = requests.next();
    setOpening(true);
    try {
      await openCandidate(workspaceId, appRoot, value.candidateDigest, () =>
        requests.isCurrent(mine),
      );
      if (requests.isCurrent(mine)) opened();
    } catch (error) {
      if (requests.isCurrent(mine)) {
        ctx.report("Could not open this version. Check App access.", error, null);
        details();
      }
    } finally {
      if (requests.isCurrent(mine)) setOpening(false);
    }
  };
  const problem = repair
    ? `To open this page, add <!doctype html> as the first line of ${relativePath}.`
    : readAppInspectionError(error);
  const single = value?.capabilities.length === 1 ? value.capabilities[0] : null;
  const operation =
    single?.kind === "dataset" && single.operations.length === 1
      ? single.operations[0]?.display
      : undefined;
  const add = operation?.kind === "create";
  return (
    <div className="min-h-0 flex-1 overflow-auto p-5" data-testid="app-view-unapproved">
      {pending ? (
        <p role="status">Checking access…</p>
      ) : (
        <>
          {problem ? (
            <p role="alert" className="text-sm break-words">
              {problem}
            </p>
          ) : single?.kind === "dataset" && operation && (add || operation.kind === "read") ? (
            <div data-testid="app-access" className="flex flex-col gap-2">
              <h3 className="m-0 text-base font-medium text-ink">
                Allow this app to {add ? "add records to" : "read records from"} {single.name}
                {operation.table ? " · " + operation.table : ""}?
              </h3>
              {operation.fields.length > 0 && (
                <p className="m-0 text-sm text-muted">{operation.fields.join(", ")}</p>
              )}
              <p className="m-0 text-sm text-muted">
                It can send what it receives to other websites.
              </p>
            </div>
          ) : value?.capabilities.length ? (
            <AppAccessSummary
              capabilities={value.capabilities}
              approved={null}
              failed={false}
              onRetry={details}
            />
          ) : (
            <p className="text-sm">
              {value
                ? "This app can use the internet. It has no access to your workspace data."
                : "Choose what this app can use before it opens."}
            </p>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {repair && (
              <PrimaryButton disabled={busy} onClick={addDoctype}>
                Add missing line
              </PrimaryButton>
            )}
            {repair ? (
              <SecondaryButton disabled={busy} onClick={() => void retry()}>
                Try again
              </SecondaryButton>
            ) : problem ? (
              <PrimaryButton disabled={busy} onClick={() => void retry()}>
                Try again
              </PrimaryButton>
            ) : (
              value && (
                <PrimaryButton onClick={() => void open()} disabled={busy}>
                  {opening ? "Opening…" : value.capabilities.length ? "Allow and open" : "Open app"}
                </PrimaryButton>
              )
            )}
            <SecondaryButton disabled={busy} data-testid="app-view-review" onClick={details}>
              App access
            </SecondaryButton>
          </div>
        </>
      )}
    </div>
  );
}

function CanvasApp({
  ctx,
  placement,
  appRoot,
  openingApp,
  openRequest,
  cancelAppOpen,
  focused,
  visible,
  onTitle,
}: LiveProps & { appRoot: string }) {
  const { workspaceId, report } = ctx;
  const [review, setReview] = useState(false);
  function showReview() {
    cancelAppOpen?.();
    setReview(true);
  }
  const [approvals, changed] = useState(0);
  const site = useWorkspaceQuery(useWorkspaceSession(), {
    key: appRoot,
    load: () => bridge().getSitePackage({ workspaceId, path: appRoot }),
  });
  const title = site.value?.root === appRoot ? site.value.title : basenameOf(appRoot);
  // Name the heading once the app answers, so it never shows the folder first.
  const known = site.value !== undefined || site.error !== null;
  useEffect(() => void (known && onTitle?.(title)), [known, onTitle, title]);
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
    openRequest,
    visible,
    focused,
    approvals,
    holdFocus: review,
    onOpenFile: (path) => ctx.open({ kind: "file", path }),
    onOpenCollection: ({ datasetPath: path, datasetId, tableId }) =>
      ctx.open({ kind: "table", path, datasetId, tableId }),
    onOpenAccess: showReview,
    onAgentSetup: (agentId) => ctx.openSettings(agentId ? { agentId } : "add"),
    onOpenChat: (channelId) => ctx.openChat?.({ channelId }),
    reportError: report,
    notices: {
      report: ({ message, cause, retry }) => report(message, cause, retry),
      appNotice: ({ message, detail }) => report(`${title}: ${message}`, detail),
      clear() {},
    },
  });
  const lastOpen = useRef<OpenAppRequest | undefined>(undefined);
  // Wait for this placement's lookup. A restore or retry carries no Open request.
  useEffect(() => {
    const fresh = lastOpen.current !== openingApp;
    lastOpen.current = openingApp;
    if (!openingApp || openingApp.root !== appRoot || !visible || review) return;
    if (view.state.status === "checking") return;
    // Library Open can revisit a failed widget after the person has fixed the page.
    if (fresh && view.state.status === "failed") {
      view.relaunch();
      return;
    }
    if (view.state.status === "temporary") openingApp.consume(view.openSession);
    else if (view.state.status === "unapproved" && !view.state.ended)
      openingApp.consume((current) => openStandaloneApp(workspaceId, appRoot, current));
    else openingApp.consume();
  }, [
    openingApp,
    appRoot,
    visible,
    review,
    workspaceId,
    view.state,
    view.openSession,
    view.relaunch,
  ]);
  const temporary = view.state.status === "open" && view.state.temporary;
  const automatic = view.state.status === "open" && view.state.autoUpdate;
  const launch = view.state.status === "open" ? view.state.launch : undefined;
  const started = useRef<number | undefined>(undefined);
  const { framed, liveReload, toggleLiveReload } = view;
  useEffect(() => {
    if (!automatic || !framed || started.current === launch) return;
    started.current = launch;
    if (!liveReload) void toggleLiveReload();
  }, [automatic, framed, launch, liveReload, toggleLiveReload]);
  const source = useReviewStatus(
    workspaceId,
    appRoot,
    visible && !review && !liveReload && !temporary && view.state.status === "open",
  );
  const canLiveReload = view.state.status === "open" && view.state.liveReload;
  const canVisitors = view.state.status === "open" && view.state.visitors;
  const menuEntries = useMemo<MenuEntry[]>(() => {
    const entries: MenuEntry[] = [];
    if (canLiveReload) {
      entries.push({
        id: "app-live-reload",
        label: "Live reload",
        checked: view.liveReload,
        onSelect: view.toggleLiveReload,
      });
    }
    if (canVisitors) {
      if (entries.length > 0) entries.push("separator");
      entries.push({ section: "View as" });
      const choices: Array<{ id: AppViewVisitor | undefined; label: string }> = [
        { id: undefined, label: "You" },
        { id: "signedOut", label: "Signed-out visitor" },
        { id: "a", label: "Visitor A" },
        { id: "b", label: "Visitor B" },
      ];
      for (const choice of choices) {
        entries.push({
          id: `app-view-as-${choice.id ?? "owner"}`,
          label: choice.label,
          checked: view.visitor === choice.id,
          onSelect: () => view.viewAs(choice.id),
        });
      }
    }
    return entries;
  }, [
    canLiveReload,
    canVisitors,
    view.liveReload,
    view.toggleLiveReload,
    view.visitor,
    view.viewAs,
  ]);
  const visitorLabel =
    view.visitor === "signedOut"
      ? "Signed-out visitor"
      : view.visitor === "a"
        ? "Visitor A"
        : view.visitor === "b"
          ? "Visitor B"
          : null;
  // A paused reload already shows as the app's own banner below.
  const reloadWords =
    view.liveReload && view.liveIssue?.kind !== "review" ? "Live reload on" : null;
  return (
    <div className="cv-live">
      <WidgetMenuItems entries={menuEntries} />
      {temporary && (
        <div className="cv-app-ended justify-between border-b border-line px-3 py-1.5 text-[12px]">
          <span>This session only</span>
          <button type="button" onClick={view.relaunch}>
            Close app
          </button>
        </div>
      )}
      {((reloadWords && !automatic) || visitorLabel) && (
        <div
          role="status"
          data-testid="canvas-app-mode-bar"
          className="cv-app-ended justify-between border-b border-line px-3 py-1.5 text-[12px]"
        >
          <span className="truncate text-muted">
            {[visitorLabel && `Viewing as ${visitorLabel}`, reloadWords]
              .filter(Boolean)
              .join(" · ")}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {visitorLabel && (
              <button type="button" onClick={() => view.viewAs(undefined)}>
                Exit preview
              </button>
            )}
            {view.liveReload && (
              <button type="button" onClick={view.toggleLiveReload}>
                Turn off
              </button>
            )}
          </span>
        </div>
      )}
      {view.state.status === "open" && !view.liveReload && source?.status === "changed" && (
        <button type="button" className="cv-row justify-center" onClick={showReview}>
          Update app
        </button>
      )}
      {view.ended && (
        <div role="status" className="cv-app-ended">
          Connection lost
          <button onClick={view.relaunch}>Reload app</button>
        </div>
      )}
      {view.state.status === "unapproved" && !view.state.ended && visible && !review ? (
        openingApp ? (
          <p role="status" className="p-5">
            Opening…
          </p>
        ) : (
          <OpenApp
            ctx={ctx}
            appRoot={appRoot}
            details={showReview}
            opened={() => changed((count) => count + 1)}
          />
        )
      ) : view.state.status === "failed" && view.state.canKeep ? (
        <div className="cv-app-ended flex-1 flex-col p-4 text-center" role="status">
          {view.state.message}
          <KeepTablesHere ctx={ctx} onKept={view.relaunch} />
        </div>
      ) : (
        <AppViewBody view={view} onReview={showReview} />
      )}
      {review &&
        createPortal(
          <LazyOwnerAppReviewDialog
            workspaceId={workspaceId}
            appRoot={appRoot}
            title={title}
            reportError={report}
            onLocalChange={() => changed((count) => count + 1)}
            onCollectionsChange={ctx.refresh}
            visible={visible}
            onClose={() => setReview(false)}
            onReopen={showReview}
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
      a.openingApp === b.openingApp &&
      a.openRequest === b.openRequest &&
      a.cancelAppOpen === b.cancelAppOpen &&
      a.expanded === b.expanded &&
      a.focused === b.focused &&
      a.visible === b.visible &&
      same([
        "workspaceId",
        "appEdits",
        "channel",
        "settings",
        "title",
        "notice",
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
      a.offerHistory === b.offerHistory &&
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
      offerHistory: props.offerHistory,
      value: tableView(placement.id, JSON.parse(viewKey || "null") ?? undefined),
      change: (view: CollectionTableView, defer?: DateChoice) =>
        changeView?.(placement.id, savedView(view), defer),
    }),
    [compact, placement.id, viewKey, changeView, props.offerHistory],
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
          directFieldChanges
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
