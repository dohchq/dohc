import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bug,
  Copy,
  FileText,
  MessageCircle,
  Pause,
  RotateCw,
  Save,
  X,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  APP_VIEW_LIMIT,
  type BrowserViewEvent,
  type BrowserViewRequest,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { openLinkExternally } from "../linkActivation";
import { refuse, refuseWidget } from "../reducedMotion";
import { textHash } from "../textHash";
import type { MenuItem } from "../ui/Menu";
import { cleanStartPageUrl, normalizeBrowserUrl, safeBrowserTitle } from "./browserUrl";
import { usePageLight } from "./AgentLight";
import { clipBrowserToNote } from "./CanvasFooter";
import { appendRoomDraft } from "./CanvasRoom";
import { useSeenWidget } from "./seen";
import { WidgetActions } from "./WidgetSettings";
import type { CanvasContext, Placement, Source } from "./types";

type BrowserSource = Extract<Source, { kind: "browser" }>;
type NavState = Extract<BrowserViewEvent, { kind: "state" }>;
type Action = Exclude<BrowserViewRequest["action"], "open" | "close" | "auth" | "hostAck">;
type Login = { username: string; password: string } | { cancel: true };
type Props = {
  ctx: CanvasContext;
  canvasId: string;
  placement: Placement;
  source: BrowserSource;
  running: boolean;
  onOpen: () => void;
  onPause: () => void;
  /** Says whether the layout took it. */
  onSaveStart: (url: string, title: string) => boolean;
  onTitle?: (title: string) => void;
  // The full address this page first opens, which its card saves without sign-in details. Read once.
  takeLaunch?: () => string | undefined;
};

const OPEN_FAILED = "dohc could not open this page.";
const NAV_FAILED = "dohc could not navigate this page.";
const hostOf = (url: string) => URL.parse(url)?.host || url;
const blank = (url: string | undefined) => !url || url === "about:blank";

// What the … menu and the page's own right-click menu hand to a note or the Room.
function handoff(props: Props, kind: "clip-to-note" | "add-to-room-draft", page: Page) {
  const { ctx, placement } = props;
  const url = cleanStartPageUrl(page.url);
  if (!url) {
    refuseWidget(document.querySelector(`[data-cv-id="${CSS.escape(placement.id)}"]`));
    return ctx.report("dohc can’t hand on this address. It keeps up to 2048 characters.");
  }
  const { x, y, width } = placement.bounds;
  const title = safeBrowserTitle(page.title, page.url);
  const excerpt = { url, title, selectionText: page.selection };
  if (kind === "clip-to-note")
    void clipBrowserToNote(ctx, { ...excerpt, at: { x: x + width + 20, y } });
  else appendRoomDraft(ctx, excerpt);
}
type Page = { url: string; title?: string; selection?: string };
type Live = { act: (a: Action) => void; saved: string; ready: boolean };
const item = (id: string, label: string, Icon: LucideIcon, onSelect: () => void): MenuItem => ({
  id,
  label,
  icon: <Icon size={15} />,
  onSelect,
});
function menu(props: Props, page: Page, live?: Live) {
  const start = live && cleanStartPageUrl(page.url);
  const items = [
    item("external", "Open in browser", ArrowUpRight, () => {
      void openLinkExternally(page.url);
    }),
    item("copy", "Copy link", Copy, () => {
      void navigator.clipboard.writeText(page.url).then(
        () => props.ctx.notice("Link copied."),
        (cause) => props.ctx.report("Couldn’t copy the link.", cause),
      );
    }),
    live &&
      start !== live.saved &&
      item("start", "Set start page", Save, () =>
        props.onSaveStart(page.url, safeBrowserTitle(page.title, page.url)),
      ),
    item("clip", "Clip to note", FileText, () => handoff(props, "clip-to-note", page)),
    item("room", "Add to Room draft", MessageCircle, () =>
      handoff(props, "add-to-room-draft", page),
    ),
    live?.ready && item("devtools", "Toggle DevTools", Bug, () => live.act("toggleDevTools")),
    live && item("pause", "Pause page", Pause, props.onPause),
  ];
  return items.filter((item): item is MenuItem => !!item);
}

