import type { Card } from "@dohc/workspace-contracts/canvas";
import type { BrowserCanvases, BrowserCanvasSummary } from "@dohc/workspace-contracts/canvas-view";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import type { Ended } from "./ChatChannel";
import { canvasRows } from "./canvasGeometry";
import { useCanvas } from "./canvasRead";
import { CanvasStage } from "./CanvasStage";
import { DiscardDraft } from "./DiscardDraft";
import {
  pageToEdit,
  WidgetBody,
  widgetFace,
  type HomeFiles,
  type OpenCanvas,
} from "./CanvasWidget";
import { HomeSearch, useSearchShortcut } from "./HomeSearch";
import { DohcMark, Icon } from "./icons";
import { leaveWords, useKeptLists, useListChanges } from "./KeptListChanges";
import { lastCanvas, rememberCanvas } from "./lastCanvas";
import type { LiveNote } from "./liveNote";
import { filesFromAccumulator } from "./model";
import { navigate } from "./navigate";
import { LaunchFailure } from "./OpenSharedApp";
import { WORKSPACES_PATH } from "./pages";
import { RETRY_BUDGET_MS, RETRY_INITIAL_MS, RETRY_MAX_MS } from "./retry";
import {
  loadCurrentState,
  StatePage,
  TooManyFilesError,
  useBlobPreviewCache,
  useNarrow,
  VersionMismatchError,
  waitForRetry,
} from "./viewFiles";
import type { SignOutThrough } from "./WorkspaceApp";
import { canvasParameter, ownerCanvasPath, ownerFilePath, ownerPagePath } from "./workspaceTarget";
import "./workspace.css";
import "./canvas.css";

const UNSAVED = {
  title: "Discard your unsaved changes?",
  body: ["A list on this canvas has a change that isn't saved."],
  keep: "Cancel",
  discard: "Discard",
};
// Files move often while an agent works. A page's images need the list only now and then.
const FILES_EVERY_MS = 30_000;

type OpenState = { widget?: string } | null;
const openedWidget = () => (history.state as OpenState)?.widget ?? null;

/**
 * A list with an unsaved change stays as it was until the person saves or discards it, even when its widget
 * changed or went away elsewhere.
 */
function keepUnsaved(
  before: OpenCanvas,
  now: OpenCanvas | null,
  unsaved: ReadonlySet<string>,
): OpenCanvas {
  if (!now) return before;
  const kept = before.layout.cards.filter((card) => unsaved.has(card.id));
  const references = { ...now.references };
  for (const { reference } of kept) {
    const to = before.references[reference];
    if (to) references[reference] = to;
  }
  const cards = [...now.layout.cards.filter((card) => !unsaved.has(card.id)), ...kept];
  return { ...now, layout: { ...now.layout, cards }, references };
}

