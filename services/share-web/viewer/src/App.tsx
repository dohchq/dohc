import { fetchShareWeb } from "./apiVersion";
import { buildShareHandoffUrl } from "@dohc/workspace-contracts/deep-links";
import { appSignInIntent, OpenSharedApp } from "./OpenSharedApp";
import { PublishedApps, type AppsState, type PublishedAppItem } from "./PublishedApps";
import {
  Component,
  lazy,
  Suspense,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { CommentsPanel } from "./CommentsPanel";
import { LinkChannelPanel } from "./LinkChannelPanel";
import { CopyShareLink, LinkAbout, LinkAgent } from "./LinkEntry";
import { DohcMark, Icon, fileIcon } from "./icons";
import { RETRY_INITIAL_MS, RETRY_MAX_MS } from "./retry";
import {
  filesFromAccumulator,
  isCollectionOwnFile,
  resolveSharedImage,
  type FileAccumulator,
  type ShareAccess,
  type SharedFile,
  type ViewMeta,
} from "./model";
import {
  EMPTY_PICTURE,
  EpochFloorChangedError,
  FileTree,
  FileView,
  MAX_LOG_PAGES,
  Opening,
  RetryExhaustedError,
  SESSION_HEADER,
  StatePage,
  VIEW_LOG_HOLD_MS,
  VersionMismatchError,
  ViewResponseError,
  api,
  currentState,
  fileTitle,
  fileTree,
  isCanvasDrawing,
  isCanvasLayout,
  loadCurrentState,
  loadLog,
  loadMeta,
  untilVisible,
  useBlobPreviewCache,
  useNarrow,
  versionMismatch,
  waitForRetry,
  withBoundedRetry,
  withoutCanvasFolder,
  type LoadedCurrentState,
  type LoadedLog,
} from "./viewFiles";

type LinkEditor = typeof import("./LinkDocumentEditor").LinkDocumentEditor;
const CollectionFileEditor = lazy(() =>
  import("./CollectionFileEditor").then((module) => ({ default: module.CollectionFileEditor })),
);

class EditorLoadBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; onError: () => void; loadFailed: boolean },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: true } {
    return { failed: true };
  }

  componentDidCatch(): void {
    this.props.onError();
  }

  render(): ReactNode {
    return this.state.failed || this.props.loadFailed ? this.props.fallback : this.props.children;
  }
}

const SESSION_PATH = /^\/s\/([A-Za-z0-9_-]{12})\/?$/u;
const HANDOFF_CODE = /^[A-Za-z0-9_-]{43}$/u;
const PUBLICATION_ID = /^[a-f0-9]{64}$/u;
const TERMINAL_HEARTBEAT_STATUSES = new Set([401, 403, 404]);

type ViewerState =
  | { status: "loading" }
  | { status: "refused" }
  | { status: "load-failed" }
  | { status: "version-mismatch" }
  | {
      status: "ready";
      session: string;
      meta: ViewMeta;
      fileAccumulator: FileAccumulator;
      files: SharedFile[];
      nextCursor: number;
      epochLogFloor: number;
      resetting?: boolean;
    };

type ReadyState = Extract<ViewerState, { status: "ready" }>;

interface HandoffResponse {
  ok: true;
  code: string;
  relayUrl: string;
  expiresAtMs: number;
}

type HandoffState = "idle" | "opening" | "opened" | "not-found" | "rate-limited" | "retryable";

function isCurrentHandoffResponse(value: unknown, nowMs: number): value is HandoffResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const response = value as Record<string, unknown>;
  return (
    Object.keys(response).sort().join(",") === "code,expiresAtMs,ok,relayUrl" &&
    response.ok === true &&
    typeof response.code === "string" &&
    HANDOFF_CODE.test(response.code) &&
    typeof response.relayUrl === "string" &&
    response.relayUrl.length > 0 &&
    response.relayUrl.length <= 2048 &&
    typeof response.expiresAtMs === "number" &&
    Number.isSafeInteger(response.expiresAtMs) &&
    response.expiresAtMs > nowMs
  );
}

export const dohcNavigation = {
  urlForCode: buildShareHandoffUrl,
  openCode(code: string, relayUrl: string): void {
    location.assign(dohcNavigation.urlForCode(code, relayUrl));
  },
};

/** What stands where Edit would be, when this link can't edit the open file. */
function accessBadge(meta: ViewMeta): { label: string; reason?: string } {
  if (meta.access === "view") return { label: "View only" };
  if (meta.access === "comment") return { label: "Can comment" };
  return meta.effectiveSelector.versionId !== null
    ? {
        label: "Saved version, read-only",
        reason: "This link shows a saved version, which can't be edited.",
      }
    : {
        label: "Can edit",
        reason: "Pages can be edited here. Open another kind of file in dohc to edit it.",
      };
}

const NO_FILES: SharedFile[] = [];

function isDescriptorFile(path: string): boolean {
  return (
    path === "app.publish.json" ||
    path.endsWith("/app.publish.json") ||
    path === "dataset.json" ||
    path.endsWith("/dataset.json")
  );
}

function defaultSelectedFile(files: readonly SharedFile[]): SharedFile | undefined {
  const work = files.filter((file) => !isDescriptorFile(file.path));
  return work.find((file) => !isCanvasDrawing(file.path)) ?? work[0] ?? files[0];
}