function Badge({ profile }: { profile: BrowserSource["profile"] }) {
  return profile === "incognito" ? <span className="cv-browser-badge">Incognito</span> : null;
}

// A site's own sign-in. Only the person answers it; an agent never sees the prompt or its fields.
function SignIn(props: { auth: NonNullable<NavState["auth"]>; answer(login: Login): void }) {
  const { auth, answer } = props;
  return (
    <form
      className="cv-browser-auth"
      aria-label={`Sign in to ${auth.host}`}
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        answer({ username: String(form.get("username")), password: String(form.get("password")) });
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        answer({ cancel: true });
      }}
    >
      <strong>Sign in to {auth.host}</strong>
      {auth.realm && <p>The site says: “{auth.realm}”</p>}
      <label>
        Username
        <input name="username" autoComplete="username" spellCheck={false} />
      </label>
      <label>
        Password
        <input name="password" type="password" autoComplete="current-password" />
      </label>
      <div>
        <button type="button" className="cv-btn" onClick={() => answer({ cancel: true })}>
          Cancel
        </button>
        <button type="submit" className="cv-btn">
          Sign in
        </button>
      </div>
    </form>
  );
}

const startOf = (url: string, profile: string) =>
  textHash(JSON.stringify([url, profile])).toString(36);

/** Compares a web page's saved address, for a card that shows nothing else of the page. */
export function useSeenStart(source: { url: string; profile: string }): void {
  const widget = useSeenWidget();
  const start = startOf(source.url, source.profile);
  useEffect(() => widget?.show("start", start), [widget, start]);
}

/** A web page on the canvas. A saved one waits behind its address until someone opens it. */
export function CanvasBrowser(props: Props) {
  const { source, running } = props;
  const widget = useSeenWidget();
  // An open page does not move to a start page saved elsewhere, which shows the next time.
  const start = startOf(source.url, source.profile);
  const [shown, setShown] = useState(start);
  if (!running && shown !== start) setShown(start);
  useEffect(() => widget?.show("start", shown), [widget, shown]);
  if (running)
    return (
      <LiveBrowser
        {...props}
        onSaveStart={(url, title) => {
          const saved = cleanStartPageUrl(url);
          if (!props.onSaveStart(url, title) || !saved) return false;
          const next = startOf(saved, source.profile);
          setShown(next);
          widget?.show("start", next, true);
          return true;
        }}
      />
    );
  return (
    <div className="cv-empty cv-browser-cover">
      <WidgetActions items={menu(props, { url: source.url, title: source.title })} />
      <Badge profile={source.profile} />
      <p className="select-text break-all">{source.url}</p>
      <button className="cv-btn" data-testid="browser-open" onClick={props.onOpen}>
        Open
      </button>
    </div>
  );
}