/** An owner's canvases in a browser. The page knows only the canvas answer, never who may read what. */
export default function OwnerCanvas({
  workspaceId,
  asked,
  account,
  signingOut,
  signOutError,
  onSignOut,
  onSessionEnded,
  onCollectionDirty,
  onUnsent,
  nameFor,
  toastSlot,
  kept: unsentText,
}: {
  workspaceId: string;
  /** The canvas the address named, or "" for the one last used here. */
  asked: string;
  account: { id: string; name: string };
  signingOut: boolean;
  signOutError: string | null;
  onSignOut(through?: SignOutThrough): void;
  onSessionEnded(): void;
  onCollectionDirty(dirty: boolean): void;
  onUnsent(path: string, text: string, discarded?: boolean): void;
  nameFor(path: string): string;
  toastSlot: HTMLElement | null;
  kept: ReactNode;
}) {
  const session = `owner.${workspaceId}`;
  const narrow = useNarrow();
  const [canvasId, setCanvasId] = useState<string | null>(
    () => asked || lastCanvas(account.id, workspaceId),
  );
  // Only a canvas this browser remembered gives way to another. One the person chose says why it can't open.
  const remembered = useRef(!asked);
  const { lists, ask, dropQuestion } = useKeptLists()!;
  const { view, accountKnown, recheck, restored, latest, retry } = useCanvas(
    workspaceId,
    canvasId,
    account.id,
    () => {
      lists.signedOut();
      onSessionEnded();
    },
  );
  const listChanges = useListChanges(lists)!.changes.length;
  // Nobody else learns of this account's changes, and none of them can be sent.
  useLayoutEffect(() => {
    if (view.status !== "other-account") return;
    lists.clear();
    dropQuestion();
  }, [view.status, lists, dropQuestion]);
  // The lists with an unsaved change. Counting them draws the canvas again once one is saved.
  const dirty = useRef(new Set<string>()),
    [, setUnsaved] = useState(0);
  const last = useRef<OpenCanvas | null>(null);
  const answer = view.status === "ready" ? view.answer : null;
  // Unsent text stays off the page while another account may be signed in.
  const kept = accountKnown ? unsentText : null;
  let canvas = answer?.canvas ?? null;
  if (answer && last.current && dirty.current.size) {
    const { id } = last.current.layout;
    if (canvas ? canvas.layout.id === id : !canvasId || canvasId === id)
      canvas = keepUnsaved(last.current, canvas, dirty.current);
  }
  if (canvas) last.current = canvas;
  const shownId = canvas?.layout.id ?? null;
  // The tabs stay while the next canvas opens. Once one can't open, nothing says who may see their names.
  const canvases = useRef<BrowserCanvases["canvases"]>([]);
  if (answer) canvases.current = answer.canvases;
  else if (view.status !== "loading") {
    canvases.current = [];
    last.current = null;
  }

  const [openId, setOpenId] = useState<string | null>(openedWidget);
  // Discarding draws the lists afresh, so nothing discarded stays on screen if leaving then fails.
  const [discards, setDiscards] = useState(0);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  // The page being edited, and its question before unsent text would go with it. Choosing Edit chose this page,
  // so a widget that shows another one, or none, stops editing.
  const [editing, setEditing] = useState<{ card: string; page: string } | null>(null);
  const pageOf = (cardId: string) =>
    canvas &&
    pageToEdit(
      canvas.layout.cards.find((card) => card.id === cardId),
      canvas,
    );
  const editingId = editing && pageOf(editing.card) === editing.page ? editing.card : null;
  useEffect(() => {
    if (editing && !editingId) setEditing(null);
  }, [editing, editingId]);
  const leavePage = useRef<LiveNote["leave"] | null>(null);
  const guard = useCallback((action: () => void, asked = false) => {
    // Leaving can fail. The page is closed first, so what the person types after that starts afresh.
    const end = () => {
      flushSync(() => setEditing(null));
      action();
    };
    const rest = () => (leavePage.current ?? ((run) => run()))(end);
    if (!asked && dirty.current.size) setLeaving(() => rest);
    else rest();
  }, []);
  const discardTyping = () => {
    dirty.current.clear();
    onCollectionDirty(false);
    setDiscards((count) => count + 1);
  };
  // Another page doesn't keep the list changes this one holds, so it asks in one question with any typing.
  const leaveTo = async (href: string) => {
    const go = () => {
      lists.allowLeaving();
      navigate.to(href);
    };
    if (!lists.count) return guard(go);
    // Another account isn't told what this one kept. With no answer, the page already says there's something.
    if (!(await lists.ready()) && (lists.away || !lists.unanswered)) return;
    if (!lists.count) return guard(go);
    if (!(await ask(leaveWords(lists.count, dirty.current.size > 0)))) return;
    discardTyping();
    guard(go, true);
  };
  const markDirty = useCallback(
    (cardId: string, value: boolean) => {
      if (value) dirty.current.add(cardId);
      else dirty.current.delete(cardId);
      setUnsaved(dirty.current.size);
      onCollectionDirty(dirty.current.size > 0);
    },
    [onCollectionDirty],
  );

  const show = useCallback((id: string) => {
    remembered.current = false;
    setOpenId(openedWidget());
    setCanvasId(id);
  }, []);
  const go = (id: string) => {
    if (id === (canvasId ?? shownId)) return;
    guard(() => {
      history.pushState(null, "", ownerCanvasPath(workspaceId, id));
      show(id);
    });
  };
  const current = useRef(shownId);
  current.current = shownId ?? canvasId;
  useEffect(() => {
    const back = () => {
      const id = canvasParameter(location.search);
      if (!id || id === current.current) return setOpenId(openedWidget());
      const from = current.current ?? "";
      let left = false,
        asked = false;
      guard(() => {
        left = true;
        if (asked) history.replaceState(null, "", ownerCanvasPath(workspaceId, id));
        show(id);
      });
      if (left) return;
      // The unsaved change is still on the canvas being left, so its address comes back until the person decides.
      asked = true;
      history.pushState(null, "", ownerCanvasPath(workspaceId, from));
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, [workspaceId, show, guard]);

  // The address names the canvas that opened, and this browser remembers it.
  useEffect(() => {
    if (!shownId) return;
    // Once open it is the one the person is on, so losing it says so.
    remembered.current = false;
    rememberCanvas(account.id, workspaceId, shownId);
    if (canvasParameter(location.search) !== shownId)
      history.replaceState(history.state, "", ownerCanvasPath(workspaceId, shownId));
  }, [account.id, workspaceId, shownId]);
  useEffect(() => {
    document.title = canvas ? `${canvas.layout.title} · dohc` : "dohc";
  }, [canvas?.layout.title]);
  // The sign-in page after this one names no canvas.
  useEffect(
    () => () => {
      document.title = "dohc";
    },
    [],
  );
  useEffect(() => {
    if (!answer || shownId) return;
    // A canvas remembered from last time can be gone. A home with none opens its files.
    if (!answer.canvases.length) {
      // The files are another page, which wouldn't have the list changes this one keeps.
      if (!listChanges) navigate.replace(ownerPagePath(workspaceId));
    } else if (canvasId && remembered.current) setCanvasId(null);
  }, [answer, shownId, canvasId, workspaceId, listChanges]);

  const open = useCallback((id: string) => {
    history.pushState({ widget: id }, "");
    setOpenId(id);
  }, []);
  const close = useCallback(() => {
    if (openedWidget()) history.back();
    else setOpenId(null);
  }, []);
  const opened = openId !== null && !!canvas?.layout.cards.some((card) => card.id === openId);
  useEffect(() => {
    if (!opened || leaving) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      // A question open over the widget takes this Escape.
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [opened, leaving, close]);

  const [needFiles, setNeedFiles] = useState(false);
  const previewAnswer =
    accountKnown && view.status === "ready" && !view.resetting && answer?.canvas ? answer : null;
  const previewScope = previewAnswer
    ? JSON.stringify([session, previewAnswer.epochLogFloor])
    : null;
  const files = useHomeFiles(session, needFiles, previewAnswer, restored);
  const cache = useBlobPreviewCache(previewScope);
  const ended = useCallback(
    (reason: Ended) => (reason === "signed-out" ? onSessionEnded() : recheck()),
    [onSessionEnded, recheck],
  );
  const staleBlob = useCallback(
    async (path: string, blobSha256: string) => {
      const now = await latest();
      return (
        now !== null &&
        !Object.values(now.canvas?.references ?? {}).some(
          (to) => to.kind === "file" && to.path === path && to.blobSha256 === blobSha256,
        )
      );
    },
    [latest],
  );
  const [searching, setSearching] = useState(false);
  const ready = view.status === "ready";
  useSearchShortcut(ready, () => setSearching(true));
  // Search closes with the canvas, and does not come back by itself.
  useEffect(() => {
    if (!ready) setSearching(false);
  }, [ready]);
  const openFile = (path: string) => {
    const card = canvas?.layout.cards.find((item) => {
      const to = canvas.references[item.reference];
      return to?.kind === "file" && to.path === path;
    });
    if (card) return card.id === openId ? undefined : open(card.id);
    void leaveTo(ownerFilePath(workspaceId, path));
  };
  const leave = (event: MouseEvent<HTMLAnchorElement>) => {
    const { href } = event.currentTarget;
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void leaveTo(href);
  };

  if (view.status === "other-account" || view.status === "refused") {
    const refused = view.status === "refused";
    return (
      <StatePage
        icon={refused ? "unlink" : "users"}
        title={
          view.status === "other-account"
            ? `This browser is now signed in as ${view.name}.`
            : "dohc could not open this workspace with this account."
        }
      >
        <p>
          {refused
            ? `This browser is signed in as ${account.name}. Switch to the account that owns this workspace.`
            : `Sign in as ${account.name} to keep working here.`}
        </p>
        {kept}
        <button
          className="handoff-button secondary"
          type="button"
          disabled={signingOut}
          onClick={() => onSignOut()}
        >
          {signingOut ? "Signing out…" : "Switch account"}
        </button>
        {signOutError && (
          <LaunchFailure
            role="alert"
            message="dohc could not sign you out. Choose Switch account to try again."
          />
        )}
      </StatePage>
    );
  }
  if (view.status === "too-many")
    return (
      <StatePage icon="info" title="This home is too large to open in a browser.">
        {view.limit && <p>{view.limit}</p>}
        <p>
          Open it in the dohc app, or read its <a href={ownerPagePath(workspaceId)}>files here</a>.
        </p>
        {kept}
      </StatePage>
    );
  if (view.status === "failed")
    return (
      <StatePage icon="alert" failed title="dohc could not open this canvas.">
        <p>Check your connection, then choose Try again.</p>
        <button className="handoff-button secondary" type="button" onClick={retry}>
          Try again
        </button>
        {kept}
      </StatePage>
    );
  if (view.status === "version-mismatch")
    return (
      <StatePage icon="refresh" title="This page does not match its server.">
        <p>Reload it to get the version the server expects.</p>
        <button
          className="handoff-button secondary"
          type="button"
          onClick={() => location.reload()}
        >
          Reload
        </button>
        {kept}
      </StatePage>
    );

  const picked = canvasId ?? last.current?.layout.id ?? null;
  return (
    <div className="cv-root" data-narrow={narrow || undefined} data-open={opened || undefined}>
      <header className="cv-bar">
        <div className="cv-glass cv-pill">
          <a
            className="cv-mark"
            href={WORKSPACES_PATH}
            aria-label="All workspaces"
            title="All workspaces"
            onClick={leave}
          >
            <DohcMark />
          </a>
          {narrow && canvases.current.length > 0 ? (
            <CanvasPicker canvases={canvases.current} picked={picked} onPick={go} />
          ) : (
            <h1>{canvas?.layout.title ?? "dohc"}</h1>
          )}
        </div>
        <div className="cv-glass cv-pill">
          {view.status === "ready" && view.behind && (
            <span
              className="cv-dated"
              role="status"
              title="This is the last version dohc received."
            >
              <Icon name="clock" size={12} />
              May be out of date
            </span>
          )}
          <button
            className="cv-item"
            type="button"
            aria-label="Search"
            aria-keyshortcuts="Control+K Meta+K"
            title="Search pages (Ctrl+K)"
            disabled={!ready}
            onClick={() => setSearching(true)}
          >
            <Icon name="search" />
          </button>
          <a className="cv-item" href={ownerPagePath(workspaceId)} onClick={leave}>
            Files
          </a>
          <button
            className="cv-item"
            type="button"
            title={`Signed in as ${account.name}`}
            disabled={signingOut}
            onClick={() => onSignOut(guard)}
          >
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
      </header>
      {signOutError && (
        <p className="cv-alert" role="alert">
          {signOutError}
        </p>
      )}
      {kept && <div className="cv-kept">{kept}</div>}
      {canvas && answer ? (
        <CanvasCards
          key={canvas.layout.id}
          canvas={canvas}
          narrow={narrow}
          openId={opened ? openId : null}
          onOpen={open}
          onClose={close}
          editingId={editingId}
          onEdit={(id) => {
            // One page is edited at a time, so starting another leaves this one.
            const page = id && pageOf(id);
            const next = () => {
              setEditing(id && page ? { card: id, page } : null);
              // The canvas catches up with what the page just saved.
              if (id === null) recheck();
            };
            if (leavePage.current) leavePage.current(next, true);
            else next();
          }}
          body={(card, shown, status) => (
            <WidgetBody
              card={card}
              canvas={canvas}
              workspaceId={workspaceId}
              accountId={account.id}
              since={answer.cursor}
              previewScope={previewScope}
              shown={shown}
              cache={cache}
              files={files}
              discards={discards}
              editing={
                card.id === editingId
                  ? { status, toastSlot, leave: leavePage, nameFor, onUnsent, onMoved: recheck }
                  : null
              }
              onNeedFiles={() => setNeedFiles(true)}
              onStaleBlob={staleBlob}
              onOpenFile={openFile}
              onDirty={markDirty}
              onEnded={ended}
              leave={leave}
            />
          )}
        />
      ) : (
        <main className="cv-empty">
          {view.status !== "ready" ? (
            <div className="pending-state" aria-busy="true">
              <span className="pending-ring" aria-hidden="true" />
              <span>Opening your canvas</span>
            </div>
          ) : (
            <p>
              {picked && !canvases.current.some((item) => item.id === picked)
                ? "This canvas is no longer here. Choose another one."
                : "This canvas can't open in a browser. Open it in the dohc app."}
            </p>
          )}
        </main>
      )}
      {!narrow && canvases.current.length > 0 && (
        <nav className="cv-tabs cv-glass" aria-label="Canvases">
          {canvases.current.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-current={item.id === picked ? "page" : undefined}
              title={canvasName(item)}
              onClick={() => go(item.id)}
            >
              {canvasName(item)}
            </button>
          ))}
        </nav>
      )}
      {searching && ready && (
        <HomeSearch
          accountId={account.id}
          workspaceId={workspaceId}
          onOpen={openFile}
          onClose={() => setSearching(false)}
          onSignedOut={onSessionEnded}
          onRefused={recheck}
        />
      )}
      {leaving && (
        <div className="link-page cv-dialog">
          <DiscardDraft
            words={UNSAVED}
            cancel={() => setLeaving(null)}
            confirm={() => {
              discardTyping();
              setLeaving(null);
              leaving();
            }}
          />
        </div>
      )}
    </div>
  );
}

const canvasName = (item: BrowserCanvasSummary) =>
  item.status === "ready" ? item.title : "Unreadable canvas";

function CanvasPicker({
  canvases,
  picked,
  onPick,
}: {
  canvases: readonly BrowserCanvasSummary[];
  picked: string | null;
  onPick(id: string): void;
}) {
  return (
    <span className="cv-picker">
      <select
        aria-label="Canvas"
        value={canvases.some((item) => item.id === picked) ? picked! : ""}
        onChange={(event) => onPick(event.target.value)}
      >
        {!canvases.some((item) => item.id === picked) && <option value="" />}
        {canvases.map((item) => (
          <option key={item.id} value={item.id}>
            {canvasName(item)}
          </option>
        ))}
      </select>
      <Icon name="chevron-down" size={14} />
    </span>
  );
}

/** The canvas's widgets. The same elements make the canvas and the narrow list, in reading order. */
function CanvasCards({
  canvas,
  narrow,
  openId,
  editingId,
  onOpen,
  onClose,
  onEdit,
  body,
}: {
  canvas: OpenCanvas;
  narrow: boolean;
  openId: string | null;
  editingId: string | null;
  onOpen(id: string): void;
  onClose(): void;
  onEdit(id: string | null): void;
  body(card: Card, shown: boolean, status: HTMLElement | null): ReactNode;
}) {
  const { cards } = canvas.layout;
  const width = useWidth(narrow);
  const rows = useMemo(() => canvasRows(cards, width - 32), [cards, width]);
  return (
    <main className="cv-main" aria-label={canvas.layout.title}>
      <CanvasStage canvasId={canvas.layout.id} cards={cards} narrow={narrow} open={openId !== null}>
        {rows.flatMap((row) =>
          row.map((card) => (
            <CanvasCard
              key={card.id}
              card={card}
              canvas={canvas}
              narrow={narrow}
              half={row.length > 1}
              open={card.id === openId}
              editing={card.id === editingId}
              onOpen={onOpen}
              onClose={onClose}
              onEdit={onEdit}
              body={body}
            />
          )),
        )}
        {narrow && canvas.hasDrawing && <DrawingNote />}
      </CanvasStage>
      {!cards.length && (
        <p className="cv-none">This canvas has no widgets yet. Add them in the dohc app.</p>
      )}
      {!narrow && canvas.hasDrawing && openId === null && <DrawingNote />}
    </main>
  );
}

function DrawingNote() {
  return (
    <p className="cv-drawing">
      <Icon name="info" size={13} />
      This canvas has a drawing. Open it in the dohc app to see it.
    </p>
  );
}

function CanvasCard({
  card,
  canvas,
  narrow,
  half,
  open,
  editing,
  onOpen,
  onClose,
  onEdit,
  body,
}: {
  card: Card;
  canvas: OpenCanvas;
  narrow: boolean;
  half: boolean;
  open: boolean;
  editing: boolean;
  onOpen(id: string): void;
  onClose(): void;
  onEdit(id: string | null): void;
  body(card: Card, shown: boolean, status: HTMLElement | null): ReactNode;
}) {
  const { title, icon, opens } = widgetFace(card, canvas);
  const [status, setStatus] = useState<HTMLElement | null>(null);
  const node = useRef<HTMLElement>(null);
  const seen = useSeen(node) || open;
  // In the list a widget is a preview. Tapping anywhere on it opens it.
  const preview = narrow && opens && !open;
  const toggle = () => (open ? onClose() : onOpen(card.id));
  const { x, y, width, height } = card.bounds;
  return (
    <section
      ref={node}
      className="cv-card"
      aria-label={title}
      data-id={card.id}
      data-opens={opens || undefined}
      data-open={open || undefined}
      data-half={half || undefined}
      style={narrow ? undefined : { left: x, top: y, width, height, zIndex: card.z }}
      onClick={
        preview
          ? (event) => {
              if (!(event.target instanceof Element && event.target.closest("button"))) toggle();
            }
          : undefined
      }
    >
      <div className="cv-frame">
        <header className="cv-head">
          <h2>
            {opens ? (
              <button
                type="button"
                aria-expanded={open}
                aria-label={open ? `Close ${title}` : `Open ${title}`}
                title={title}
                onClick={toggle}
              >
                <Icon name={open ? "chevron-left" : icon} size={15} />
                <span>{title}</span>
              </button>
            ) : (
              <span className="cv-name" title={title}>
                <Icon name={icon} size={15} />
                <span>{title}</span>
              </span>
            )}
          </h2>
          {!preview && pageToEdit(card, canvas) !== null && (
            <div className="cv-edit">
              <div className="workspace-status" ref={setStatus} />
              <button
                type="button"
                aria-label={editing ? `Done editing ${title}` : `Edit ${title}`}
                onClick={() => onEdit(editing ? null : card.id)}
              >
                {editing ? "Done" : "Edit"}
              </button>
            </div>
          )}
        </header>
        <div className="cv-body link-page workspace-page" inert={preview}>
          {(seen || editing) && body(card, !preview, status)}
        </div>
      </div>
    </section>
  );
}

/** True once an element has come near the view, so a large canvas loads what the person sees first. */
function useSeen(node: { readonly current: HTMLElement | null }): boolean {
  const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (seen || !node.current) return;
    const watch = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      { rootMargin: "200px" },
    );
    watch.observe(node.current);
    return () => watch.disconnect();
  }, [seen, node]);
  return seen;
}