// The open file lives in the page's history entry, not the address, so Back and reload return to it.
function fileInHistory(state: unknown = history.state): string {
  const file = (state as { file?: unknown } | null)?.file;
  return typeof file === "string" ? file : "";
}

function metaAtAccess(meta: ViewMeta, access: ShareAccess): ViewMeta {
  return meta.access === access
    ? meta
    : {
        ...meta,
        access,
        effectiveSelector: { ...meta.effectiveSelector, access },
      };
}

function scrubFragment(): void {
  history.replaceState(history.state, "", `${location.pathname}${location.search}`);
}

// The link's secret leaves the address bar at once, but stays in `pending`
// until its exchange succeeds or is refused, so Try again can repeat the exchange.
async function establishSession(
  pending: { secret: string | null },
  agentLink: { secret: string | null },
  signal?: AbortSignal,
): Promise<{ session: string; current?: unknown }> {
  const fragment = location.hash.slice(1);
  if (/^[A-Za-z0-9_-]{43}$/u.test(fragment)) pending.secret = fragment;
  const secret = pending.secret;
  if (secret !== null) {
    agentLink.secret = null;
    const exchange = withBoundedRetry(
      () =>
        fetchShareWeb("/api/exchange", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-dohc-link-files": "1" },
          body: JSON.stringify({ secret }),
          ...(signal ? { signal } : {}),
        }),
      (response) => response.status === 429 || (response.status >= 500 && response.status < 600),
      true,
      signal,
    );
    if (location.hash) scrubFragment();
    const response = await exchange;
    if (!response.ok) {
      // A 429 is retried above, so any 4xx here is a refusal.
      if (response.status >= 400 && response.status < 500) pending.secret = null;
      throw (await versionMismatch(response)) ?? new Error("refused");
    }
    const body = (await response.json()) as { session?: unknown; current?: unknown };
    if (typeof body.session !== "string" || !/^[A-Za-z0-9_-]{12}$/u.test(body.session)) {
      throw new Error("refused");
    }
    agentLink.secret = secret;
    pending.secret = null;
    history.replaceState(null, "", `/s/${body.session}${location.search}`);
    return { session: body.session, current: body.current };
  }
  if (location.hash) scrubFragment();
  const pathSession = SESSION_PATH.exec(location.pathname)?.[1];
  if (!pathSession) throw new Error("refused");
  return { session: pathSession };
}

function relativeTime(timestamp: number, now: number): string {
  const seconds = Math.round((timestamp - now) / 1_000);
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
  return formatter.format(Math.round(hours / 24), "day");
}

/** When the shared files last changed, in words. Empty while the server can't say. */
function useUpdated(lastSettledAtMs: number | null, lastSettledKnown: boolean): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!lastSettledKnown || lastSettledAtMs === null) return;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, [lastSettledAtMs, lastSettledKnown]);
  if (!lastSettledKnown) return "";
  if (lastSettledAtMs === null) return "No changes yet";
  return Math.abs(now - lastSettledAtMs) < 60_000
    ? "Updated just now"
    : `Updated ${relativeTime(lastSettledAtMs, now)}`;
}

function Unavailable() {
  return (
    <StatePage icon="unlink" title="This link isn't available.">
      <p>
        Ask the person who shared it to send the link again. The address in a browser's address bar
        works only in that browser.
      </p>
    </StatePage>
  );
}

type Surface = "comments" | "agent" | "about" | "apps" | "more";
/** Where each surface lives in the page. Opening one moves focus there, and closing returns it to the button. */
const SURFACE_ID: Record<Surface, string> = {
  comments: "link-discussion",
  agent: "link-agent",
  about: "link-about",
  apps: "link-apps",
  more: "link-more",
};

function OpenInDohc(props: { session: string }) {
  const [handoffState, setHandoffState] = useState<HandoffState>("idle");
  const requestRef = useRef<AbortController | null>(null);
  const attemptRef = useRef(0);

  useEffect(
    () => () => {
      attemptRef.current += 1;
      requestRef.current?.abort();
      requestRef.current = null;
    },
    [props.session],
  );

  const mintAndOpen = useCallback(async () => {
    const attempt = attemptRef.current + 1;
    attemptRef.current = attempt;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const isCurrent = () => attemptRef.current === attempt && !controller.signal.aborted;
    setHandoffState("opening");

    let response: Response;
    try {
      response = await fetchShareWeb("/api/handoff", {
        method: "POST",
        credentials: "same-origin",
        headers: { [SESSION_HEADER]: props.session },
        signal: controller.signal,
      });
    } catch {
      if (isCurrent()) setHandoffState("retryable");
      return;
    }
    if (!isCurrent()) return;
    if (response.status === 404) {
      setHandoffState("not-found");
      return;
    }
    if (response.status === 429) {
      setHandoffState("rate-limited");
      return;
    }
    if (!response.ok) {
      setHandoffState("retryable");
      return;
    }

    let handoff: unknown;
    try {
      handoff = await response.json();
    } catch {
      if (isCurrent()) setHandoffState("retryable");
      return;
    }
    if (!isCurrent()) return;
    if (!isCurrentHandoffResponse(handoff, Date.now())) {
      setHandoffState("retryable");
      return;
    }

    requestRef.current = null;
    setHandoffState("opened");
    dohcNavigation.openCode(handoff.code, handoff.relayUrl);
  }, [props.session]);

  const cancelOpening = useCallback(() => {
    requestRef.current?.abort();
    requestRef.current = null;
    setHandoffState("idle");
  }, []);

  if (handoffState === "idle") {
    return (
      <button
        className="handoff-button secondary handoff-open"
        type="button"
        onClick={() => void mintAndOpen()}
      >
        <DohcMark size={14} />
        Open in dohc
      </button>
    );
  }
  if (handoffState === "opening") {
    return (
      <div className="handoff-panel" aria-live="polite">
        <p className="handoff-title">Opening in dohc…</p>
        <p>Your browser may ask for permission to open dohc.</p>
        <button className="handoff-button secondary" type="button" onClick={cancelOpening}>
          Cancel
        </button>
      </div>
    );
  }
  if (handoffState === "not-found") {
    return (
      <div className="handoff-panel" role="alert">
        <p>This link can't open in dohc right now. Reload the page to check the share.</p>
      </div>
    );
  }
  if (handoffState === "rate-limited") {
    return (
      <div className="handoff-panel" role="alert">
        <p>Too many attempts. Wait a minute, then choose Open in dohc again.</p>
        <button
          className="handoff-button secondary"
          type="button"
          onClick={() => void mintAndOpen()}
        >
          Open in dohc
        </button>
      </div>
    );
  }
  return (
    <div className="handoff-panel" {...(handoffState === "retryable" ? { role: "alert" } : {})}>
      <p>
        {handoffState === "opened"
          ? "If dohc didn't open, install it, then choose Try again."
          : "dohc couldn't prepare the app handoff. Check your connection, then choose Try again."}
      </p>
      <button className="handoff-button secondary" type="button" onClick={() => void mintAndOpen()}>
        Try again
      </button>
    </div>
  );
}

