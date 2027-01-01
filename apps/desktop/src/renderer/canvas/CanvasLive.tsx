import { useFileViewHost } from "../fileViewHost";
import {
  FILE_TABLE_GROUP,
  requestTransactionalRecordFocus,
} from "../collections/transactionalRecordFocus";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import type { AppDatasetCapability } from "@dohc/security-contract/dataset";
import { Clock, CopyPlus, RefreshCw } from "lucide-react";
import { AppViewBody, useAppView } from "../AppView";
import type { AppViewVisitor } from "../../ipc/bridgeContract";
import { AppInspectionError, readAppInspectionError, withErrorWords } from "../../ipc/errorWords";
import { ShellErrorReporter, ShellNoticeClear } from "../shell/useShellError";
import { bridge } from "../bridge";
import { pendingEditorDraftPaths } from "../pendingEditorDrafts";
import { retainedOrphanedDraftPaths } from "../orphanedDrafts";
import { refuseWidget } from "../reducedMotion";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { useRequestSequence } from "../useRequestSequence";
import { basenameOf, isDatasetDescriptor } from "../path";
import { createActivityCoalescer } from "../workspaceActivityCoalescer";
import { PreloadableFallback } from "../preloadableLazy";
import { preloadableDialog } from "../DialogBoundary";
import { AccountGate } from "../AccountGate";
import { LazyTransactionalCollection } from "../shell/lazyViews";
import type { MenuEntry } from "../ui/Menu";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { KeepTablesHere, useKeepTablesHere } from "./keepTablesHere";
import { LazyOwnerAppReviewDialog } from "./lazyModals";
import { useReviewStatus } from "./useReviewStatus";
import { useRoomAgentId } from "./CanvasRoom";
import { CanvasListLinks } from "./CanvasListLinks";
import type { DateChoice } from "../collections/calendarDateChoice";
import { isMain } from "../../canvasLayout";
import { appVersion, savedView, tableView } from "./canvasPlacement";
import { WidgetMenuItems } from "./WidgetSettings";
import type { CollectionTableView } from "../collectionTableViews";
import type { CanvasContext, Placement } from "./types";
import "./add.css";

const UseWithList = preloadableDialog(
  () => import("./UseWithList").then((module) => module.UseWithList),
  "Use with another list",
);

export type OpenAppRequest = {
  key: string;
  root: string;
  consume: (start?: (current: () => boolean) => Promise<void>) => void;
};

// How long a source check waits for an app's automatic live reload to start.
const LIVE_RELOAD_START_MS = 10_000;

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
  claimFirstRow?: () => boolean;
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

const uses = {
  read: "Read records from",
  create: "Add records to",
  edit: "Edit records in",
  delete: "Delete records from",
};

// Every action the app asks for, changes first. Custom code can do more than its fields say, so it shows its label.
function appUses(lists: readonly AppDatasetCapability[]) {
  const lines = new Map<string, { text: string; detail: string; readOnly: boolean }>();
  for (const { datasetId, name, alias, operations } of lists) {
    const twin = lists.some((other) => other.datasetId !== datasetId && other.name === name);
    for (const { display, readOnly, name: operation } of operations) {
      const list =
        name + (twin && alias ? ` (${alias})` : "") + (display?.table ? " · " + display.table : "");
      const line =
        !display || display.kind === "action"
          ? {
              text: `Run "${display?.label ?? operation}" in ${list}`,
              detail: readOnly ? "Reads only" : "Changes data",
              readOnly,
            }
          : { text: `${uses[display.kind]} ${list}`, detail: display.fields.join(", "), readOnly };
      lines.set(JSON.stringify([datasetId, line]), line);
    }
  }
  return [...lines].toSorted(([, a], [, b]) => Number(a.readOnly) - Number(b.readOnly));
}

