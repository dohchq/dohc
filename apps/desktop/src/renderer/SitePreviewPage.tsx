import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Columns2,
  ExternalLink,
  FolderCode,
  Globe2,
  Link as LinkIcon,
  RefreshCcw,
  Share2,
  Square,
  RefreshCcwDot,
  Terminal,
  UserRound,
  X,
} from "lucide-react";
import { needsBuiltArtifact } from "@dohc/workspace-core";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import {
  EmptyState,
  IconButton,
  Pill,
  PrimaryButton,
  ROW_PRESS,
  SecondaryButton,
} from "./ui/controls";
import { CopyButton } from "./ui/CopyButton";
import { ObjectGlyph } from "./ui/KindGlyph";
import { MENU_SEPARATOR, Menu, type MenuEntry } from "./ui/Menu";
import { PendingState } from "./ui/PendingState";
import { hasBlockingModal } from "./modalFocus";
import {
  APP_PREVIEW_VISITORS,
  previewRunsAppCode,
  type AppViewVisitor,
  type EngineMomentRecord,
  type SitePackageInfo,
  type SitePreviewMode,
  type StartSitePreviewResult,
  type WorkspaceSettingsResult,
} from "../ipc/bridgeContract";
import { bridge } from "./bridge";
import { matchesShortcut, shortcutText } from "../shortcuts/shortcutRegistry";
import { openLinkExternally } from "./linkActivation";
import { isLoopbackOrigin } from "../security/loopback";
import { APP_CHECK_FALLBACK_MESSAGE } from "./appCopy";
import { AppReviewCollectionContext } from "./appReviewCollectionContext";
import { IslandUpdateButton, type IslandUpdate } from "./IslandUpdate";
import { OwnerAppPublication, type AppRecords } from "./OwnerAppPublication";
import { AppInspectorDrawer } from "./AppInspectorDrawer";
import { AppViewBody, useAppView, type AppViewNotices } from "./AppView";
import { IslandArrival } from "./IslandArrival";
import { ipcErrorMessage } from "./ipcError";
import { useDocumentVisible } from "./documentVisible";
import { isWorkspaceRestricted, withErrorWords } from "../ipc/errorWords";
import { RestrictedModeState, TRUST_READ_FAILED_MESSAGE } from "./RestrictedMode";
import { useWorkspaceTrust } from "./useWorkspaceTrust";
import {
  availableModes,
  modeLabel,
  preferredMode,
  rememberMode,
  type WorkspacePreviewMode,
} from "./previewModes";
import { cornerTime, relativeTime } from "./relativeTime";
import {
  MomentAuthor,
  OriginMark,
  engineMomentAuthorName,
  engineOriginLabel,
} from "./workbench/EngineHistory";
import { useLatestEngineMoments } from "./workbench/PageProvenanceStrip";

const APP_BUILD_OUTPUT_DIRS = ["dist", "build", "out"] as const;

export function pickAppProvenanceMoment(
  moments: readonly EngineMomentRecord[],
  siteRoot: string,
): EngineMomentRecord | undefined {
  const prefix = siteRoot && siteRoot !== "." ? `${siteRoot}/` : "";
  const isBuildOutput = (path: string) => {
    const rel = prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
    return APP_BUILD_OUTPUT_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`));
  };
  return moments.find((moment) => !isBuildOutput(moment.path)) ?? moments[0];
}

// Quiet, post-paint provenance cue inside the 36px App header. Mounted only when
// History is enabled for an active-version workspace App (including received shares,
// excluding shared-with-me/ mounts and version preview tabs).
function AppProvenanceCue(props: {
  workspaceId: string;
  siteRoot: string;
  appTitle: string;
  visible: boolean;
  refreshKey?: number | undefined;
  notices?: AppViewNotices | undefined;
  onOpenAppHistory?: ((pathPrefix: string | null, label: string) => void) | undefined;
}) {
  const pathPrefix = props.siteRoot && props.siteRoot !== "." ? props.siteRoot : undefined;
  const { moments } = useLatestEngineMoments({
    workspaceId: props.workspaceId,
    queryKey: JSON.stringify(["app-provenance-moments", props.workspaceId, pathPrefix ?? null]),
    pathPrefix,
    limit: 10,
    enabled: true,
    visible: props.visible,
    refreshKey: props.refreshKey,
    noticeIdentity: `app-provenance-moments:${props.siteRoot}`,
    noticeMessage: "dohc could not check the latest change to this app.",
    notices: props.notices,
  });
  const moment = pickAppProvenanceMoment(moments, props.siteRoot);
  if (!moment) return null;
  const name = engineMomentAuthorName(moment) ?? engineOriginLabel(moment.origin);
  return (
    <button
      type="button"
      data-testid="app-provenance-change"
      title={`Show history for ${props.appTitle} · ${name} · ${relativeTime(moment.recordedAtMs)} · ${fileDisplayName(moment.path)}`}
      aria-label={`Latest change to ${props.appTitle}, ${name}, ${relativeTime(moment.recordedAtMs)}. Show app history`}
      onClick={() => props.onOpenAppHistory?.(pathPrefix ?? null, props.appTitle)}
      className={`inline-flex h-6 min-w-0 max-w-[220px] shrink cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-[12px] text-muted hover:bg-hover hover:text-ink dohc-focus-row ${ROW_PRESS}`}
    >
      <MomentAuthor moment={moment} fallback={<OriginMark moment={moment} />} />
      <span className="hidden min-w-0 truncate @[940px]:inline">
        {name} · {cornerTime(moment.recordedAtMs)}
      </span>
    </button>
  );
}

// How long the island's picture waits for the app's frame, so the bootstrap page's own error words still show.
export const ARRIVAL_ALONE_MS = 3_000;
// How long it stays once that frame loads, while the island draws the same scene.
export const ARRIVAL_DRAW_MS = 300;
const APP_MISSING_MESSAGE = "This app is no longer part of the workspace.";
// Shown through the shell's error hook, with Try again.
const SHARE_BUILD_REPLACED_MESSAGE =
  "dohc did not share this app. Another view started its preview again before the build finished.";
const NO_SHARE_OUTPUT_MESSAGE = "This app has no static entry file or build output to share.";
const SHARE_LINK_SECRET = {
  what: "the share link",
  again: "Open Review app to copy it again.",
} as const;

export function sourceEntryPathForSite(site: SitePackageInfo | null): string | null {
  if (!site || site.authority.kind !== "workspace") return null;
  if (site.entryPath) return site.entryPath;
  if (site.packagePath) return site.packagePath;
  if (site.configPath) return site.configPath;
  if (site.shareManifest.ok) return site.shareManifest.manifest.entryPath;
  return site.sourceFiles[0] ?? null;
}

function validShareUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.toString();
}

type LoadState =
  | { status: "loading" }
  | {
      status: "ready";
      site: SitePackageInfo;
      defaultPreviewMode: WorkspacePreviewMode;
    }
  | { status: "missing" }
  | { status: "error"; message: string };

// Reference-stable no-op for the 1s dev-log poll: an unchanged log ring must
// keep the previous array so setState bails out instead of re-rendering the
// page every second. Compare every entry: once the ring is at its cap the
// length stays pinned, and multi-line chunks share one `at`, so length plus
// last entry alone can miss an interior shift.
function sameLogs(
  prev: StartSitePreviewResult["logs"],
  next: StartSitePreviewResult["logs"],
): boolean {
  return (
    prev.length === next.length &&
    prev.every((a, i) => {
      const b = next[i]!;
      return a.at === b.at && a.stream === b.stream && a.text === b.text;
    })
  );
}

export interface SiteShareTarget {
  paths: [string, ...string[]];
  label: string;
}

/**
 * Produces a relay selector containing the runnable browser artifact only.
 *
 * A manifest's paths are already required non-empty (entryPath), capped at
 * 100 (assets.max(99) plus entryPath), and unique — bridgeContract's
 * SiteShareManifest schema enforces all three, and main.ts's getSitePackage
 * handler parses every result through it before the renderer ever sees this
 * site. Nothing here needs to re-check what the IPC boundary already
 * guarantees.
 */
export function shareTargetForSite(site: SitePackageInfo): SiteShareTarget | null {
  if (site.authority.kind === "share") return null;
  if (!site.shareManifest.ok) return null;
  const manifest = site.shareManifest.manifest;
  return { paths: [manifest.entryPath, ...manifest.assets], label: site.title };
}

function formatMiB(bytes: number): string {
  const value = bytes / (1024 * 1024);
  return `${Number.isInteger(value) ? value : value.toFixed(1)} MiB`;
}

function shareRefusalMessage(
  result: Extract<SitePackageInfo["shareManifest"], { ok: false }>,
): string {
  if (result.reason === "byte-budget") {
    return `dohc scanned ${formatMiB(result.observedBytes)} for sharing, over the ${formatMiB(result.limitBytes)} limit. Reduce the app's referenced files and try again.`;
  }
  if (result.reason === "file-count") {
    return `dohc found ${result.observedFiles} files for sharing, over the ${result.limitFiles}-file limit. Remove referenced files and try again.`;
  }
  if (result.reason === "path-too-long") {
    return `dohc found a shared path of ${result.observedChars} characters, over the ${result.limitChars}-character limit: ${result.path}. Move the file to a shorter path and try again.`;
  }
  if (result.reason === "unreadable") {
    return `dohc could not read ${result.path}. Check that the file is readable, then try again.`;
  }
  if (result.reason === "non-file-reference") {
    return `dohc found a shared reference that is not a file: ${result.path}. Replace the reference, then try again.`;
  }
  return NO_SHARE_OUTPUT_MESSAGE;
}