function LiveBrowser(props: Props) {
  const { ctx, canvasId, placement, source } = props;
  const { workspaceId } = ctx;
  // A start page or profile changed elsewhere never moves a page that is already open.
  const [initial] = useState(() => ({ ...source, url: props.takeLaunch?.() ?? source.url }));
  const viewId = useRef(crypto.randomUUID()).current;
  const [launch, setLaunch] = useState({ count: 0, url: initial.url });
  const [opened, setOpened] = useState<{ partition: string } | { error: string } | null>(null);
  const [nav, setNav] = useState<NavState | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [fullscreen, setFullscreen] = useState(false);
  const address = useRef<HTMLInputElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const url = blank(nav?.url) ? launch.url : nav!.url;
  const ready = !!opened && "partition" in opened;
  const control = nav?.crashed ? "none" : nav?.control;
  usePageLight(placement.id, control === "agent");
  // An agent takes control only to act on the page, and nothing else says that the page changed.
  const widget = useSeenWidget();
  const before = useRef(control);
  useEffect(() => {
    if (before.current === "agent" && control === "none") widget?.markUnseen();
    before.current = control;
  }, [widget, control]);
  const here = useRef({ url, title: nav?.title, launch: launch.url, dead: true });
  here.current = { url, title: nav?.title, launch: launch.url, dead: !ready || !!nav?.crashed };
  useEffect(() => {
    let alive = true;
    setOpened(null);
    setNav(null);
    setFullscreen(false);
    bridge()
      .browserView({
        action: "open",
        workspaceId,
        viewId,
        canvasId,
        placementId: placement.id,
        url: launch.url,
        profile: initial.profile,
      })
      .then(
        (result) => alive && result.kind === "opened" && setOpened(result),
        (cause) => {
          const detail = ipcErrorMessage(cause, "");
          if (alive) setOpened({ error: detail.includes(APP_VIEW_LIMIT) ? detail : OPEN_FAILED });
        },
      );
    return () => {
      alive = false;
      void bridge()
        .browserView({ action: "close", workspaceId, viewId })
        .catch(() => undefined);
    };
  }, [launch, workspaceId, viewId, canvasId, placement.id, initial.profile]);
  const relaunch = useCallback(
    (to?: string) =>
      setLaunch((before) => ({ count: before.count + 1, url: to ?? here.current.url })),
    [],
  );
  const act = useCallback(
    (action: Action, target?: string) => {
      const request: BrowserViewRequest =
        action === "navigate"
          ? { action, workspaceId, viewId, url: target ?? "" }
          : { action, workspaceId, viewId };
      bridge()
        .browserView(request)
        .catch((cause) =>
          latest.current.ctx.report(action === "navigate" ? OPEN_FAILED : NAV_FAILED, cause),
        );
    },
    [workspaceId, viewId],
  );
  useEffect(
    () =>
      bridge().onBrowserViewEvent((event) => {
        if (!("viewId" in event) || event.viewId !== viewId) return;
        const { ctx, onTitle } = latest.current;
        if (event.kind === "state") {
          setNav(event);
          const at = blank(event.url) ? here.current.launch : event.url;
          onTitle?.(safeBrowserTitle(event.title, at) || hostOf(at));
        } else if (event.kind === "download-blocked") {
          const page = here.current.url;
          if (event.asked) refuseWidget(address.current);
          ctx.report(
            `dohc did not download ${event.filename}. Download it from your own browser.`,
            undefined,
            null,
            "browser-download:" + viewId,
            undefined,
            { label: "Open in browser", run: () => void openLinkExternally(page), ends: true },
          );
        } else if (event.kind === "external-link") void openLinkExternally(event.url);
        else if (event.kind === "open-link-beside") {
          const next = normalizeBrowserUrl(event.url);
          if (!next.ok) {
            refuseWidget(address.current);
            return ctx.report(next.error);
          }
          const { x, y, width } = latest.current.placement.bounds;
          const at = { x: x + width + 20, y };
          const beside = { kind: "browser", url: next.url, profile: initial.profile } as const;
          ctx.open(beside, at, event.background ? "background" : undefined);
        } else if (event.kind === "context-action")
          handoff(latest.current, event.action, {
            ...here.current,
            selection: event.selectionText,
          });
        else if (event.kind === "shortcut") {
          const primary = event.ctrlKey || event.metaKey;
          const key = event.key.toLowerCase();
          if (event.key === "F5" || (primary && !event.shiftKey && key === "r")) {
            if (here.current.dead) relaunch();
            else act("reload");
          } else if (primary && event.shiftKey && key === "i") act("toggleDevTools");
          else if (event.altKey && event.key === "ArrowLeft") act("back");
          else if (event.altKey && event.key === "ArrowRight") act("forward");
          else {
            const { key, code, ctrlKey, shiftKey, altKey, metaKey } = event;
            const init = { key, code, ctrlKey, shiftKey, altKey, metaKey };
            window.dispatchEvent(
              new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }),
            );
          }
        }
      }),
    [viewId, act, relaunch, initial.profile],
  );
  // A paused or closed page leaves no title behind.
  useEffect(() => () => latest.current.onTitle?.(""), []);
  const attach = useCallback((element: Electron.WebviewTag | null) => {
    if (!element) return;
    const enter = () => setFullscreen(true);
    const leave = () => setFullscreen(false);
    element.addEventListener("enter-html-full-screen", enter);
    element.addEventListener("leave-html-full-screen", leave);
    return () => {
      element.removeEventListener("enter-html-full-screen", enter);
      element.removeEventListener("leave-html-full-screen", leave);
    };
  }, []);
  const page = { url, title: nav?.title };
  return (
    <div className="cv-live cv-browser">
      <WidgetActions items={menu(props, page, { act, saved: source.url, ready })} />
      <form
        className="cv-browser-bar"
        onSubmit={(event) => {
          event.preventDefault();
          const next = normalizeBrowserUrl(draft ?? url);
          if (!next.ok) {
            refuse(address.current);
            return setError(next.error);
          }
          setDraft(null);
          address.current?.blur();
          if (here.current.dead) relaunch(next.url);
          else act("navigate", next.url);
        }}
      >
        {(["Back", "Forward"] as const).map((label) => (
          <button
            key={label}
            type="button"
            aria-label={label}
            title={label}
            disabled={!nav?.[label === "Back" ? "canGoBack" : "canGoForward"]}
            onClick={() => act(label === "Back" ? "back" : "forward")}
          >
            {label === "Back" ? <ArrowLeft size={15} /> : <ArrowRight size={15} />}
          </button>
        ))}
        <button
          type="button"
          aria-label={nav?.loading && !nav.crashed ? "Stop" : "Reload"}
          title={nav?.loading && !nav.crashed ? "Stop" : "Reload"}
          disabled={!ready}
          onClick={() => (nav?.crashed ? relaunch() : act(nav?.loading ? "stop" : "reload"))}
        >
          {nav?.loading && !nav.crashed ? <X size={15} /> : <RotateCw size={15} />}
        </button>
        <input
          ref={address}
          aria-label="Web address"
          aria-invalid={!!error}
          spellCheck={false}
          value={draft ?? url}
          onFocus={(event) => {
            setDraft(url);
            event.currentTarget.select();
          }}
          onChange={(event) => {
            setDraft(event.target.value);
            setError("");
          }}
          onBlur={() => {
            setDraft(null);
            setError("");
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.blur();
          }}
        />
        <Badge profile={initial.profile} />
        {nav?.control === "agent" && (
          <span role="status" className="cv-browser-badge">
            Agent in control
          </span>
        )}
      </form>
      {error && (
        <p role="alert" className="cv-browser-note">
          {error}
        </p>
      )}
      {nav?.crashed ? (
        <div role="alert" className="cv-app-ended">
          This page stopped working.
          <button onClick={() => relaunch()}>Reload</button>
        </div>
      ) : nav?.failed ? (
        <div role="alert" className="cv-app-ended">
          {nav.failed.description || OPEN_FAILED}
          <button onClick={() => act("reload")}>Retry</button>
        </div>
      ) : null}
      {opened && "error" in opened ? (
        <div role="alert" className="cv-empty">
          <p>{opened.error}</p>
          <button className="cv-btn" onClick={() => relaunch()}>
            Try again
          </button>
        </div>
      ) : (
        <div className="cv-browser-page">
          {ready && (
            <webview
              key={launch.count}
              ref={attach}
              data-testid="browser-view-webview"
              data-cv-view={viewId}
              src="about:blank"
              partition={opened.partition}
            />
          )}
          {(!nav || nav.loading) && (
            <div
              role="progressbar"
              aria-label="Loading page"
              className="dohc-reveal-if-slow pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden"
            >
              <div className="dohc-progress-slide h-full bg-accent" />
            </div>
          )}
          {nav?.auth && (
            <SignIn
              key={nav.auth.challengeId}
              auth={nav.auth}
              answer={(login) =>
                void bridge()
                  .browserView({
                    action: "auth",
                    workspaceId,
                    viewId,
                    challengeId: nav.auth!.challengeId,
                    ...login,
                  })
                  .catch((cause) => latest.current.ctx.report(NAV_FAILED, cause))
              }
            />
          )}
          {fullscreen && (
            <p role="status" className="cv-browser-hint">
              Press Esc to exit fullscreen
            </p>
          )}
        </div>
      )}
    </div>
  );
}