function OpenApp({
  ctx,
  appRoot,
  versionId,
  title,
  details,
  opened,
}: {
  ctx: CanvasContext;
  appRoot: string;
  versionId?: string;
  title: string;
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
    // Only Main's app opens from its widget. Another version's preview goes through App access.
    manual: !isMain(versionId),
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
      if (result.kind !== "openingAccess") return null;
      const lists = result.capabilities.filter((value) => value.kind === "dataset");
      // Anything this widget can't list goes through App access.
      return lists.length === result.capabilities.length ? { ...result, lists } : null;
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
  const edit = async (
    text: string,
    expectedContentHash: string,
    card: Element | null,
    undo?: string,
  ) => {
    if (!appEdits?.live.current || appEdits.pending.has(appRoot)) return;
    if (
      pendingEditorDraftPaths(workspaceId).includes(relativePath) ||
      retainedOrphanedDraftPaths(workspaceId).includes(relativePath)
    ) {
      refuseWidget(card);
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
        refuseWidget(card);
        ctx.report("The page changed. Check " + relativePath + " before trying again.", null);
      } else if (undo !== undefined) {
        ctx.notice(
          "Added the first line to " + relativePath + ".",
          () => void edit(undo, saved.contentHash, card),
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
  const addDoctype = (event: MouseEvent<HTMLButtonElement>) => {
    if (!repair || busy) return;
    const { text, contentHash } = repair;
    const newline = text.match(/\r\n?|\n/)?.[0] ?? "\n";
    const fixed = text.replace(/^\uFEFF?/, (bom) => bom + "<!doctype html>" + newline);
    void edit(fixed, contentHash, event.currentTarget.closest(".cv-card"), text);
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
  const lines = value && appUses(value.lists);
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
          ) : (
            <>
              <h3 className="m-0 truncate text-base font-medium text-ink" title={title}>
                {title}
              </h3>
              {lines ? (
                <ul
                  data-testid="app-access"
                  className="m-0 mt-2 flex list-none flex-col gap-2 p-0 text-sm text-ink"
                >
                  {lines.map(([key, { text, detail }]) => (
                    <li key={key} className="wrap-anywhere">
                      {text}
                      {detail && <span className="block text-muted">{detail}</span>}
                    </li>
                  ))}
                  <li>
                    {lines.length
                      ? "It can send what it receives to other websites."
                      : "This app can use the internet."}
                  </li>
                </ul>
              ) : (
                <p className="mt-2 text-sm">Choose what this app can use before it opens.</p>
              )}
            </>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {repair ? (
              <>
                <PrimaryButton disabled={busy} onClick={addDoctype}>
                  Add missing line
                </PrimaryButton>
                <SecondaryButton disabled={busy} onClick={() => void retry()}>
                  Try again
                </SecondaryButton>
              </>
            ) : problem ? (
              <PrimaryButton disabled={busy} onClick={() => void retry()}>
                Try again
              </PrimaryButton>
            ) : lines ? (
              <PrimaryButton onClick={() => void open()} disabled={busy}>
                {opening ? "Opening…" : lines.length ? "Allow and open" : "Open app"}
              </PrimaryButton>
            ) : (
              <PrimaryButton disabled={busy} data-testid="app-view-review" onClick={details}>
                App access
              </PrimaryButton>
            )}
          </div>
        </>
      )}
    </div>
  );
}

const visitors: Array<{ id: AppViewVisitor | undefined; label: string }> = [
  { id: undefined, label: "You" },
  { id: "signedOut", label: "Signed-out visitor" },
  { id: "a", label: "Visitor A" },
  { id: "b", label: "Visitor B" },
];

function CanvasApp({
  ctx,
  placement,
  appRoot,
  versionId,
  openingApp,
  openRequest,
  cancelAppOpen,
  focused,
  visible,
  onTitle,
}: LiveProps & { appRoot: string; versionId?: string }) {
  const { workspaceId, report } = ctx;
  const [review, setReview] = useState<"current" | "choose" | null>(null);
  function showReview() {
    cancelAppOpen?.();
    setReview("current");
  }
  const [approvals, changed] = useState(0);
  // directOpen is limited to a private canvas in a local home on Main.
  const privateMain = !!ctx.directOpen && !ctx.openVersion && isMain(versionId);
  const site = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([appRoot, privateMain, approvals]),
    load: () =>
      bridge().getSitePackage({
        workspaceId,
        path: appRoot,
        ...(privateMain && { includeDeclaredCollections: true, expectedVersionId: "main" }),
      }),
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
  const reportFailure = useContext(ShellErrorReporter);
  const clearNotice = useContext(ShellNoticeClear);
  const openTable = useFileViewHost(workspaceId)?.openTable;
  const view = useAppView({
    workspaceId,
    appRoot,
    versionId: versionId ?? "main",
    canvasPlacementId: placement.id,
    agentId: roomAgentId,
    enabled: true,
    openRequest,
    visible,
    focused,
    approvals,
    holdFocus: !!review,
    onOpenFile: (path) => ctx.open({ kind: "file", path }),
    onOpenCollection: ({ datasetPath, datasetId, tableId, history, recordKey }) => {
      if (!openTable || (!history && !recordKey)) {
        ctx.open({ kind: "table", path: datasetPath, datasetId, tableId });
        return;
      }
      if (!openTable(datasetPath, tableId)) return;
      requestTransactionalRecordFocus({
        workspaceId,
        datasetPath,
        tableId,
        expectedDatasetId: datasetId,
        targetGroupId: FILE_TABLE_GROUP,
        lookup: recordKey ? { kind: "key", recordKey } : { kind: "history" },
        edit: !!recordKey,
      });
    },
    onOpenAccess: showReview,
    onAgentSetup: (agentId) => ctx.openSettings(agentId ? { agentId } : "add"),
    onOpenChat: (channelId) => ctx.openChat?.({ channelId }),
    reportError: report,
    notices: {
      report: (failure) => {
        const { message, cause, retry, identity, details, action } = failure;
        if (reportFailure) {
          reportFailure(
            cause === undefined ? failure : { ...failure, message: withErrorWords(message, cause) },
          );
        } else {
          report(message, cause, retry, identity, details, action);
        }
      },
      appNotice: ({ message, detail }) => report(`${title}: ${message}`, detail),
      clear: (identity) => clearNotice?.(identity),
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
    else if (view.state.status === "unapproved" && !view.state.ended && isMain(versionId))
      openingApp.consume((current) => openStandaloneApp(workspaceId, appRoot, current));
    else openingApp.consume();
  }, [
    openingApp,
    appRoot,
    versionId,
    visible,
    review,
    workspaceId,
    view.state,
    view.openSession,
    view.relaunch,
  ]);
  const temporary = view.state.status === "open" && view.state.temporary;
  const automatic = view.state.status === "open" && view.state.autoUpdate;
  const launch = view.state.status === "open" ? view.state.launch : 0;
  const started = useRef(0);
  // The latest launch whose automatic live reload has answered or run out of time, whether it turned on or not. An
  // earlier launch can answer after a later one has run out of time.
  const [answered, setAnswered] = useState(0);
  const { framed, liveReload, toggleLiveReload } = view;
  useEffect(() => {
    if (!automatic || !framed || started.current === launch) return;
    started.current = launch;
    void (async () => {
      if (!liveReload) await toggleLiveReload();
      setAnswered((latest) => Math.max(latest, launch));
    })();
  }, [automatic, framed, launch, liveReload, toggleLiveReload]);
  // An app whose page never finishes loading never starts live reload, so its changes still need the check.
  useEffect(() => {
    if (!automatic) return;
    const timer = setTimeout(() => setAnswered(launch), LIVE_RELOAD_START_MS);
    return () => clearTimeout(timer);
  }, [automatic, launch]);
  // Live reload keeps its own watch on the source. A check while it starts would scan the whole home for nothing and
  // hold up the other apps still opening.
  const reloading = liveReload || (automatic && answered !== launch);
  const source = useReviewStatus(
    workspaceId,
    appRoot,
    visible && !review && !reloading && !temporary && view.state.status === "open",
    versionId,
  );
  const canLiveReload = view.state.status === "open" && view.state.liveReload;
  const canVisitors = view.state.status === "open" && view.state.visitors;
  // The declaration is only a hint for the menu. The picker checks the saved
  // approval independently, including when live reload is watching.
  const canCopy =
    privateMain &&
    view.state.status === "open" &&
    !temporary &&
    !view.visitor &&
    site.value?.authority?.kind === "workspace" &&
    site.value.root === appRoot &&
    site.value.declaredCollections?.datasetPaths.length === 1;
  const hint =
    visible && focused && canCopy && !review && source?.status !== "changed" && !view.liveIssue;
  const {
    value: matches,
    pending: checkingMatches,
    error: matchesError,
    retry: checkMatches,
  } = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([ctx.versionEpoch, appRoot, hint, approvals, launch]),
    manual: !hint,
    load: async (signal) => {
      const { findMatches } = await import("./UseWithList");
      signal.throwIfAborted();
      return findMatches(workspaceId, appRoot, signal);
    },
  });
  useEffect(() => {
    if (!hint) return;
    // A list can be created or its fields edited while the app stays focused.
    // Row edits don't change which lists the app can use.
    const changes = createActivityCoalescer(() => void checkMatches());
    const stopFiles = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== workspaceId) return;
      if (!event.paths || event.paths.some(isDatasetDescriptor)) changes.schedule();
    });
    const stopRules = bridge().onCollectionRulesChanged((event) => {
      if (event.workspaceId === workspaceId) changes.schedule();
    });
    return () => {
      stopFiles();
      stopRules();
      changes.cancel();
    };
  }, [hint, workspaceId, checkMatches]);
  // A copy belongs to the private canvas and Main session that started it.
  useLayoutEffect(() => {
    setReview((active) => (active === "current" ? active : null));
  }, [workspaceId, appRoot, ctx.versionEpoch, visible, privateMain]);
  const menuEntries = useMemo<MenuEntry[]>(() => {
    const entries: MenuEntry[] = [];
    if (canCopy)
      entries.push({
        id: "app-with-list",
        label: "Use with another list…",
        icon: <CopyPlus size={15} />,
        onSelect: () => setReview("choose"),
      });
    if (temporary) entries.push({ id: "app-close", label: "Close app", onSelect: view.relaunch });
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
      for (const choice of visitors) {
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
    canCopy,
    temporary,
    view.relaunch,
    canLiveReload,
    canVisitors,
    view.liveReload,
    view.toggleLiveReload,
    view.visitor,
    view.viewAs,
  ]);
  const visitorLabel = view.visitor && visitors.find(({ id }) => id === view.visitor)?.label;
  // A paused reload already shows as the app's own banner below.
  const mark = temporary
    ? { label: "This session only", Icon: Clock }
    : view.liveReload && !automatic && view.liveIssue?.kind !== "review"
      ? { label: "Live reload on", Icon: RefreshCw }
      : null;
  // The mark sits in the widget's head, clear of the app and outside the title that names the widget.
  const root = useRef<HTMLDivElement>(null);
  const [head, setHead] = useState<Element | null>(null);
  useLayoutEffect(
    () => setHead(root.current?.closest(".cv-card")?.querySelector(".cv-grip") ?? null),
    [],
  );
  return (
    <div className="cv-live" ref={root}>
      <WidgetMenuItems entries={menuEntries} />
      {mark &&
        head &&
        createPortal(
          <span
            role="img"
            aria-label={mark.label}
            title={mark.label}
            className="ml-1.5 shrink-0 opacity-60"
          >
            <mark.Icon size={13} aria-hidden />
          </span>,
          head,
        )}
      {hint &&
        !checkingMatches &&
        matchesError === null &&
        matches &&
        matches.length > 0 &&
        head?.parentElement &&
        createPortal(
          <button
            className="cv-list-matches"
            type="button"
            title={
              "Check whether you can use a copy with " +
              matches.slice(0, 3).join(", ") +
              (matches.length > 3 ? "…" : "")
            }
            onClick={() => setReview("choose")}
          >
            <CopyPlus size={15} aria-hidden /> {matches.length} matching{" "}
            {matches.length === 1 ? "list" : "lists"}
          </button>,
          head.parentElement,
        )}
      {visitorLabel && (
        <div
          role="status"
          data-testid="canvas-app-mode-bar"
          className="cv-app-ended justify-between border-b border-line px-3 py-1.5 text-[12px]"
        >
          <span className="truncate text-muted">Viewing as {visitorLabel}</span>
          <button type="button" onClick={() => view.viewAs(undefined)}>
            Exit preview
          </button>
        </div>
      )}
      {view.state.status === "open" && !view.liveReload && source?.status === "changed" && (
        <button type="button" className="cv-row justify-center" onClick={showReview}>
          Review update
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
            versionId={versionId}
            title={title}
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
      {review === "choose" &&
        privateMain &&
        visible &&
        createPortal(
          <UseWithList
            key={JSON.stringify([workspaceId, appRoot, ctx.versionEpoch])}
            ctx={ctx}
            appRoot={appRoot}
            title={title}
            onClose={() => setReview(null)}
            onCopy={(copy) => {
              cancelAppOpen?.();
              setReview(null);
              ctx.refresh();
              // Only the new widget presents the request. A failed placement
              // can be retried without asking for access or making another copy.
              ctx.open({ kind: "app", path: copy.root });
            }}
          />,
          document.body,
        )}
      {review === "current" &&
        createPortal(
          <LazyOwnerAppReviewDialog
            // A review belongs to one version's app. Another version starts over, and this one's is cancelled.
            key={appRoot}
            workspaceId={workspaceId}
            appRoot={appRoot}
            version={appVersion(versionId, ctx.openVersion)}
            title={title}
            reportError={report}
            onLocalChange={() => changed((count) => count + 1)}
            onCollectionsChange={ctx.refresh}
            visible={visible}
            onClose={() => setReview(null)}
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
      x.versionId === y.versionId &&
      a.openingApp === b.openingApp &&
      a.openRequest === b.openRequest &&
      a.cancelAppOpen === b.cancelAppOpen &&
      a.focused === b.focused &&
      a.visible === b.visible &&
      same([
        "workspaceId",
        "appEdits",
        "channel",
        "settings",
        "notice",
        "report",
        "refresh",
        "open",
        "openSettings",
        "openChat",
        "openVersion",
        "versionEpoch",
        "directOpen",
      ])
    );
  if (x?.kind === "table" && y?.kind === "table")
    return (
      x.path === y.path &&
      x.datasetId === y.datasetId &&
      x.tableId === y.tableId &&
      x.recordId === y.recordId &&
      JSON.stringify(x.view) === JSON.stringify(y.view) &&
      compactFor(a) === compactFor(b) &&
      a.offerHistory === b.offerHistory &&
      a.claimFirstRow === b.claimFirstRow &&
      same([
        "workspaceId",
        "files",
        "canvasTitles",
        "report",
        "notice",
        "refresh",
        "open",
        "openSettings",
        "changeView",
        "channel",
        "directOpen",
        "versionEpoch",
        "openVersion",
      ])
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
  const table = source?.kind === "table" ? source : undefined;
  const list = useMemo(
    () =>
      table && {
        kind: "table" as const,
        path: table.path,
        datasetId: table.datasetId,
        tableId: table.tableId,
      },
    [table?.path, table?.datasetId, table?.tableId],
  );
  // Saved search, filters and sort live in the view too, so key on all of it.
  const viewKey = source?.kind === "table" ? JSON.stringify(source.view ?? null) : "";
  const placementView = useMemo(
    () =>
      list && table?.recordId === undefined
        ? {
            compact,
            offerHistory: props.offerHistory,
            claimFirstRow: props.claimFirstRow,
            addRecordToCanvas: (recordId: string | number, title: string) =>
              open({ ...list, recordId, name: title }),
            value: tableView(placement.id, JSON.parse(viewKey || "null") ?? undefined),
            change: (view: CollectionTableView, defer?: DateChoice) =>
              changeView?.(placement.id, savedView(view), defer),
            openBeside:
              changeView && !ctx.openVersion
                ? (view: CollectionTableView) =>
                    open({ ...list, view: savedView(view) }, undefined, { beside: placement.id })
                : undefined,
          }
        : undefined,
    [
      list,
      table?.recordId,
      open,
      compact,
      placement.id,
      viewKey,
      changeView,
      ctx.openVersion,
      props.offerHistory,
      props.claimFirstRow,
    ],
  );
  const onOpenFile = useCallback((path: string) => open({ kind: "file", path }), [open]);
  const report = ctx.report;
  const onListError = useCallback(
    (message: string, cause: unknown, retry?: (() => void) | null, identity?: string) =>
      report(message, cause, retry, identity),
    [report],
  );
  const onFormCreated = useCallback((path: string) => open({ kind: "app", path }), [open]);
  const openSettings = ctx.openSettings;
  const onOpenScheduleSettings = useCallback(() => openSettings("automations"), [openSettings]);
  if (source?.kind === "app")
    return (
      // Another version's copy starts over, so no open, review or approval carries across.
      <CanvasApp
        key={JSON.stringify([placement.id, source.versionId])}
        {...props}
        appRoot={source.path}
        versionId={source.versionId}
      />
    );
  if (source?.kind !== "table" || !list) return null;
  const record =
    source.recordId === undefined
      ? undefined
      : {
          id: source.recordId,
          openList: () => open(list),
          onTitle,
        };
  return (
    <div className="cv-live cv-live-table">
      <CanvasListLinks ctx={ctx}>
        <AccountGate pending={<p role="status">Loading…</p>}>
          <PreloadableFallback fallback={<p role="status">Loading…</p>}>
            <LazyTransactionalCollection
              key={JSON.stringify([source.recordId])}
              workspaceId={ctx.workspaceId}
              datasetPath={source.path}
              expectedDatasetId={source.datasetId}
              onKeepCollections={busy ? undefined : keep}
              tableId={source.tableId}
              placementView={placementView}
              canvasRecord={record}
              directFieldChanges={!record}
              onError={onListError}
              onTitle={record ? undefined : onTitle}
              onNotice={ctx.notice}
              onLifecycleChanged={ctx.refresh}
              onOpenFile={onOpenFile}
              onFormCreated={onFormCreated}
              onOpenScheduleSettings={onOpenScheduleSettings}
            />
          </PreloadableFallback>
        </AccountGate>
      </CanvasListLinks>
    </div>
  );
}, sameLive);