export function App() {
  const [state, setState] = useState<ViewerState>({ status: "loading" });
  const previewScope =
    state.status === "ready" && !state.resetting
      ? JSON.stringify([state.session, state.meta.access, state.epochLogFloor])
      : null;
  const blobCache = useBlobPreviewCache(previewScope);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const pendingExchange = useRef<{ secret: string | null }>({ secret: null });
  const agentLink = useRef<{ secret: string | null }>({ secret: null });
  const [selectedPath, setSelectedPath] = useState("");
  const [editing, setEditing] = useState<{
    discriminator: string;
    path: string;
    blobSha256: string;
    objectId: string | undefined;
    linkEditor: LinkEditor | "loading" | "failed" | null;
  } | null>(null);
  // The bar's place for an editor's Done, Save and saved state, and whether the live editor has the file.
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorLoadFailed, setEditorLoadFailed] = useState(false);
  // What is open beside or over the page. Nothing is, until the person opens it.
  const [surface, setSurface] = useState<Surface | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const [filesToggled, setFilesToggled] = useState(false);
  const [browsingFiles, setBrowsingFiles] = useState(false);
  const [comments, setComments] = useState({ count: 0, more: false });
  const [apps, setApps] = useState<AppsState>("none");
  const [publishedApps, setPublishedApps] = useState<{
    session: string;
    items: readonly PublishedAppItem[];
    hasMore: boolean;
  }>({ session: "", items: [], hasMore: false });
  const scrollerRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrow();
  useEffect(() => {
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
  }, [selectedPath]);
  useEffect(() => {
    const back = (event: PopStateEvent) => setSelectedPath(fileInHistory(event.state));
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const syncHeight = () => {
      document.documentElement.style.setProperty("--viewer-vh", `${Math.round(viewport.height)}px`);
    };
    syncHeight();
    viewport.addEventListener("resize", syncHeight);
    return () => {
      viewport.removeEventListener("resize", syncHeight);
      document.documentElement.style.removeProperty("--viewer-vh");
    };
  }, []);
  const countComments = useCallback((count: number, more: boolean) => {
    setComments((current) =>
      current.count === count && current.more === more ? current : { count, more },
    );
  }, []);
  const closeSurface = useCallback(() => {
    setSurface(null);
    trigger.current?.focus();
  }, []);
  useEffect(() => {
    if (surface === null) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeSurface();
    };
    window.addEventListener("keydown", closeOnEscape);
    document.getElementById(SURFACE_ID[surface])?.focus();
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [surface, closeSurface]);
  const readyStateRef = useRef<ReadyState | null>(null);
  const accessVersionRef = useRef(0);
  const refreshReadyStateRef = useRef<(() => Promise<ReadyState | null>) | null>(null);
  const refreshStaleBlob = useCallback(
    async (path: string, blobSha256: string): Promise<boolean> => {
      const refreshed = await refreshReadyStateRef.current?.();
      if (!refreshed) return false;
      const currentFile = refreshed.files.find((file) => file.path === path);
      return currentFile === undefined || currentFile.blobSha256 !== blobSha256;
    },
    [],
  );
  const applyDiscussionAccess = useCallback((session: string, access: ShareAccess): void => {
    const previous = readyStateRef.current;
    if (!previous || previous.session !== session) return;
    const meta = metaAtAccess(previous.meta, access);
    if (meta === previous.meta) return;
    accessVersionRef.current += 1;
    const nextState = { ...previous, meta };
    readyStateRef.current = nextState;
    setState((value) =>
      value.status === "ready" && value.session === session ? { ...value, meta } : value,
    );
  }, []);
  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    void (async () => {
      try {
        const opened = await establishSession(
          pendingExchange.current,
          agentLink.current,
          controller.signal,
        );
        const { session } = opened;
        // A short list comes with the answer that opened the link. Any other is asked for.
        const log =
          currentState(opened.current) ?? (await loadCurrentState(session, controller.signal));
        const files = filesFromAccumulator(log.fileAccumulator);
        if (current) {
          setSelectedPath(fileInHistory());
          setState({
            status: "ready",
            session,
            meta: log.meta,
            fileAccumulator: log.fileAccumulator,
            files,
            nextCursor: log.nextCursor,
            epochLogFloor: log.epochLogFloor,
          });
        }
      } catch (error) {
        if (current) {
          setState(
            error instanceof VersionMismatchError
              ? { status: "version-mismatch" }
              : // A lost answer, a lost connection or a server that stayed busy says nothing about the link.
                (error instanceof ViewResponseError && error.status >= 500) ||
                  error instanceof TypeError ||
                  error instanceof RetryExhaustedError
                ? { status: "load-failed" }
                : { status: "refused" },
          );
        }
      }
    })();
    return () => {
      current = false;
      controller.abort();
    };
  }, [loadAttempt]);

  const updated = useUpdated(
    state.status === "ready" ? state.meta.lastSettledAtMs : null,
    state.status === "ready" && state.meta.lastSettledKnown,
  );
  const readySession = state.status === "ready" ? state.session : null;
  const allFiles = state.status === "ready" ? state.files : null;
  const readyFiles = useMemo(
    () => allFiles?.filter((file) => !isCanvasLayout(file.path)) ?? null,
    [allFiles],
  );
  useEffect(() => {
    readyStateRef.current = state.status === "ready" ? state : null;
  }, [state]);
  useEffect(() => {
    if (readyFiles === null) return;
    setSelectedPath((path) =>
      readyFiles.some((file) => file.path === path)
        ? path
        : (defaultSelectedFile(readyFiles)?.path ?? ""),
    );
  }, [readyFiles]);

  useEffect(() => {
    if (readySession === null) return;
    let current = true;
    let operationVersion = 0;
    let refreshInFlight: Promise<ReadyState | null> | null = null;
    let followerController: AbortController | null = null;
    const sessionController = new AbortController();
    const refuseIfTerminal = (error: unknown): boolean => {
      // A version mismatch lasts until the server is updated, so the open
      // page stops following and says so.
      if (current && error instanceof VersionMismatchError) {
        readyStateRef.current = null;
        setState({ status: "version-mismatch" });
        return true;
      }
      if (
        current &&
        error instanceof ViewResponseError &&
        TERMINAL_HEARTBEAT_STATUSES.has(error.status)
      ) {
        readyStateRef.current = null;
        setState({ status: "refused" });
        return true;
      }
      return false;
    };
    const commit = (
      previous: ReadyState,
      loaded: Omit<LoadedCurrentState, "levels">,
      expectedVersion: number,
      accessVersionAtStart: number,
    ): ReadyState | null => {
      if (!current || operationVersion !== expectedVersion) return null;
      const latest = readyStateRef.current;
      if (!latest || latest.session !== readySession) return null;
      const meta =
        accessVersionRef.current === accessVersionAtStart
          ? loaded.meta
          : metaAtAccess(loaded.meta, latest.meta.access);
      const nextState: ReadyState = {
        ...previous,
        resetting: false,
        meta,
        fileAccumulator: loaded.fileAccumulator,
        files: filesFromAccumulator(loaded.fileAccumulator),
        nextCursor: loaded.nextCursor,
        epochLogFloor: loaded.epochLogFloor,
      };
      readyStateRef.current = nextState;
      setState((value) =>
        value.status === "ready" && value.session === readySession ? nextState : value,
      );
      return nextState;
    };
    const refresh = (): Promise<ReadyState | null> => {
      if (refreshInFlight) return refreshInFlight;
      const previous = readyStateRef.current;
      if (previous === null || previous.session !== readySession) {
        return Promise.resolve(null);
      }
      operationVersion += 1;
      const expectedVersion = operationVersion;
      const accessVersionAtStart = accessVersionRef.current;
      followerController?.abort();
      const refreshPromise = (async (): Promise<ReadyState | null> => {
        try {
          const reloaded = await loadCurrentState(readySession, sessionController.signal);
          return commit(previous, reloaded, expectedVersion, accessVersionAtStart);
        } catch (error: unknown) {
          refuseIfTerminal(error);
          return null;
        }
      })();
      refreshInFlight = refreshPromise;
      void refreshPromise.finally(() => {
        if (refreshInFlight === refreshPromise) refreshInFlight = null;
      });
      return refreshPromise;
    };
    refreshReadyStateRef.current = refresh;
    void (async () => {
      let retryDelayMs = RETRY_INITIAL_MS;
      let holdMs = VIEW_LOG_HOLD_MS;
      let reload = false;
      // What was read of a long catch-up. A file can be missing halfway, so the list waits for the end.
      let halfway: { shown: ReadyState; log: LoadedLog } | null = null;
      for (;;) {
        if (!current) return;
        // Everyone on a link shares a few waiting reads, so a hidden tab starts none.
        if (document.visibilityState === "hidden") {
          await untilVisible(sessionController.signal);
          // Reads what was missed at once, then waits for more.
          holdMs = 0;
          retryDelayMs = RETRY_INITIAL_MS;
          continue;
        }
        if (refreshInFlight) {
          // oxlint-disable-next-line typescript/await-thenable -- await needed: refresh() assigns refreshInFlight, which TypeScript's narrowing misses
          await refreshInFlight;
          continue;
        }
        const previous = readyStateRef.current;
        if (!previous || previous.session !== readySession) return;
        if (reload) {
          if (await refresh()) {
            reload = false;
            retryDelayMs = RETRY_INITIAL_MS;
          } else {
            await waitForRetry(retryDelayMs, sessionController.signal).catch(() => undefined);
            retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS);
          }
          continue;
        }
        const start = halfway?.shown === previous ? halfway.log : previous;
        const expectedVersion = operationVersion;
        const requestController = new AbortController();
        followerController = requestController;
        const requestStartedAtMs = Date.now();
        let readingLog = true;
        try {
          const log = await loadLog(
            readySession,
            start.nextCursor,
            new Map(start.fileAccumulator),
            MAX_LOG_PAGES,
            requestController.signal,
            start.epochLogFloor,
            holdMs,
            previous.meta.access !== "edit",
            // This loop tries again itself, so a tab hidden meanwhile stops asking.
            api,
          );
          readingLog = false;
          const accessVersionAtStart = accessVersionRef.current;
          const meta = await loadMeta(readySession, requestController.signal);
          const loaded = { ...(log.hasMore ? previous : log), meta };
          const shown = commit(previous, loaded, expectedVersion, accessVersionAtStart);
          if (shown === null) continue;
          // Edit reads another kind of log, so changing to or from it starts again from the list shown.
          const sameLog = (shown.meta.access === "edit") === (previous.meta.access === "edit");
          halfway = log.hasMore && sameLog ? { shown, log } : null;
          retryDelayMs = RETRY_INITIAL_MS;
          const remainingMs = holdMs - (Date.now() - requestStartedAtMs);
          holdMs = VIEW_LOG_HOLD_MS;
          if (log.nextCursor === previous.nextCursor && remainingMs > 0) {
            await waitForRetry(remainingMs, sessionController.signal);
          }
        } catch (error: unknown) {
          if (!current || operationVersion !== expectedVersion) continue;
          if (
            error instanceof ViewResponseError &&
            error.status === 404 &&
            readingLog &&
            previous.meta.access === "edit"
          ) {
            try {
              const meta = await loadMeta(readySession, sessionController.signal);
              if (meta.access !== "edit") {
                applyDiscussionAccess(readySession, meta.access);
                reload = true;
                continue;
              }
            } catch {
              /* The terminal response below handles removed access. */
            }
          }
          if (error instanceof EpochFloorChangedError) {
            if (error.reason === "epoch")
              setState((value) =>
                value.status === "ready" ? { ...value, resetting: true } : value,
              );
            reload = true;
            continue;
          }
          if (refuseIfTerminal(error)) return;
          try {
            await waitForRetry(retryDelayMs, sessionController.signal);
          } catch {
            return;
          }
          retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS);
        } finally {
          if (followerController === requestController) {
            followerController = null;
          }
        }
      }
    })();
    return () => {
      current = false;
      operationVersion += 1;
      if (refreshReadyStateRef.current === refresh) {
        refreshReadyStateRef.current = null;
      }
      followerController?.abort();
      sessionController.abort();
    };
  }, [readySession, applyDiscussionAccess]);

  const ready = state.status === "ready" ? state : null;
  const meta = ready?.meta ?? null;
  const files = readyFiles ?? NO_FILES;
  const fileMap = useMemo(() => new Map(files.map((file) => [file.path, file])), [files]);
  const rawApp = new URLSearchParams(location.search).get("app");
  const appToOpen = rawApp && PUBLICATION_ID.test(rawApp) ? rawApp : null;
  const appIntent = appToOpen === null ? null : appSignInIntent(location.search);
  const appLanding = appToOpen !== null && !browsingFiles && !editing;
  const sessionApps = ready && publishedApps.session === ready.session ? publishedApps.items : [];
  const onlySessionApp =
    appToOpen === null &&
    files.length > 0 &&
    !editing &&
    surface !== "apps" &&
    sessionApps.length === 1 &&
    !publishedApps.hasMore
      ? sessionApps[0]!
      : null;
  const appTitle =
    appToOpen !== null
      ? (sessionApps.find((item) => item.publicationId === appToOpen)?.name ??
        meta?.subjectName ??
        "Shared app")
      : null;
  const reportPublications = useCallback(
    (items: readonly PublishedAppItem[], hasMore: boolean) => {
      setPublishedApps({ session: readySession ?? "", items, hasMore });
    },
    [readySession],
  );
  useEffect(() => {
    setBrowsingFiles(false);
  }, [readySession, appToOpen]);
  const selected = editing
    ? files.find((file) => file.path === editing.path)
    : (files.find((file) => file.path === selectedPath) ?? defaultSelectedFile(files));
  useEffect(() => {
    if (appLanding && appTitle) {
      document.title = `${appTitle} · dohc`;
    } else if (selected) {
      document.title = `${fileTitle(selected.path)} · dohc`;
    } else if (meta?.subjectName) {
      document.title = `${meta.subjectName} · dohc`;
    } else {
      document.title = "Shared with dohc";
    }
  }, [appLanding, appTitle, selected, meta?.subjectName]);
  // A note an Edit link can change: the page fetches its state while it shows it, so a press soon after can type at
  // once. Pressing Edit keeps the same note, so the press can take that state.
  const shownNote =
    !appLanding &&
    meta?.access === "edit" &&
    meta.effectiveSelector.versionId === null &&
    selected?.contentKind === "text" &&
    /\.md$/i.test(selected.path) &&
    !isCollectionOwnFile(selected.path)
      ? selected.path
      : null;
  const shownSession = ready?.session;
  useEffect(() => {
    if (!shownSession || !shownNote) return;
    let cancelled = false;
    let release: (() => void) | undefined;
    void import("./linkLive")
      .then(({ showLinkDocument }) => {
        if (!cancelled) release = showLinkDocument(shownSession, shownNote);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      release?.();
    };
  }, [shownSession, shownNote]);
  // An open editor stays through every state, so its draft remains recoverable.
  if (!editing) {
    if (state.status === "refused") return <Unavailable />;
    if (state.status === "load-failed") {
      return (
        <StatePage icon="alert" failed title="dohc couldn't open the shared files.">
          <p>Check your connection, then choose Try again.</p>
          <button
            className="handoff-button secondary"
            type="button"
            onClick={() => {
              setState({ status: "loading" });
              setLoadAttempt((attempt) => attempt + 1);
            }}
          >
            Try again
          </button>
        </StatePage>
      );
    }
    if (state.status === "version-mismatch") {
      return (
        // The server serves this page, so a reload brings the version it expects, whichever side is older.
        <StatePage icon="refresh" title="This page does not match its server.">
          <p>Reload it to get the version the server expects.</p>
          <button
            className="handoff-button secondary"
            type="button"
            onClick={() => location.reload()}
          >
            Reload
          </button>
        </StatePage>
      );
    }
    if (state.status === "loading") return <Opening />;
  }
  const fullTree = fileTree(files);
  const tree = withoutCanvasFolder(fullTree);
  const several = files.length > 1;
  const filesShown = several && !editing && !appLanding && (narrow ? filesToggled : !filesToggled);
  const selectFile = (path: string) => {
    if (path !== selected?.path) history.pushState({ file: path }, "", location.href);
    setSelectedPath(path);
    if (narrow) setFilesToggled(false);
  };
  // Markdown edits live; a Collection's own files save through the direct lane.
  const canEditFile =
    !editing &&
    !appLanding &&
    meta?.access === "edit" &&
    meta.effectiveSelector.versionId === null &&
    selected?.contentKind === "text" &&
    (/\.md$/i.test(selected.path) || isCollectionOwnFile(selected.path));
  const badge = meta && !editing && !canEditFile ? accessBadge(meta) : null;
  const segments = selected?.path.split("/") ?? [];
  const subject = meta?.subjectName ?? null;
  // The link's own name, unless the open file or its first folder already says it.
  const namesLink = subject !== null && subject !== segments.at(-1) && subject !== segments[0];
  const toggle = (name: Surface) => (event: MouseEvent<HTMLButtonElement>) => {
    trigger.current = event.currentTarget;
    if (narrow) setFilesToggled(false);
    setSurface((current) => (current === name ? null : name));
  };
  const stopEditing = () => {
    setEditing(null);
    setEditorOpen(false);
    setEditorLoadFailed(false);
  };
  const editingCollectionFile = editing !== null && isCollectionOwnFile(editing.path);
  const editable =
    editing !== null &&
    ready !== null &&
    ready.session === editing.discriminator &&
    ready.meta.access === "edit" &&
    ready.meta.effectiveSelector.versionId === null;
  const available =
    editable &&
    selected !== undefined &&
    (editing.objectId === undefined || selected.objectId === editing.objectId);
  const LinkDocumentEditor = typeof editing?.linkEditor === "function" ? editing.linkEditor : null;
  // The editor mounts once the bar has its place, so Done never shows anywhere else first.
  const editor =
    !editing || !barSlot ? null : editingCollectionFile ? (
      <CollectionFileEditor
        key={`${editing.discriminator}:${editing.path}`}
        session={editing.discriminator}
        path={editing.path}
        blobSha256={editing.blobSha256}
        available={available}
        onClose={stopEditing}
        barSlot={barSlot}
      />
    ) : LinkDocumentEditor ? (
      <LinkDocumentEditor
        key={`${editing.discriminator}:${editing.path}`}
        discriminator={editing.discriminator}
        path={editing.path}
        available={available}
        gone={
          editable &&
          editing.objectId !== undefined &&
          !files.some((file) => file.objectId === editing.objectId)
        }
        onClose={stopEditing}
        barSlot={barSlot}
        onOpenChange={setEditorOpen}
        resolveImage={
          ready
            ? (href) => resolveSharedImage(href, editing.path, fileMap, ready.session)
            : undefined
        }
        otherWay={ready ? <OpenInDohc key={ready.session} session={ready.session} /> : undefined}
      />
    ) : null;
  // The read-only text stays while live editing opens or cannot start, until the editor has the server's text: its
  // early state or a live sync. A Collection's file shows only its editor.
  const reads =
    !appLanding &&
    selected !== undefined &&
    ready !== null &&
    !(editing && !editorLoadFailed && (editingCollectionFile || editorOpen));
  // A link that holds only apps leads with them, unless a direct ?app= link already leads with its launch card.
  const appsLead = appToOpen === null && files.length === 0 && apps === "some" && !editing;
  const discussion = meta?.channel ? "Channel" : "Comments";
  return (
    <div className={editing ? "viewer link-page editing" : "viewer link-page"}>
      {several && !editing && !appLanding ? (
        <nav id="shared-files" aria-label="Shared files" hidden={!filesShown}>
          <FileTree
            tree={tree}
            label="Shared files"
            selected={selected?.path ?? ""}
            onSelect={(file) => selectFile(file.path)}
          />
        </nav>
      ) : null}
      {filesShown && narrow ? (
        <div className="backdrop" onClick={() => setFilesToggled(false)} />
      ) : null}
      <div className="page">
        <header>
          <div className="bar-left">
            {several && !editing && !appLanding ? (
              <button
                className={filesShown ? "icon-button on" : "icon-button"}
                type="button"
                aria-label="Files"
                title="Files"
                aria-expanded={filesShown}
                aria-controls="shared-files"
                onClick={() => {
                  if (narrow) setSurface(null);
                  setFilesToggled((value) => !value);
                }}
              >
                <Icon name="panel-left" />
              </button>
            ) : null}
            <span className="bar-mark">
              <DohcMark />
            </span>
            {appLanding ? (
              <div className="crumbs">
                <b>{appTitle}</b>
              </div>
            ) : namesLink || selected ? (
              <div className="crumbs">
                {namesLink ? <span>{subject}</span> : null}
                {segments.slice(tree === fullTree ? 0 : 1, -1).map((folder, index) => (
                  <span key={index}>{folder}</span>
                ))}
                {selected && (several || editing) ? <b>{segments.at(-1)}</b> : null}
                {/* A link to one file has no list to open, so its file list is this one name. */}
                {selected && !several && !editing ? (
                  <nav aria-label="Shared files">
                    <button
                      className="file selected"
                      type="button"
                      onClick={() => selectFile(selected.path)}
                    >
                      <Icon name={fileIcon(selected.path)} />
                      <span>{segments.at(-1)}</span>
                    </button>
                  </nav>
                ) : null}
              </div>
            ) : null}
          </div>
          {editing ? (
            <div className="header-actions">
              {ready ? (
                <button
                  className={surface === "comments" ? "icon-button on" : "icon-button"}
                  type="button"
                  aria-label={discussion}
                  title={discussion}
                  aria-expanded={surface === "comments"}
                  aria-controls="link-discussion"
                  onClick={toggle("comments")}
                >
                  <Icon name="message" />
                  {!meta?.channel && comments.count > 0 ? (
                    <span>
                      {comments.count}
                      {comments.more ? "+" : ""}
                    </span>
                  ) : null}
                </button>
              ) : null}
              <div className="editor-bar-slot" ref={setBarSlot}>
                {editing.linkEditor === "loading" && (
                  <button type="button" className="handoff-button secondary" onClick={stopEditing}>
                    Done
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="header-actions">
              <span className="freshness">{updated}</span>
              <button
                className={surface === "comments" ? "icon-button on" : "icon-button"}
                type="button"
                aria-label={discussion}
                title={discussion}
                aria-expanded={surface === "comments"}
                aria-controls="link-discussion"
                onClick={toggle("comments")}
              >
                <Icon name="message" />
                {!meta?.channel && comments.count > 0 ? (
                  <span>
                    {comments.count}
                    {comments.more ? "+" : ""}
                  </span>
                ) : null}
              </button>
              {apps === "some" ? (
                <button
                  className={surface === "apps" ? "icon-button on" : "icon-button"}
                  type="button"
                  aria-label="Apps"
                  title="Apps"
                  aria-expanded={surface === "apps" || appsLead}
                  aria-controls="link-apps"
                  // Leading apps are already open, so the button closes anything over them and takes the reader there.
                  onClick={
                    appsLead
                      ? () => {
                          setSurface(null);
                          document.getElementById(SURFACE_ID.apps)?.focus();
                        }
                      : toggle("apps")
                  }
                >
                  <Icon name="grid" />
                </button>
              ) : null}
              <button
                className={surface === "agent" ? "icon-button agent on" : "icon-button agent"}
                type="button"
                aria-label="Use with an agent"
                title="Use with an agent"
                aria-expanded={surface === "agent"}
                aria-controls="link-agent"
                onClick={toggle("agent")}
              >
                <Icon name="bot" />
              </button>
              <button
                className={
                  surface === "more" || surface === "about" || (narrow && surface === "agent")
                    ? "icon-button on"
                    : "icon-button"
                }
                type="button"
                aria-label="More"
                title="More"
                aria-expanded={surface === "more"}
                aria-controls="link-more"
                onClick={toggle("more")}
              >
                <Icon name="ellipsis" />
              </button>
              {badge ? (
                <span className="badge" title={badge.reason}>
                  {badge.label}
                </span>
              ) : null}
              {canEditFile && selected && ready ? (
                <button
                  className="handoff-button primary"
                  type="button"
                  onClick={() => {
                    setSurface(null);
                    setEditorLoadFailed(false);
                    const request = {
                      discriminator: ready.session,
                      path: selected.path,
                      blobSha256: selected.blobSha256,
                      objectId: selected.objectId,
                      linkEditor: isCollectionOwnFile(selected.path) ? null : ("loading" as const),
                    };
                    setEditing(request);
                    if (request.linkEditor === "loading") {
                      const finish = (linkEditor: LinkEditor | "failed") =>
                        setEditing((current) =>
                          current === request ? { ...request, linkEditor } : current,
                        );
                      void import("./LinkDocumentEditor").then(
                        (module) => finish(module.LinkDocumentEditor),
                        () => finish("failed"),
                      );
                    }
                  }}
                >
                  <Icon name="pencil" size={14} />
                  {/* The button's name stays Edit file. Its second word is for screen readers only. */}
                  Edit<span className="sr-only"> file</span>
                </button>
              ) : null}
            </div>
          )}
        </header>
        <div className="layout">
          <div className="scroller" ref={scrollerRef}>
            {appLanding && appToOpen !== null && ready && !editing ? (
              <main className="column app-landing-column">
                <OpenSharedApp
                  key={ready.session}
                  session={ready.session}
                  publicationId={appToOpen}
                  intent={appIntent}
                  leading
                  title={appTitle ?? undefined}
                  onBrowseFiles={files.length > 0 ? () => setBrowsingFiles(true) : undefined}
                />
              </main>
            ) : (
              <div className="column">
                {appToOpen !== null && ready && !editing ? (
                  <OpenSharedApp
                    key={ready.session}
                    session={ready.session}
                    publicationId={appToOpen}
                    intent={appIntent}
                    title={appTitle ?? undefined}
                  />
                ) : onlySessionApp !== null && ready ? (
                  <OpenSharedApp
                    key={`${ready.session}:${onlySessionApp.publicationId}`}
                    session={ready.session}
                    publicationId={onlySessionApp.publicationId}
                  />
                ) : null}
                {selected ? <h1 className="page-title">{fileTitle(selected.path)}</h1> : null}
                <main className="content">
                  {editing ? (
                    <EditorLoadBoundary
                      key={`${editing.discriminator}:${editing.path}`}
                      onError={() => setEditorLoadFailed(true)}
                      loadFailed={editing.linkEditor === "failed"}
                      fallback={
                        <div className="edit-notice" role="alert">
                          <span className="tile bad">
                            <Icon name="alert" />
                          </span>
                          <div>
                            <p className="edit-notice-title">dohc could not open the editor.</p>
                            <p>Reload the page to get the latest version.</p>
                            <div className="edit-notice-actions">
                              <button
                                className="handoff-button primary"
                                type="button"
                                onClick={() => location.reload()}
                              >
                                Reload
                              </button>
                              <button
                                className="handoff-button secondary"
                                type="button"
                                onClick={stopEditing}
                              >
                                Done
                              </button>
                            </div>
                          </div>
                        </div>
                      }
                    >
                      {editingCollectionFile ? (
                        <Suspense fallback={null}>{editor}</Suspense>
                      ) : (
                        editor
                      )}
                    </EditorLoadBoundary>
                  ) : null}
                  {reads && ready && selected ? (
                    <FileView
                      scope={previewScope}
                      session={ready.session}
                      file={selected}
                      files={files}
                      cache={blobCache}
                      onSelect={selectFile}
                      onStaleBlob={refreshStaleBlob}
                    />
                  ) : !editing && apps === "none" ? (
                    <div className="empty-state">
                      {EMPTY_PICTURE}
                      <p>No files on this link yet. This page shows them as soon as they arrive.</p>
                    </div>
                  ) : null}
                </main>
              </div>
            )}
          </div>
          {ready && (!editing || surface === "comments") ? (
            <div
              className="side-panel"
              id="link-discussion"
              tabIndex={-1}
              data-open={surface === "comments"}
              inert={surface !== "comments"}
            >
              <button
                className="icon-button panel-close"
                type="button"
                aria-label={`Close ${discussion.toLowerCase()}`}
                title="Close"
                onClick={closeSurface}
              >
                <Icon name="x" />
              </button>
              {/* A Group share's conversation is its channel; any other share's is its discussion. */}
              <LinkChannelPanel
                session={ready.session}
                channelWireId={ready.meta.channel?.channelWireId ?? null}
                fallback={
                  <CommentsPanel
                    access={ready.meta.access}
                    session={ready.session}
                    onAccessChange={applyDiscussionAccess}
                    onCount={countComments}
                  />
                }
              />
            </div>
          ) : null}
        </div>
        {ready && editing && surface === "comments" ? (
          <div className="backdrop narrow-only" onClick={closeSurface} />
        ) : null}
        {ready && !editing ? (
          <>
            {surface !== null ? (
              <div
                className={surface === "comments" ? "backdrop narrow-only" : "backdrop"}
                onClick={closeSurface}
              />
            ) : null}
            <div className="popover" id="link-agent" tabIndex={-1} hidden={surface !== "agent"}>
              <LinkAgent secret={agentLink.current.secret} />
            </div>
            <div className="popover" id="link-about" tabIndex={-1} hidden={surface !== "about"}>
              <LinkAbout meta={ready.meta} fileCount={files.length} updated={updated} />
            </div>
            <div
              className={appsLead ? "popover apps-lead" : "popover"}
              id="link-apps"
              tabIndex={-1}
              hidden={surface !== "apps" && !appsLead}
            >
              <PublishedApps
                session={ready.session}
                onState={setApps}
                onPublications={reportPublications}
              />
            </div>
            <div
              className="popover link-more"
              id="link-more"
              tabIndex={-1}
              hidden={surface !== "more"}
            >
              {narrow ? (
                <button className="menu-item" type="button" onClick={() => setSurface("agent")}>
                  <Icon name="bot" />
                  Use with an agent
                </button>
              ) : null}
              {agentLink.current.secret ? (
                <CopyShareLink secret={agentLink.current.secret} menu />
              ) : null}
              <button className="menu-item" type="button" onClick={() => setSurface("about")}>
                <Icon name="info" />
                About this link
              </button>
              <OpenInDohc key={ready.session} session={ready.session} />
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