export function SitePreviewPage(props: {
  compact?: boolean;
  workspaceId: string;
  siteRoot: string;
  // The Workshop Island update this app can take, shown beside Review.
  islandUpdate?: { update: IslandUpdate; refresh: () => void } | null;
  // A pinned app in the side panel, whose header already names the app.
  variant?: "panel";
  // Takes a pinned app whose folder no longer holds an app out of the sidebar.
  onUnpin?: () => void;
  sharedView?: boolean;
  onShowSource?: () => void;
  onOpenSourceBeside?: (path: string) => void;
  // Active authorized share URL if already known by the caller.
  shareUrl?: string | null;
  onShareSite?: (target: SiteShareTarget) => void;
  reportError?: (fallback: string, error: unknown, retry: (() => void) | null) => void;
  onOpenApp?: (siteRoot: string) => void;
  // Notices by identity, so a later success takes back an app's failure.
  notices?: AppViewNotices;
  onOpenCollection?: Parameters<typeof useAppView>[0]["onOpenCollection"];
  onAgentSetup?: Parameters<typeof useAppView>[0]["onAgentSetup"];
  onOpenChat?: Parameters<typeof useAppView>[0]["onOpenChat"];
  onOpenFile?: Parameters<typeof useAppView>[0]["onOpenFile"];
  // The tab shows this page. A hidden page stays mounted, so its app keeps running.
  visible?: boolean;
  // The tab is the focused group's active tab, so focus belongs in the app.
  focused?: boolean;
  // Changes each time the person presses this page's tab, which puts focus in the app.
  focusRequest?: number;
  onTitle?: (title: string) => void;
  title?: string | undefined;
  // Live icon and summary from the workspace's App list; `null` clears a removed
  // value immediately while `undefined` keeps whatever `getSitePackage` returned.
  icon?: string | null | undefined;
  summary?: string | null | undefined;
  onCollectionsChange?: () => void;
  onRunsAppView?: (runsAppView: boolean) => void;
  // The workspace's server connection, for Review app's Share links.
  access?: ComponentProps<typeof OwnerAppPublication>["access"];
  records?: AppRecords;
  version?: { id: string; name: string } | null;
  versionPending?: boolean;
  // Opens Review app prepared for Workspace members once the app loads, as after Promote.
  reviewForMembers?: boolean;
  onReviewForMembersOpened?: () => void;
  // Opens Review app once the app loads, as after Create and play.
  reviewOnOpen?: boolean;
  onReviewOnOpenShown?: () => void;
  // dohc is approving the app, as after Create and play, so the tab waits to open it. The island's opening scene
  // covers the page until the island draws its own; it calls onArrivalShown as it shows.
  approving?: boolean;
  onArrivalShown?: () => void;
  historyEnabled?: boolean;
  historyRefreshKey?: number;
  onOpenAppHistory?: (pathPrefix: string | null, label: string) => void;
}) {
  const versionPending = props.versionPending ?? false;
  const versionId = props.version?.id ?? "main";
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [preview, setPreview] = useState<StartSitePreviewResult | null>(null);
  const [previewLogs, setPreviewLogs] = useState<StartSitePreviewResult["logs"]>([]);
  const [logsOpen, setLogsOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [viewAsOpen, setViewAsOpen] = useState(false);
  const [frameLoaded, setFrameLoaded] = useState(false);
  const lastModeRef = useRef<SitePreviewMode | null>(null);
  const [runningMode, setRunningMode] = useState<SitePreviewMode | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Why the preview isn't currently running, when it isn't: the dev server
  // process exited on its own, or the user clicked Stop. The two are
  // mutually exclusive at any moment (starting a new preview clears
  // whichever one is set), so one field is the whole state instead of two
  // booleans that can only ever disagree by construction.
  const [idleReason, setIdleReason] = useState<"exited" | "stopped" | null>(null);
  // A preview that would run the app's code, held back because the workspace
  // is in Restricted Mode. Trusting the workspace starts it, or shares again
  // when sharing needed the build.
  const [blocked, setBlocked] = useState<{ mode: SitePreviewMode; share: boolean } | null>(null);
  // A failed read holds back only what runs app code, and says so with Try
  // again. The static preview never waits for trust.
  const reportTrustError = props.reportError;
  const trust = useWorkspaceTrust(props.workspaceId, !props.sharedView, (error, retry) =>
    reportTrustError?.(TRUST_READ_FAILED_MESSAGE, error, retry),
  );
  const trustedRef = useRef(trust.trusted);
  trustedRef.current = trust.trusted;
  // Counts changes to this app's approval on this device, from either
  // publication control, so the page entry reads the approval again.
  const [localApprovals, setLocalApprovals] = useState(0);
  const localApprovalChanged = useCallback(() => setLocalApprovals((value) => value + 1), []);
  const autoStartKeyRef = useRef<string | null>(null);
  const loadRequestRef = useRef(0);
  const previewStartRequestRef = useRef(0);
  const logsRequestRef = useRef(0);
  const shareRequestRef = useRef(0);
  const siteContextRef = useRef("");
  // This surface, among the tabs and pinned panels that can show one app's
  // preview. Main keeps the preview running while any of them shows it.
  const holderId = useRef(crypto.randomUUID()).current;
  // The newest start of this app's preview this surface has shown. Another
  // surface can start it again; main tells this one, and an older answer
  // never paints over a newer preview.
  const generationRef = useRef(0);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const siteContext = `${props.workspaceId}\0${versionId}\0${props.siteRoot}`;
  siteContextRef.current = siteContext;
  const reviewHost = useContext(AppReviewCollectionContext);
  const [reviewFor, setReviewFor] = useState<string | null>(null);

  const reloadSite = useCallback(async () => {
    const request = ++loadRequestRef.current;
    const requestContext = siteContext;
    const isCurrent = () =>
      request === loadRequestRef.current && requestContext === siteContextRef.current;
    shareRequestRef.current += 1;
    setLoad({ status: "loading" });
    setPreview(null);
    setPreviewLogs([]);
    setLogsOpen(false);
    previewStartRequestRef.current += 1;
    logsRequestRef.current += 1;
    generationRef.current = 0;
    setRunningMode(null);
    setIdleReason(null);
    setBlocked(null);
    autoStartKeyRef.current = null;
    try {
      const [site, workspaceResult] = await Promise.all([
        bridge().getSitePackage({
          workspaceId: props.workspaceId,
          path: props.siteRoot,
        }),
        bridge()
          .getWorkspaceSettings({ workspaceId: props.workspaceId })
          .catch((): WorkspaceSettingsResult | null => null),
      ]);
      if (!isCurrent()) return;
      setLoad(
        site
          ? {
              status: "ready",
              site,
              defaultPreviewMode: workspaceResult?.settings.sites.defaultPreviewMode ?? "auto",
            }
          : { status: "missing" },
      );
      setActionError(null);
    } catch (error) {
      if (!isCurrent()) return;
      setLoad({
        status: "error",
        // The pane shows only this line, so it says what failed itself.
        message: withErrorWords("dohc could not load this app.", error),
      });
    }
  }, [props.workspaceId, props.siteRoot, siteContext]);

  useEffect(() => {
    void reloadSite();
    return () => {
      loadRequestRef.current += 1;
      shareRequestRef.current += 1;
      logsRequestRef.current += 1;
    };
  }, [reloadSite]);

  useEffect(() => {
    if (versionPending) return;
    return () => {
      void bridge()
        .stopSitePreview({
          workspaceId: props.workspaceId,
          versionId,
          siteRoot: props.siteRoot,
          holderId,
        })
        .catch(() => undefined);
    };
  }, [holderId, props.workspaceId, props.siteRoot, versionId, versionPending]);

  // getSitePackage intentionally returns the deepest containing site for a
  // path (see requireExactSiteRoot's doc comment), so a stale tab whose own
  // root stopped being a detected site can still get back a detected
  // ANCESTOR above it — offering that ancestor's modes here would let this
  // tab start (or share) someone else's site under its own name. The exact
  // root match this checks is the same one prepareShare already requires
  // before sharing.
  const loaded = load.status === "ready" && load.site.root === props.siteRoot ? load.site : null;
  const liveTitle = props.title;
  const liveIcon = props.icon;
  const liveSummary = props.summary;
  const site = useMemo(() => {
    if (!loaded) return null;
    const nextTitle = liveTitle ?? loaded.title;
    const nextIcon = liveIcon === undefined ? loaded.icon : (liveIcon ?? undefined);
    const nextSummary = liveSummary === undefined ? loaded.summary : (liveSummary ?? undefined);
    if (nextTitle === loaded.title && nextIcon === loaded.icon && nextSummary === loaded.summary) {
      return loaded;
    }
    return { ...loaded, title: nextTitle, icon: nextIcon, summary: nextSummary };
  }, [loaded, liveTitle, liveIcon, liveSummary]);
  const declaresApp =
    props.siteRoot !== "" &&
    props.siteRoot !== "." &&
    !!site?.sourceFiles.includes(`${props.siteRoot}/app.publish.json`);
  const rawModes = useMemo(
    () => (site ? availableModes(site, props.sharedView) : []),
    [site, props.sharedView],
  );
  const needsPublication =
    !props.sharedView &&
    site?.authority.kind === "workspace" &&
    declaresApp &&
    rawModes.every((mode) => mode === "static");
  const modes = useMemo(() => (needsPublication ? [] : rawModes), [needsPublication, rawModes]);
  const onRunsAppView = props.onRunsAppView;
  useEffect(() => {
    if (load.status !== "loading") onRunsAppView?.(needsPublication);
  }, [onRunsAppView, load.status, needsPublication]);
  const [forMembers, setForMembers] = useState(false);
  const promoted = useRef(false);
  if (props.reviewForMembers) promoted.current = true;
  const reviewable = !props.sharedView && site?.authority.kind === "workspace" && !versionPending;
  const reviewOpen = reviewHost
    ? reviewHost.isReviewOpen(props.siteRoot, versionId)
    : reviewFor === siteContext;
  const setReviewOpen = useCallback(
    (open: boolean, promoteForMembers = false) => {
      if (reviewHost) {
        if (!open) {
          reviewHost.closeReview(props.siteRoot, versionId);
        } else if (site) {
          reviewHost.openReview({
            workspaceId: props.workspaceId,
            appRoot: props.siteRoot,
            versionId,
            title: site.title,
            localApproval: needsPublication ? "tab" : declaresApp ? "browser" : null,
            forMembers: promoteForMembers,
          });
        }
        return;
      }
      setReviewFor(open ? siteContext : null);
    },
    [
      declaresApp,
      needsPublication,
      props.siteRoot,
      props.workspaceId,
      reviewHost,
      site,
      siteContext,
      versionId,
    ],
  );
  useEffect(() => {
    if (!props.reviewForMembers || !reviewable || props.visible === false) return;
    setForMembers(true);
    setReviewOpen(true, true);
    props.onReviewForMembersOpened?.();
  }, [props.reviewForMembers, reviewable, props.visible, setReviewOpen]);
  useEffect(() => {
    if (!props.reviewOnOpen || !reviewable || props.visible === false) return;
    setReviewOpen(true);
    props.onReviewOnOpenShown?.();
  }, [props.reviewOnOpen, reviewable, props.visible, setReviewOpen]);
  const previewUrlAllowed = preview ? isLoopbackOrigin(preview.url) : false;

  useEffect(() => {
    setFrameLoaded(false);
  }, [preview?.url]);

  const showPreview = useCallback((result: StartSitePreviewResult | null) => {
    logsRequestRef.current += 1;
    setActionError(null);
    if (!result) {
      setPreview(null);
      setPreviewLogs([]);
      setLogsOpen(false);
      setIdleReason("stopped");
      return;
    }
    lastModeRef.current = result.mode;
    setPreviewLogs(result.logs);
    if (result.exited) {
      setPreview(null);
      setIdleReason("exited");
      setLogsOpen(result.logs.length > 0);
      return;
    }
    setPreview(result);
    setIdleReason(null);
  }, []);

  // Another surface, such as this app's pinned panel or its tab, started the
  // preview again. This surface follows it instead of keeping a frame whose
  // server has stopped.
  useEffect(
    () =>
      bridge().onSitePreviewReplaced((event) => {
        if (
          event.holderId !== holderId ||
          event.workspaceId !== props.workspaceId ||
          event.versionId !== versionId ||
          event.siteRoot !== props.siteRoot ||
          event.generation <= generationRef.current
        ) {
          return;
        }
        generationRef.current = event.generation;
        showPreview(event.preview);
        // A start of this surface that the newer one replaced ends here.
        setRunningMode(null);
      }),
    [holderId, props.siteRoot, props.workspaceId, showPreview, versionId],
  );

  // `restart` is a start the person asked for: it runs the preview again
  // even when another surface already shows it in this mode.
  // `remember` false keeps the person's mode for next time: the static
  // preview Restricted Mode shows in place of Dev or Build is not a choice.
  const start = useCallback(
    async (mode: SitePreviewMode, restart: boolean, remember = true) => {
      if (versionPending) return null;
      const request = ++previewStartRequestRef.current;
      const requestContext = siteContext;
      const isCurrent = () =>
        request === previewStartRequestRef.current && requestContext === siteContextRef.current;
      const generationAtStart = generationRef.current;
      // Another surface replaced this start with a newer one; this surface
      // keeps saying it is starting until that one arrives.
      let replaced = false;
      logsRequestRef.current += 1;
      setLogsOpen(false);
      setPreviewLogs([]);
      lastModeRef.current = mode;
      setRunningMode(mode);
      setActionError(null);
      setIdleReason(null);
      try {
        const result = await bridge().startSitePreview({
          workspaceId: props.workspaceId,
          versionId,
          siteRoot: props.siteRoot,
          mode,
          holderId,
          restart,
        });
        if (!isCurrent()) return;
        if ("replaced" in result) {
          replaced = true;
          return "replaced" as const;
        }
        // A newer start another surface made is already on screen, and its
        // mode is the one to open next time.
        if (result.generation < generationRef.current) return result;
        if (remember) rememberMode(props.workspaceId, props.siteRoot, mode);
        generationRef.current = result.generation;
        showPreview(result);
        return result;
      } catch (error) {
        // A newer start another surface made replaced this one.
        if (!isCurrent() || generationRef.current > generationAtStart) return;
        // Main refused before it touched the preview that shows now.
        if (isWorkspaceRestricted(error)) {
          setBlocked({ mode, share: false });
          return null;
        }
        setPreview(null);
        setActionError(
          ipcErrorMessage(
            error,
            `dohc could not start the ${modeLabel(mode).toLowerCase()} preview.`,
          ),
        );
        return null;
      } finally {
        if (isCurrent() && !replaced) setRunningMode(null);
      }
    },
    [holderId, props.siteRoot, props.workspaceId, showPreview, siteContext, versionPending],
  );

  const prepareShare = useCallback(async () => {
    if (versionPending) return;
    const request = ++shareRequestRef.current;
    const requestContext = siteContext;
    const isCurrent = () =>
      request === shareRequestRef.current && requestContext === siteContextRef.current;
    try {
      // Share-what-you-previewed: this tab's own current mode — a stored
      // per-tab choice or the automatic pick, either way something main.ts
      // has no other way to see — decides which artifact (source entry vs.
      // a build output) the share manifest selects.
      const fresh = await bridge().getSitePackage({
        workspaceId: props.workspaceId,
        path: props.siteRoot,
        effectivePreviewMode: preview?.mode ?? runningMode ?? null,
      });
      if (!isCurrent()) return;
      // getSitePackage intentionally returns the deepest containing site for
      // a path (see requireExactSiteRoot's doc comment), so a stale tab whose
      // own root stopped being a detected site can still get back a detected
      // ANCESTOR above it. Sharing that ancestor would offer someone else's
      // site under this tab's name, so both refresh points here require an
      // exact root match before exposing a target.
      if (!fresh || fresh.root !== props.siteRoot) {
        setActionError(APP_MISSING_MESSAGE);
        return;
      }
      let latest = fresh;
      let target = shareTargetForSite(latest);
      if (!target && needsBuiltArtifact(latest)) {
        if (!latest.configuredScripts.build && !latest.scripts.build) {
          if (isCurrent()) {
            setActionError("This app needs a static build before it can be shared.");
          }
          return;
        }
        if (trustedRef.current !== true && previewRunsAppCode(latest, "build")) {
          setBlocked({ mode: "build", share: true });
          return;
        }
        const built = await start("build", true);
        if (!isCurrent()) return;
        if (built === "replaced") {
          // The notice outlives this page, and the page can move to another
          // app. Try again shares only this app, from this page while it
          // still shows it; otherwise it opens the app and leaves Share to
          // the person.
          const openApp = props.onOpenApp;
          const siteRoot = props.siteRoot;
          props.reportError?.(SHARE_BUILD_REPLACED_MESSAGE, null, () => {
            if (mountedRef.current && siteContextRef.current === requestContext) {
              void prepareShareRef.current();
            } else {
              openApp?.(siteRoot);
            }
          });
          return;
        }
        if (!built) return;
        // This branch just built specifically to get a shareable
        // artifact — "build" is the mode that artifact was produced for.
        const refreshedAfterBuild = await bridge().getSitePackage({
          workspaceId: props.workspaceId,
          path: props.siteRoot,
          effectivePreviewMode: "build",
        });
        if (!isCurrent()) return;
        if (refreshedAfterBuild && refreshedAfterBuild.root !== props.siteRoot) {
          setActionError(APP_MISSING_MESSAGE);
          return;
        }
        if (refreshedAfterBuild) latest = refreshedAfterBuild;
        target = shareTargetForSite(latest);
      }
      if (!target) {
        if (isCurrent()) {
          setActionError(
            latest.shareManifest.ok
              ? NO_SHARE_OUTPUT_MESSAGE
              : shareRefusalMessage(latest.shareManifest),
          );
        }
        return;
      }
      if (isCurrent()) props.onShareSite?.(target);
    } catch (error) {
      if (isCurrent()) {
        setActionError(ipcErrorMessage(error, "dohc could not prepare this app for sharing."));
      }
    }
  }, [
    preview,
    props.onOpenApp,
    props.onShareSite,
    props.reportError,
    props.siteRoot,
    props.workspaceId,
    runningMode,
    siteContext,
    start,
    versionPending,
  ]);
  const prepareShareRef = useRef(prepareShare);
  prepareShareRef.current = prepareShare;

  const refreshPreviewLogs = useCallback(async () => {
    if (!preview || preview.mode !== "dev" || preview.siteRoot !== props.siteRoot) return;
    const request = ++logsRequestRef.current;
    const requestContext = siteContext;
    const previewRequest = previewStartRequestRef.current;
    try {
      const result = await bridge().getSitePreviewLogs({
        workspaceId: props.workspaceId,
        versionId,
        siteRoot: props.siteRoot,
      });
      if (
        request !== logsRequestRef.current ||
        requestContext !== siteContextRef.current ||
        previewRequest !== previewStartRequestRef.current
      )
        return;
      setPreviewLogs((prev) => (sameLogs(prev, result.logs) ? prev : result.logs));
      if (result.exited) {
        setPreview(null);
        setIdleReason("exited");
        setLogsOpen(true);
      }
    } catch {
      // Starting, stopping, and workspace changes can invalidate a poll.
    }
  }, [preview, props.siteRoot, props.workspaceId, siteContext]);

  // A hidden window stops polling, and reads again as it shows.
  const windowVisible = useDocumentVisible();
  useEffect(() => {
    if (preview?.mode !== "dev" || props.visible === false || !windowVisible) return;
    void refreshPreviewLogs();
    const interval = setInterval(() => {
      void refreshPreviewLogs();
    }, 1000);
    return () => {
      clearInterval(interval);
      logsRequestRef.current += 1;
    };
  }, [preview?.mode, props.visible, refreshPreviewLogs, windowVisible]);

  useEffect(() => {
    if (
      versionPending ||
      load.status !== "ready" ||
      load.site.root !== props.siteRoot ||
      preview ||
      idleReason !== null
    )
      return;
    const mode = preferredMode(
      load.site,
      modes,
      props.workspaceId,
      load.defaultPreviewMode,
      props.sharedView,
    );
    if (!mode) return;
    // Only a mode that runs the app's code waits for main's answer about
    // trust. Without one, it is held back as in Restricted Mode.
    const runsCode = !props.sharedView && previewRunsAppCode(load.site, mode);
    if (runsCode && trust.trusted === null && !trust.readFailed) return;
    const held = runsCode && trust.trusted !== true;

    const autoStartKey = `${siteContext}:${mode}`;
    if (autoStartKeyRef.current === autoStartKey) return;
    autoStartKeyRef.current = autoStartKey;
    if (runsCode && promoted.current) return;
    if (!held) {
      void start(mode, false);
      return;
    }
    setBlocked({ mode, share: false });
    if (modes.includes("static")) void start("static", false, false);
  }, [
    idleReason,
    load,
    modes,
    preview,
    props.sharedView,
    props.siteRoot,
    props.workspaceId,
    siteContext,
    start,
    trust.readFailed,
    trust.trusted,
    versionPending,
  ]);

  // Trusting the workspace runs what Restricted Mode held back. Restricting it
  // again stopped every preview of the workspace, so the page starts over.
  const trustedBefore = useRef(trust.trusted);
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  useEffect(() => {
    const before = trustedBefore.current;
    trustedBefore.current = trust.trusted;
    if (before === true && trust.trusted === false) {
      void reloadSite();
      return;
    }
    const held = blockedRef.current;
    if (before === true || trust.trusted !== true || !held) return;
    setBlocked(null);
    if (held.share) void prepareShareRef.current();
    else void start(held.mode, true);
  }, [reloadSite, start, trust.trusted]);

  const { requestTrust } = trust;
  const reportError = props.reportError;
  const trustWorkspaceRef = useRef<() => Promise<void>>(async () => undefined);
  const trustWorkspace = useCallback(async () => {
    try {
      await requestTrust();
    } catch (error) {
      reportError?.(
        "dohc could not trust this workspace.",
        error,
        () => void trustWorkspaceRef.current(),
      );
    }
  }, [reportError, requestTrust]);
  trustWorkspaceRef.current = trustWorkspace;

  async function stop() {
    const request = ++previewStartRequestRef.current;
    const requestContext = siteContext;
    const isCurrent = () =>
      request === previewStartRequestRef.current && requestContext === siteContextRef.current;
    logsRequestRef.current += 1;
    setLogsOpen(false);
    setActionError(null);
    try {
      await bridge().stopSitePreview({
        workspaceId: props.workspaceId,
        versionId,
        siteRoot: props.siteRoot,
        holderId,
      });
      if (!isCurrent()) return;
      setPreview(null);
      setPreviewLogs([]);
      setIdleReason("stopped");
    } catch (error) {
      if (!isCurrent()) return;
      setActionError(ipcErrorMessage(error, "dohc could not stop this preview."));
    }
  }

  const isWorkspaceOwner = !props.sharedView && site?.authority.kind === "workspace";
  const [publishedShareUrl, setPublishedShareUrl] = useState<{
    context: string;
    url: string;
  } | null>(null);
  const livePublishedShareUrl =
    publishedShareUrl?.context === siteContext ? publishedShareUrl.url : null;
  const activeShareUrl = isWorkspaceOwner
    ? props.shareUrl !== undefined
      ? validShareUrl(props.shareUrl)
      : livePublishedShareUrl
    : null;
  const handleActiveShareUrl = useCallback((url: string | null) => {
    const valid = validShareUrl(url);
    setPublishedShareUrl(valid ? { context: siteContextRef.current, url: valid } : null);
  }, []);
  const sourceEntryPath = isWorkspaceOwner ? sourceEntryPathForSite(site) : null;
  const canOpenSourceBeside =
    isWorkspaceOwner && ((!!props.onOpenSourceBeside && !!sourceEntryPath) || !!props.onShowSource);
  const showInFiles = isWorkspaceOwner && !!props.onShowSource;
  const openSourceBeside = () => {
    if (!isWorkspaceOwner) return;
    if (props.onOpenSourceBeside && sourceEntryPath) {
      props.onOpenSourceBeside(sourceEntryPath);
    } else {
      props.onShowSource?.();
    }
  };
  const canShare = isWorkspaceOwner && !!props.onShareSite;
  const isOwnerLocalApp = needsPublication && isWorkspaceOwner;
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const toggleInspector = useCallback(() => setInspectorOpen((open) => !open), []);
  useEffect(() => {
    setInspectorOpen(false);
  }, [props.workspaceId, props.siteRoot]);
  useEffect(() => {
    if (!isOwnerLocalApp || !(props.visible ?? true) || !(props.focused ?? false)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (matchesShortcut(event, "app-inspect", bridge().platform)) {
        event.preventDefault();
        toggleInspector();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOwnerLocalApp, props.visible, props.focused, toggleInspector]);
  const reloadPreview = useCallback(() => {
    if (!preview || !previewUrlAllowed) return;
    const url = new URL(preview.url);
    url.searchParams.set("t", String(Date.now()));
    setPreview({ ...preview, url: url.href });
  }, [preview, previewUrlAllowed]);
  useEffect(() => {
    if (needsPublication || !(props.visible ?? true) || !(props.focused ?? false)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey || hasBlockingModal()) return;
      const primary =
        bridge().platform === "darwin"
          ? event.metaKey && !event.ctrlKey
          : event.ctrlKey && !event.metaKey;
      const isReload =
        (event.key === "F5" && !event.ctrlKey && !event.metaKey) ||
        (primary && event.key.toLowerCase() === "r");
      if (!isReload || !preview || !previewUrlAllowed) return;
      event.preventDefault();
      reloadPreview();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [needsPublication, props.visible, props.focused, preview, previewUrlAllowed, reloadPreview]);
  const appView = useAppView({
    workspaceId: props.workspaceId,
    appRoot: props.siteRoot,
    versionId,
    enabled: needsPublication && !versionPending && !props.approving,
    visible: props.visible ?? true,
    focused: props.focused ?? false,
    focusRequest: props.focusRequest ?? 0,
    approvals: localApprovals + (reviewHost?.localApprovals(props.siteRoot, versionId) ?? 0),
    holdFocus: reviewOpen,
    notices: props.notices,
    onOpenCollection: props.onOpenCollection,
    onOpenAccess: () => setReviewOpen(true),
    onAgentSetup: props.onAgentSetup,
    onOpenChat: props.onOpenChat,
    onOpenFile: props.onOpenFile,
    reportError: props.reportError,
  });
  // The island's picture leaves once the island has drawn, and at once for Review app, an error or an ended session.
  const [arrival, setArrival] = useState<"shown" | "leaving" | null>(
    props.approving ? "shown" : null,
  );
  const { onArrivalShown } = props;
  const arrivalEnds =
    (load.status !== "loading" && !site) ||
    appView.state.status === "unapproved" ||
    appView.state.status === "failed" ||
    appView.ended;
  useEffect(() => {
    if (arrival !== "shown" || !(site || arrivalEnds)) return;
    onArrivalShown?.();
    if (arrivalEnds) {
      setArrival(null);
      return;
    }
    if (!appView.painted) return;
    const timer = appView.framed
      ? setTimeout(() => setArrival("leaving"), ARRIVAL_DRAW_MS)
      : setTimeout(() => setArrival(null), ARRIVAL_ALONE_MS);
    return () => clearTimeout(timer);
  }, [arrival, site, arrivalEnds, appView.framed, appView.painted, onArrivalShown]);
  // A hidden tab runs no fade, so its picture would fade out over the game when the tab shows again.
  useEffect(() => {
    if (arrival === "leaving" && props.visible === false) setArrival(null);
  }, [arrival, props.visible]);
  // Main says where it allows live reload: the owner's Main tab, in a workspace no one else edits.
  const canLiveReload = appView.state.status === "open" && appView.state.liveReload;
  // Main allows it for an app that lets a share link's visitors sign in, where live reload runs.
  const canViewAs = appView.state.status === "open" && appView.state.visitors;
  const viewAsRows: Array<[AppViewVisitor | undefined, string]> = [
    [undefined, "You"],
    ["signedOut", "Signed-out visitor"],
    ["a", "Visitor A"],
    ["b", "Visitor B"],
  ];
  const viewAsItems: MenuEntry[] = viewAsRows.map(([visitor, label]) => ({
    id: visitor ?? "owner",
    label,
    ...(visitor === "a" || visitor === "b"
      ? { description: APP_PREVIEW_VISITORS[visitor].email }
      : {}),
    checked: appView.visitor === visitor,
    testId: `app-view-as-${visitor ?? "owner"}`,
    onSelect: () => appView.viewAs(visitor),
  }));
  viewAsItems.splice(1, 0, { section: "Share link visitors" });
  const showPublication = isWorkspaceOwner;
  const showDataButton = isWorkspaceOwner && declaresApp;
  const showCopyShareLink = isWorkspaceOwner && !!activeShareUrl;
  const showCapabilityShare = isWorkspaceOwner && needsPublication && !activeShareUrl;
  const hidePublicationTrigger =
    needsPublication &&
    (appView.state.status === "checking" || appView.state.status === "unapproved");
  const showShareFiles = canShare && !needsPublication;
  const showDistributeGroup =
    (showPublication && !hidePublicationTrigger) ||
    showDataButton ||
    showCopyShareLink ||
    showCapabilityShare ||
    showShareFiles;
  const menuModes = useMemo(
    () =>
      preview && previewUrlAllowed && !modes.includes(preview.mode)
        ? [...modes, preview.mode]
        : modes,
    [modes, preview, previewUrlAllowed],
  );
  const showPreviewPopover =
    isWorkspaceOwner &&
    !needsPublication &&
    (menuModes.length > 0 || !!preview || previewLogs.length > 0);
  const showToolsGroup =
    canOpenSourceBeside || showInFiles || isOwnerLocalApp || showPreviewPopover;
  const onTitle = props.onTitle;
  const title = site?.title;
  useEffect(() => {
    if (title !== undefined) onTitle?.(title);
  }, [onTitle, title]);

  const restartMode =
    (lastModeRef.current && modes.includes(lastModeRef.current) ? lastModeRef.current : null) ??
    (site && load.status === "ready"
      ? preferredMode(site, modes, props.workspaceId, load.defaultPreviewMode, props.sharedView)
      : null) ??
    modes[0] ??
    null;

  const chooseMode = (mode: SitePreviewMode) => {
    if (versionPending) return;
    if (trust.trusted !== true && !props.sharedView && site && previewRunsAppCode(site, mode)) {
      setBlocked({ mode, share: false });
      return;
    }
    setBlocked(null);
    void start(mode, true);
  };

  const hasPreviewLogs = preview?.mode === "dev" || previewLogs.length > 0;
  const previewMenuItems: MenuEntry[] = [];
  if (menuModes.length > 0) {
    previewMenuItems.push(
      { section: "Preview mode" },
      ...menuModes.map((mode): MenuEntry => {
        const active = previewUrlAllowed && preview?.mode === mode;
        return {
          id: mode,
          label:
            runningMode === mode ? (
              "Starting…"
            ) : active ? (
              <span data-testid="site-preview-mode">{modeLabel(mode)}</span>
            ) : (
              modeLabel(mode)
            ),
          checked: active,
          disabled: runningMode !== null || versionPending,
          testId: `site-preview-${mode}`,
          onSelect: () => chooseMode(mode),
        };
      }),
      MENU_SEPARATOR,
    );
  }
  previewMenuItems.push({
    id: "reload",
    label: "Reload preview",
    icon: <RefreshCcw size={13} aria-hidden />,
    disabled: !preview || !previewUrlAllowed || versionPending,
    testId: "site-preview-reload",
    onSelect: reloadPreview,
  });
  if (preview) {
    previewMenuItems.push({
      id: "stop",
      label: "Stop preview",
      icon: <Square size={13} aria-hidden />,
      disabled: versionPending,
      testId: "site-preview-stop",
      onSelect: () => void stop(),
    });
  }
  if (hasPreviewLogs) {
    previewMenuItems.push({
      id: "logs",
      label: logsOpen ? "Hide logs" : "Show logs",
      icon: <Terminal size={13} aria-hidden />,
      testId: "site-preview-logs-toggle",
      onSelect: () => setLogsOpen((open) => !open),
    });
  }
  const canInlineRestart =
    !needsPublication &&
    !preview &&
    !!restartMode &&
    !runningMode &&
    !versionPending &&
    !blocked &&
    (props.sharedView || trust.trusted !== null || trust.readFailed);

  return (
    <div
      data-testid="site-preview-page"
      className="flex min-h-0 flex-1 flex-col bg-bg"
      // The mouse's back and forward buttons, where they reach dohc.
      onMouseUp={
        needsPublication
          ? (event) => {
              if (event.button === 3) appView.navigate("back");
              if (event.button === 4) appView.navigate("forward");
            }
          : undefined
      }
    >
      <header
        data-testid="site-preview-header"
        data-app-tools={
          props.compact &&
          needsPublication &&
          showPublication &&
          !appView.visitor &&
          !appView.liveReload
            ? "compact"
            : undefined
        }
        className="@container flex min-h-9 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-line px-2 py-0.5"
      >
        {needsPublication ? (
          <div className="flex shrink-0 items-center @[360px]:gap-1">
            <IconButton
              data-testid="app-view-back"
              aria-label="Back"
              title="Back"
              disabled={!appView.canGoBack}
              onClick={() => appView.navigate("back")}
              className="size-7"
            >
              <ArrowLeft size={13} aria-hidden />
            </IconButton>
            <IconButton
              data-testid="app-view-forward"
              aria-label="Forward"
              title="Forward"
              disabled={!appView.canGoForward}
              onClick={() => appView.navigate("forward")}
              className="size-7"
            >
              <ArrowRight size={13} aria-hidden />
            </IconButton>
            <IconButton
              ref={appView.toolbarStart}
              data-testid="app-view-reload"
              aria-label={appView.loading ? "Stop loading" : "Reload app"}
              title={appView.loading ? "Stop loading" : "Reload app"}
              disabled={!appView.canReload}
              onClick={appView.loading ? appView.stop : appView.reload}
              className="size-7"
            >
              {appView.loading ? <X size={13} aria-hidden /> : <RefreshCcw size={13} aria-hidden />}
            </IconButton>
          </div>
        ) : null}
        <div
          className="flex min-w-0 flex-[1_1_112px] items-center gap-1 @[360px]:basis-[184px] @[360px]:gap-1.5"
          title={site?.summary ? `${site.title}\n${site.summary}` : (site?.title ?? props.siteRoot)}
        >
          <ObjectGlyph kind="app" icon={site?.icon} size={14} className="text-subtle" />
          <span className="min-w-0 shrink truncate text-[13px] font-medium text-ink">
            {site?.title ?? props.siteRoot}
          </span>
          {site?.summary ? (
            <>
              <span aria-hidden className="hidden shrink-0 text-[12px] text-subtle @[540px]:inline">
                ·
              </span>
              <span
                data-testid="site-preview-summary"
                className="hidden min-w-0 shrink truncate text-[12px] text-subtle @[540px]:inline"
              >
                {site.summary}
              </span>
            </>
          ) : null}
          {props.historyEnabled === true &&
          props.variant !== "panel" &&
          !props.approving &&
          !props.version &&
          site !== null &&
          site.authority.kind === "workspace" ? (
            <AppProvenanceCue
              workspaceId={props.workspaceId}
              siteRoot={props.siteRoot}
              appTitle={site.title}
              visible={props.visible !== false}
              refreshKey={props.historyRefreshKey}
              notices={props.notices}
              onOpenAppHistory={props.onOpenAppHistory}
            />
          ) : null}
        </div>
        {site?.authority.kind === "share" ? (
          <span
            data-testid="site-preview-shared-label"
            className="max-w-full shrink-0 truncate text-[12px] text-muted"
          >
            Shared
          </span>
        ) : null}
        {props.version ? (
          <span
            data-testid="site-preview-version"
            className="min-w-0 max-w-full shrink truncate text-[12px] text-muted"
            title={props.version.name}
          >
            {props.version.name}
          </span>
        ) : null}
        {props.version && needsPublication ? (
          <span
            data-testid="site-preview-read-only"
            className="max-w-full shrink-0 truncate text-[12px] text-muted"
          >
            Read-only preview
          </span>
        ) : null}
        <div className="ml-auto contents min-w-0 max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1 @[660px]:flex">
          <div role="group" aria-label="Open" className="flex shrink-0 items-center gap-1">
            {!needsPublication && !showPreviewPopover ? (
              <IconButton
                data-testid="site-preview-reload"
                aria-label="Reload preview"
                title="Reload preview"
                disabled={!preview || !previewUrlAllowed}
                onClick={reloadPreview}
                className="size-7"
              >
                <RefreshCcw size={13} aria-hidden />
              </IconButton>
            ) : null}
            {needsPublication ? (
              <IconButton
                data-testid="app-view-open-browser"
                aria-label="Open in browser"
                title="Open in browser"
                disabled={!appView.canOpenInBrowser}
                onClick={() => void appView.openInBrowser()}
                className="size-7"
              >
                <ExternalLink size={13} aria-hidden />
              </IconButton>
            ) : (
              <IconButton
                data-testid="site-preview-open-external"
                aria-label="Open in browser"
                title="Open in browser"
                disabled={!preview || !previewUrlAllowed}
                onClick={() => preview && void openLinkExternally(preview.url)}
                className="size-7"
              >
                <ExternalLink size={13} aria-hidden />
              </IconButton>
            )}
          </div>
          {showPublication ||
          showDataButton ||
          showCopyShareLink ||
          showCapabilityShare ||
          showShareFiles ? (
            <div
              role={showDistributeGroup ? "group" : undefined}
              aria-label={showDistributeGroup ? "Publish and share" : undefined}
              data-app-approval=""
              className={
                showDistributeGroup
                  ? "flex max-w-full flex-wrap items-center gap-1 @max-[540px]:[&>button]:px-1.5"
                  : "contents"
              }
            >
              {showPublication && needsPublication && props.islandUpdate ? (
                <IslandUpdateButton
                  workspaceId={props.workspaceId}
                  update={props.islandUpdate.update}
                  disabled={versionPending}
                  onRefresh={props.islandUpdate.refresh}
                  onStaged={() => setReviewOpen(true)}
                />
              ) : null}
              {showPublication ? (
                <OwnerAppPublication
                  workspaceId={props.workspaceId}
                  appRoot={props.siteRoot}
                  version={props.version ?? null}
                  title={site.title}
                  reportError={props.reportError}
                  access={props.access}
                  localApproval={needsPublication ? "tab" : declaresApp ? "browser" : null}
                  testId={needsPublication ? "app-view-review" : "site-preview-review"}
                  triggerLabel={declaresApp ? undefined : "Publish"}
                  hideTrigger={hidePublicationTrigger}
                  dataButton={
                    showDataButton
                      ? {
                          publicationId: props.version ? null : appView.ownerPublicationId,
                          ...props.records,
                        }
                      : undefined
                  }
                  showStatus={needsPublication && (props.visible ?? true)}
                  disabled={versionPending}
                  open={reviewOpen && !versionPending && (props.visible ?? true)}
                  forMembers={forMembers}
                  onOpenChange={(next) => {
                    if (!next) setForMembers(false);
                    if (!versionPending || !next) setReviewOpen(next);
                  }}
                  onLocalChange={localApprovalChanged}
                  onCollectionsChange={props.onCollectionsChange}
                  onActiveShareUrl={handleActiveShareUrl}
                />
              ) : null}
              {showCopyShareLink ? (
                <CopyButton
                  label="Copy share link"
                  size="header"
                  icon={LinkIcon}
                  testId="site-preview-copy-share-link"
                  sensitive={SHARE_LINK_SECRET}
                  disabled={versionPending}
                  getText={() => activeShareUrl}
                />
              ) : null}
              {showCapabilityShare ? (
                <SecondaryButton
                  size="compact"
                  data-testid="app-view-share"
                  disabled={versionPending}
                  onClick={() => {
                    if (reviewable) setReviewOpen(true);
                  }}
                  className="inline-flex items-center gap-1"
                >
                  <Share2 size={12} aria-hidden className="shrink-0" />
                  Share
                </SecondaryButton>
              ) : null}
              {showShareFiles ? (
                <IconButton
                  data-testid="site-preview-share"
                  aria-label="Share preview files"
                  title="Share preview files"
                  disabled={runningMode !== null || versionPending}
                  onClick={() => void prepareShare()}
                  className="size-7"
                >
                  <Share2 size={13} aria-hidden />
                </IconButton>
              ) : null}
            </div>
          ) : null}
          {showToolsGroup ? (
            <div
              role="group"
              aria-label="Source and preview"
              className="flex max-w-full flex-wrap items-center gap-1 @max-[540px]:[&>button]:px-1.5"
            >
              {canOpenSourceBeside ? (
                <SecondaryButton
                  size="compact"
                  data-testid="site-preview-open-source-beside"
                  aria-label="Open source to the side"
                  title="Open source to the side"
                  onClick={openSourceBeside}
                  className="inline-flex items-center gap-1"
                >
                  <Columns2 size={12} aria-hidden className="shrink-0" />
                  <span className="@[1100px]:hidden">Source</span>
                  <span className="hidden @[1100px]:inline">Open source to the side</span>
                </SecondaryButton>
              ) : null}
              {showInFiles ? (
                <IconButton
                  data-testid="site-preview-show-source"
                  aria-label="Show in Files"
                  title="Show in Files"
                  onClick={props.onShowSource}
                  className="size-7"
                >
                  <FolderCode size={13} aria-hidden />
                </IconButton>
              ) : null}
              {canViewAs ? (
                <Menu
                  label="View as"
                  open={viewAsOpen}
                  onOpenChange={setViewAsOpen}
                  align="end"
                  width={220}
                  items={viewAsItems}
                  trigger={(trigger) => (
                    <SecondaryButton
                      {...trigger}
                      size="compact"
                      data-testid="app-view-as"
                      title="Run this tab as a visitor of the app's share link would see it. What a visitor saves goes into your Collection."
                      className="inline-flex items-center gap-1"
                    >
                      <UserRound size={12} aria-hidden className="shrink-0" />
                      <span>View as</span>
                      <span className="text-subtle">
                        {viewAsRows.find(([visitor]) => visitor === appView.visitor)?.[1]}
                      </span>
                      <ChevronDown size={12} aria-hidden className="shrink-0 text-subtle" />
                    </SecondaryButton>
                  )}
                />
              ) : null}
              {canLiveReload ? (
                <IconButton
                  data-testid="app-view-live-reload"
                  aria-label="Live reload"
                  aria-pressed={appView.liveReload}
                  title={
                    appView.liveReload
                      ? "Live reload is on: this tab runs your saved source before review. Phones, share links and other tabs run the approved app."
                      : "Live reload: rebuild this tab each time you save, within the access you approved"
                  }
                  onClick={() => void appView.toggleLiveReload()}
                  className="size-7"
                >
                  <RefreshCcwDot size={13} aria-hidden />
                </IconButton>
              ) : null}
              {isOwnerLocalApp ? (
                <IconButton
                  data-testid="app-view-inspector-toggle"
                  aria-label="Inspect data"
                  aria-pressed={inspectorOpen}
                  title={`Inspect data (${shortcutText("app-inspect", bridge().platform)})`}
                  onClick={toggleInspector}
                  className="size-7"
                >
                  <Terminal size={13} aria-hidden />
                </IconButton>
              ) : null}
              {showPreviewPopover ? (
                <Menu
                  label="Preview options"
                  open={optionsOpen}
                  onOpenChange={setOptionsOpen}
                  align="end"
                  width={184}
                  items={previewMenuItems}
                  trigger={(trigger) => (
                    <SecondaryButton
                      {...trigger}
                      size="compact"
                      data-testid="site-preview-options"
                      data-mode={preview && previewUrlAllowed ? preview.mode : undefined}
                      title={
                        preview && previewUrlAllowed
                          ? `Preview options (${modeLabel(preview.mode)})`
                          : "Preview options"
                      }
                      className="inline-flex items-center gap-1"
                    >
                      <span>Preview</span>
                      {preview && previewUrlAllowed ? (
                        <span data-testid="site-preview-active-mode" className="text-subtle">
                          {modeLabel(preview.mode)}
                        </span>
                      ) : null}
                      <ChevronDown size={12} aria-hidden className="shrink-0 text-subtle" />
                    </SecondaryButton>
                  )}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </header>

      {load.status === "loading" ? (
        props.variant === "panel" ? null : (
          <PendingState layout="panel" label="Loading app…" />
        )
      ) : load.status === "missing" ? (
        <AppGone words="dohc no longer detects an app in this folder." onUnpin={props.onUnpin} />
      ) : load.status === "error" ? (
        <EmptyState icon={AlertTriangle} tone="danger" title={load.message} />
      ) : load.status === "ready" && !site ? (
        <AppGone words={APP_MISSING_MESSAGE} onUnpin={props.onUnpin} />
      ) : site ? (
        <>
          {site.diagnostics.length > 0 || actionError ? (
            <div className="border-b border-line bg-panel px-4 py-2">
              {site.diagnostics.map((diagnostic) => (
                <div
                  key={`${diagnostic.path ?? site.root}:${diagnostic.code}`}
                  className="flex items-center gap-1.5 text-[12px] text-warning"
                >
                  <AlertTriangle size={12} aria-hidden />
                  <span className="font-mono">{diagnostic.code}</span>
                  <span>{diagnostic.message || APP_CHECK_FALLBACK_MESSAGE}</span>
                </div>
              ))}
              {actionError ? (
                <div
                  data-testid="site-preview-error"
                  className="flex flex-wrap items-center gap-2 text-[12px] text-danger"
                >
                  <AlertTriangle size={12} aria-hidden className="shrink-0" />
                  <span className="min-w-0 flex-1">{actionError}</span>
                  {canInlineRestart && restartMode ? (
                    <SecondaryButton
                      size="compact"
                      data-testid="site-preview-inline-restart"
                      onClick={() => chooseMode(restartMode)}
                    >
                      Restart
                    </SecondaryButton>
                  ) : null}
                  {!needsPublication && previewLogs.length > 0 ? (
                    <SecondaryButton
                      size="compact"
                      data-testid="site-preview-inline-logs"
                      onClick={() => setLogsOpen((open) => !open)}
                    >
                      {logsOpen ? "Hide logs" : "Show logs"}
                    </SecondaryButton>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {!needsPublication && !actionError && idleReason === "exited" ? (
            <div
              data-testid="site-preview-failure-bar"
              className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-panel px-4 py-1.5 text-[12px] text-danger"
            >
              <AlertTriangle size={13} aria-hidden className="shrink-0" />
              <span className="min-w-0 flex-1">Dev server exited.</span>
              {canInlineRestart && restartMode ? (
                <SecondaryButton
                  size="compact"
                  data-testid="site-preview-inline-restart"
                  onClick={() => chooseMode(restartMode)}
                >
                  Restart
                </SecondaryButton>
              ) : null}
              {previewLogs.length > 0 ? (
                <SecondaryButton
                  size="compact"
                  data-testid="site-preview-inline-logs"
                  onClick={() => setLogsOpen((open) => !open)}
                >
                  {logsOpen ? "Hide logs" : "Show logs"}
                </SecondaryButton>
              ) : null}
            </div>
          ) : null}

          {blocked && (preview || runningMode) ? (
            <RestrictedModeState
              variant="band"
              asking={trust.asking}
              onTrust={() => void trustWorkspace()}
            />
          ) : null}

          {preview && !previewUrlAllowed ? (
            <div
              data-testid="site-preview-error"
              className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-panel px-4 py-1.5 text-[12px] text-danger"
            >
              <AlertTriangle size={12} aria-hidden className="shrink-0" />
              <span className="min-w-0 flex-1">
                dohc blocked a preview from an untrusted address. Reload the preview.
              </span>
              {isWorkspaceOwner ? (
                <SecondaryButton
                  size="compact"
                  data-testid="site-preview-inline-stop"
                  disabled={versionPending}
                  onClick={() => void stop()}
                >
                  Stop preview
                </SecondaryButton>
              ) : null}
            </div>
          ) : null}

          <div className="relative flex min-h-0 flex-1 flex-col">
            {runningMode !== null || (preview && previewUrlAllowed && !frameLoaded) ? (
              <div
                data-testid="site-preview-loading"
                role="progressbar"
                aria-label="Loading preview"
                className="dohc-reveal-if-slow pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden"
              >
                <div className="dohc-progress-slide h-full bg-accent" />
              </div>
            ) : null}

            {preview && previewUrlAllowed ? (
              <div className="flex min-h-0 flex-1 flex-col">
                {/* The frame can run normal site scripts but has no dohc bridge.
                    Its source is restricted to a dohc-controlled loopback server,
                    and the sandbox withholds popups, modals, and top navigation. */}
                <iframe
                  key={preview.url}
                  data-testid="site-preview-frame"
                  title={site.title}
                  src={preview.url}
                  onLoad={() => setFrameLoaded(true)}
                  // oxlint-disable-next-line react/iframe-missing-sandbox -- deliberate; see the comment above this frame
                  sandbox="allow-forms allow-same-origin allow-scripts"
                  referrerPolicy="no-referrer"
                  style={{ colorScheme: "light", backgroundColor: "Canvas" }}
                  className="min-h-0 flex-1 border-0"
                />
                {logsOpen && hasPreviewLogs ? (
                  <LogsDetails
                    logs={previewLogs}
                    open={logsOpen}
                    onToggle={setLogsOpen}
                    className="shrink-0"
                  />
                ) : null}
              </div>
            ) : null}

            {needsPublication ? (
              <>
                <AppViewBody
                  view={appView}
                  onReview={() => {
                    if (!versionPending) setReviewOpen(true);
                  }}
                />
                {isOwnerLocalApp && inspectorOpen ? (
                  <AppInspectorDrawer
                    workspaceId={props.workspaceId}
                    onClose={() => setInspectorOpen(false)}
                    reportError={props.reportError}
                  />
                ) : null}
              </>
            ) : !preview && blocked && !runningMode ? (
              <RestrictedModeState
                variant="page"
                asking={trust.asking}
                onTrust={() => void trustWorkspace()}
              />
            ) : !preview ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <EmptyState
                  icon={Globe2}
                  title={
                    modes.length > 0
                      ? idleReason === "exited"
                        ? "Dev server exited."
                        : idleReason === "stopped"
                          ? "Preview stopped."
                          : runningMode
                            ? `Starting ${modeLabel(runningMode).toLowerCase()} preview…`
                            : // The start waits for main's answer about version and trust.
                              versionPending ||
                                (!props.sharedView && trust.trusted === null && !trust.readFailed)
                              ? ""
                              : "This app did not start automatically."
                      : "This app has no previewable entry, dev script, or build output yet."
                  }
                >
                  {restartMode &&
                  !runningMode &&
                  !versionPending &&
                  (props.sharedView || trust.trusted !== null || trust.readFailed) ? (
                    <PrimaryButton
                      data-testid="site-preview-restart"
                      onClick={() => chooseMode(restartMode)}
                    >
                      {`Run ${modeLabel(restartMode).toLowerCase()} preview`}
                    </PrimaryButton>
                  ) : null}
                </EmptyState>
                {previewLogs.length > 0 && (logsOpen || idleReason === "exited" || actionError) ? (
                  <LogsDetails
                    logs={previewLogs}
                    open={logsOpen}
                    onToggle={setLogsOpen}
                    className="shrink-0"
                  />
                ) : null}
              </div>
            ) : null}
            {arrival && !arrivalEnds ? (
              <IslandArrival leaving={arrival === "leaving"} onLeft={() => setArrival(null)} />
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

function LogsDetails(props: {
  logs: StartSitePreviewResult["logs"];
  open: boolean;
  onToggle: (open: boolean) => void;
  className: string;
}) {
  const preRef = useRef<HTMLPreElement | null>(null);
  const pinnedToBottomRef = useRef(true);

  useEffect(() => {
    const node = preRef.current;
    if (!props.open || !node || !pinnedToBottomRef.current) return;
    node.scrollTop = node.scrollHeight;
  }, [props.logs, props.open]);

  return (
    <div
      data-testid="site-preview-logs"
      className={`border-t border-line bg-panel ${props.className}`}
    >
      <div className="flex h-8 items-center justify-between gap-2 px-3">
        <button
          type="button"
          aria-expanded={props.open}
          onClick={() => props.onToggle(!props.open)}
          className="inline-flex items-center gap-1.5 rounded-md px-1 py-0.5 text-[12px] font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
        >
          {props.open ? (
            <ChevronDown size={13} aria-hidden />
          ) : (
            <ChevronRight size={13} aria-hidden />
          )}
          <span>Logs</span>
          <Pill>{props.logs.length}</Pill>
        </button>
        <CopyButton
          iconOnly
          label="Copy logs"
          disabled={props.logs.length === 0}
          getText={() => props.logs.map((log) => `[${log.stream}] ${log.text}`).join("\n")}
        />
      </div>
      <pre
        ref={preRef}
        hidden={!props.open}
        onScroll={(event) => {
          const node = event.currentTarget;
          pinnedToBottomRef.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 24;
        }}
        className="m-0 max-h-36 overflow-auto border-t border-line bg-bg px-3 py-2 font-mono text-[12px] leading-5 whitespace-pre-wrap"
      >
        {props.logs.map((log, index) => (
          <span
            key={`${log.at}:${index}`}
            className={`block ${log.stream === "stderr" ? "text-danger" : "text-subtle"}`}
          >
            {`[${log.stream}] ${log.text}`}
          </span>
        ))}
      </pre>
    </div>
  );
}

// The folder no longer holds this app. A pinned tab can let it go.
function AppGone(props: { words: string; onUnpin?: (() => void) | undefined }) {
  return (
    <EmptyState icon={Globe2} title={props.words}>
      {props.onUnpin ? (
        <SecondaryButton data-testid="site-preview-unpin" onClick={props.onUnpin}>
          Unpin
        </SecondaryButton>
      ) : null}
    </EmptyState>
  );
}