function useWidth(narrow: boolean): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    if (!narrow) return;
    const update = () => setWidth(window.innerWidth);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [narrow]);
  return width;
}

const NO_FILES: HomeFiles = [];

/** The home's file list, read once a page on the canvas names another file. */
function useHomeFiles(
  session: string,
  needed: boolean,
  answer: BrowserCanvases | null,
  onRestore: () => void,
): HomeFiles {
  // A restore can reuse paths and object IDs. The old image URLs, links,
  // and even a refusal to list the files belong to the previous epoch.
  const [listing, setListing] = useState<{
    epochLogFloor: number;
    files: HomeFiles;
    readAt: number;
  }>();
  const current = listing?.epochLogFloor === answer?.epochLogFloor ? listing : undefined;
  useEffect(() => {
    if (listing && !current) setListing(undefined);
    if (!needed || !answer || current?.files === "too-many") return;
    const { epochLogFloor } = answer;
    const controller = new AbortController(),
      { signal } = controller;
    void (async () => {
      const readAt = current?.readAt ?? -Infinity;
      await waitForRetry(Math.max(0, readAt + FILES_EVERY_MS - Date.now()), signal);
      // A longer outage also fails the canvas's own reads, and the next one that works starts this again.
      for (
        let delay = RETRY_INITIAL_MS, waited = 0;
        waited < RETRY_BUDGET_MS;
        waited += delay, delay = Math.min(delay * 2, RETRY_MAX_MS)
      ) {
        try {
          const loaded = await loadCurrentState(session, signal);
          if (signal.aborted || loaded.epochLogFloor < epochLogFloor) return;
          if (loaded.epochLogFloor > epochLogFloor) return onRestore();
          return setListing({
            epochLogFloor,
            files: filesFromAccumulator(loaded.fileAccumulator),
            readAt: Date.now(),
          });
        } catch (error) {
          if (signal.aborted || error instanceof VersionMismatchError) return;
          if (error instanceof TooManyFilesError)
            return setListing({ epochLogFloor, files: "too-many", readAt: Date.now() });
        }
        await waitForRetry(delay, signal);
      }
    })().catch(() => {});
    return () => controller.abort();
  }, [session, needed, answer, onRestore]);
  return current?.files ?? NO_FILES;
}
