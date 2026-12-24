import { isCanvasBackground } from "@dohc/workspace-contracts/canvas";
import {
  ArrowRight,
  ArrowUpRight,
  Bot,
  File,
  History,
  Info,
  LayoutDashboard,
  Lock,
  RefreshCw,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { activityAffectsFiles } from "../../ipc/bridgeConstants";
import type { EngineMomentRecord as Moment, TimelineCursor } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { createActivityCoalescer } from "../workspaceActivityCoalescer";
import { dialogPanel, Overlay } from "../Overlay";
import { basenameOf } from "../path";
import { formatChatDay, formatClock, sameChatDay } from "../time";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import type { CanvasContext } from "./types";
import { PrivateAsk } from "./PrivateAsk";
import "./history.css";

function author(m: Moment) {
  function label(name: string, i = 0) {
    const kind = m.authors?.[i]?.kind;
    return kind === "link" || kind === "public" ? "Link visitor" : name;
  }
  if (m.authorLabels) return m.authorLabels.map(label).join(", ");
  if (m.publicAuthor || m.linkAuthor) return "Link visitor";
  if (m.automationAuthor) {
    const { name, person } = m.automationAuthor;
    return person === undefined ? name : `${name} for ${person}`;
  }
  return label(
    m.personAuthorName ??
      m.liveAuthorName ??
      m.namedAuthor?.label ??
      m.agentAuthorName ??
      (m.origin === "local-file"
        ? "On this device"
        : m.origin === "sync"
          ? "Synced"
          : "Unknown author"),
  );
}

const operation = { delete: "deleted", write: "saved", rename: "renamed" };
type Props = {
  ctx: Pick<CanvasContext, "workspaceId" | "folder" | "title" | "files" | "open" | "versionEpoch"> &
    Partial<Pick<CanvasContext, "openSettings">>;
  close: () => void;
  openHomeHistory?: () => void;
  addToDraft?: (answer: string) => void;
  lists?: { id: string; name: string; open(): void }[];
  listsPending?: boolean;
};

export function CanvasHistory(props: Props) {
  const { workspaceId, folder } = props.ctx;
  return (
    <Timeline key={JSON.stringify([workspaceId, folder, props.ctx.versionEpoch])} {...props} />
  );
}

function Timeline(props: Props) {
  const { ctx, close, openHomeHistory, addToDraft } = props;
  const { workspaceId, folder } = ctx;
  const [selection, select] = useState<string[]>();
  const [help, setHelp] = useState(false);
  const [page, setPage] = useState<{ index: number; prior: Moment[]; cursor?: TimelineCursor }>({
    index: 0,
    prior: [],
  });
  const files = useMemo(() => new Set(ctx.files.map((f) => f.path)), [ctx.files]);
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: String(page.index),
    load: async (signal) => {
      for (const delay of [0, 100, 250, 500, 1000]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        signal.throwIfAborted();
        const result = await bridge().listHistory({
          workspaceId,
          pathPrefix: folder,
          limit: 50,
          ...(page.cursor && { cursor: page.cursor }),
        });
        if (result.status !== "updating") return result;
      }
      return { status: "updating" } as const;
    },
  });
  const result = query.value;
  const blocked = result?.status === "policy-unreadable";
  const ready = result?.status === "ready" && result.workspaceId === workspaceId ? result : null;
  // Keep verified links still offered by the current widgets through a save.
  // A retry clears the query error before its answer, so forget withdrawn links.
  const [verified, setVerified] = useState(() => new Map<string, string>());
  const known = (list: { id: string; name: string }) => verified.get(list.id) === list.name;
  const lists =
    !ready || query.error
      ? undefined
      : props.listsPending || query.pending
        ? props.lists?.filter(known)
        : props.lists;
  const next = new Map(lists?.map(({ id, name }) => [id, name]));
  if (verified.size !== next.size || lists?.some((list) => !known(list))) setVerified(next);
  const message = blocked
    ? "History is hidden until dohc can read the workspace’s access rules."
    : query.error || (result?.status === "ready" && !ready)
      ? "Couldn’t load history."
      : result?.status === "updating"
        ? "History is still catching up."
        : null;
  const older = ready?.nextCursor;
  const changes = blocked
    ? []
    : page.prior.concat(
        ready?.entries.flatMap((entry) => {
          if (entry.kind !== "file" || !entry.moment.path.startsWith(folder + "/")) return [];
          return [entry.moment];
        }) ?? [],
      );
  const canAsk = (m: Moment) => !m.protected && !m.fromOutsideFolder && m.versionId === "main";
  const visible = changes.filter(canAsk).map((m) => m.id);
  // Reads the newest page again. Older pages reload on demand, as in the home's History.
  // A fresh page shows no rows until it answers, for rows that may be another version's.
  function reload(fresh = false) {
    if (fresh || page.cursor) setPage({ index: page.index + 1, prior: [] });
    else void query.retry();
  }
  function refresh() {
    setHelp(false);
    reload();
  }
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  // A save from an agent or an editor outside dohc, and names History learns
  // later, show without Refresh. An event with no paths changed the workspace
  // broadly, as a version switch does, so the shown rows may be another
  // version's.
  useEffect(() => {
    let fresh = false;
    const reads = createActivityCoalescer(() => {
      reloadRef.current(fresh);
      fresh = false;
    });
    const stopActivity = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId && event.workspaceId !== workspaceId) return;
      if (!activityAffectsFiles(event)) return;
      if (event.paths && !event.paths.some((path) => path.startsWith(folder + "/"))) return;
      fresh ||= !event.paths;
      reads.schedule();
    });
    const stopNames = bridge().onHistoryNamesChanged((event) => {
      if (event.workspaceId === workspaceId) reads.schedule();
    });
    return () => {
      reads.cancel();
      stopActivity();
      stopNames();
    };
  }, [workspaceId, folder]);
  if (selection && !blocked)
    return (
      <PrivateAsk
        source={{
          workspaceId,
          canvasFolder: folder,
          origin: { kind: "history", momentIds: selection },
        }}
        close={() => select(undefined)}
        setup={ctx.openSettings ? () => ctx.openSettings?.("add") : undefined}
        addToDraft={addToDraft}
      />
    );
  return (
    <Overlay
      onClose={close}
      panelProps={{ ...dialogPanel("History"), className: "cv-panel cv-history" }}
    >
      <header>
        <h2>History</h2>
        <span aria-hidden>/</span>
        <strong title={ctx.title}>{ctx.title}</strong>
        <button
          className="cv-icon"
          aria-label="Refresh history"
          title="Refresh history"
          disabled={query.pending}
          onClick={refresh}
        >
          <RefreshCw size={15} />
        </button>
        <button className="cv-icon" aria-label="Close" onClick={close}>
          <X size={17} />
        </button>
      </header>
      {!help && ready && visible.length > 0 && (
        <button className="cv-btn cv-ask-history" onClick={() => select(visible)}>
          <Bot size={15} aria-hidden /> Ask my agent
          <span aria-hidden>
            {visible.length} {visible.length === 1 ? "change" : "changes"}
          </span>
        </button>
      )}
      {help && (
        <section aria-label="What’s included?" tabIndex={0}>
          <h3>What’s included?</h3>
          <p>
            History shows layout and file changes in this canvas.{" "}
            {lists?.length
              ? "It excludes edits inside apps and changes to files stored elsewhere. Open a list to see changes across all its tables and canvases."
              : "It excludes edits inside apps and lists, and changes to files stored elsewhere."}
          </p>
          <p>
            Files open as they are now. To bring back a widget, use Undo right after removing it or
            add it again from the Library.
          </p>
        </section>
      )}
      <section hidden={help} aria-label="Canvas changes" tabIndex={0} aria-busy={query.pending}>
        {!!lists?.length && (
          <>
            <h3>Lists on this canvas</h3>
            {lists.map((list) => (
              <button key={list.id} className="cv-change" onClick={list.open}>
                <Table2 size={18} aria-hidden />
                <span>
                  <strong>{list.name}</strong>
                  <small>All changes to this list</small>
                </span>
                <ArrowUpRight size={15} aria-hidden />
              </button>
            ))}
          </>
        )}
        {changes.map((m, i) => {
          const layout = m.path === folder + "/canvas.dohc.json";
          const background = isCanvasBackground(m.path);
          const deleted = m.operation === "delete";
          const Icon = m.protected ? Lock : layout ? LayoutDashboard : deleted ? Trash2 : File;
          const name = m.protected
            ? "Protected file"
            : layout
              ? "Layout"
              : background
                ? "Background"
                : basenameOf(m.path);
          const open = !m.protected && !layout && !background && !deleted && files.has(m.path);
          const row = (
            <>
              <Icon size={18} aria-hidden />
              <span>
                <strong>
                  {name} {m.origin === "restore" ? "restored" : operation[m.operation]}
                </strong>
                <small>
                  <span>{author(m)}</span>
                  {open && (
                    <span>
                      Open current file <ArrowUpRight size={12} aria-hidden />
                    </span>
                  )}
                </small>
              </span>
              <time
                dateTime={new Date(m.recordedAtMs).toISOString()}
                title={new Date(m.recordedAtMs).toLocaleString()}
              >
                {formatClock(m.recordedAtMs)}
              </time>
            </>
          );
          return (
            <div key={m.id}>
              {(!i || !sameChatDay(changes[i - 1].recordedAtMs, m.recordedAtMs)) && (
                <h3>{formatChatDay(m.recordedAtMs)}</h3>
              )}
              <div className="cv-change-row">
                {open ? (
                  <button
                    className="cv-change"
                    title={"Open current file · " + name}
                    onClick={() => ctx.open({ kind: "file", path: m.path })}
                  >
                    {row}
                  </button>
                ) : (
                  <div className="cv-change">{row}</div>
                )}
                {canAsk(m) && (
                  <button
                    className="cv-icon"
                    title="Ask my agent about this change"
                    aria-label={"Ask my agent about " + name}
                    onClick={() => select([m.id])}
                  >
                    <Bot size={15} aria-hidden />
                  </button>
                )}
              </div>
            </div>
          );
        })}
        {query.pending ? (
          <p role="status">Loading changes…</p>
        ) : message ? (
          <>
            <p role="status">{message}</p>
            <button className="cv-btn" onClick={blocked ? refresh : query.retry}>
              Try again
            </button>
          </>
        ) : (
          <>
            {ready?.completeness === "partial" && (
              <p role="status">Some changes are unavailable.</p>
            )}
            {older ? (
              <button
                className="cv-btn"
                onClick={() => setPage({ index: page.index + 1, prior: changes, cursor: older })}
              >
                Load older
              </button>
            ) : (
              ready &&
              !changes.length && (
                <p role="status">
                  {lists?.length ? "No file or layout changes yet." : "No saved changes yet."}
                </p>
              )
            )}
          </>
        )}
      </section>
      <footer>
        <button className="cv-btn" onClick={() => setHelp(!help)}>
          {help ? <History size={15} /> : <Info size={15} />}
          {help ? "Back to changes" : "What’s included?"}
        </button>
        {openHomeHistory && (
          <button
            className="cv-btn"
            data-testid="canvas-open-home-history"
            onClick={openHomeHistory}
          >
            All changes <ArrowRight size={15} />
          </button>
        )}
      </footer>
    </Overlay>
  );
}
