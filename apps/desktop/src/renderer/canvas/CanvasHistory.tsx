import { ArrowUpRight, File, LayoutDashboard, Lock, RefreshCw, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { EngineMomentRecord as Moment, TimelineCursor } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { basenameOf } from "../path";
import { formatChatDay, formatClock, sameChatDay } from "../time";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import type { CanvasContext } from "./types";
import "./history.css";

function author(m: Moment) {
  function label(name: string, i = 0) {
    const kind = m.authors?.[i]?.kind;
    return kind === "link" || kind === "public" ? "Link visitor" : name;
  }
  if (m.authorLabels) return m.authorLabels.map(label).join(", ");
  if (m.publicAuthor || m.linkAuthor) return "Link visitor";
  return label(
    m.personAuthorName ??
      m.liveAuthorName ??
      m.namedAuthor?.label ??
      m.agentAuthorName ??
      m.automationAuthor?.name ??
      (m.origin === "local-file"
        ? "On this device"
        : m.origin === "sync"
          ? "Synced"
          : "Unknown author"),
  );
}

const operation = { delete: "Deleted", write: "Saved", rename: "Renamed" };
type Props = { ctx: CanvasContext };

export function CanvasHistory({ ctx }: Props) {
  return <Timeline key={JSON.stringify([ctx.workspaceId, ctx.folder])} ctx={ctx} />;
}

function Timeline({ ctx }: Props) {
  const { workspaceId, folder } = ctx;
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
  function refresh() {
    if (page.cursor) setPage({ index: page.index + 1, prior: [] });
    else void query.retry();
  }
  return (
    <section className="cv-history">
      <div>
        <p>
          Saved layouts and files in <strong>{ctx.title}</strong>. Open a file to see its current
          contents. Changes inside apps, lists and files stored elsewhere aren’t included. To put a
          removed widget back, use Undo after removal or add it again from the Library.
        </p>
        <button
          className="cv-icon"
          aria-label="Refresh history"
          title="Refresh history"
          disabled={query.pending}
          onClick={refresh}
        >
          <RefreshCw size={15} />
        </button>
      </div>
      <section aria-label="Canvas changes" tabIndex={0} aria-busy={query.pending}>
        {changes.map((m, i) => {
          const layout = m.path === folder + "/canvas.dohc.json";
          const deleted = m.operation === "delete";
          const Icon = m.protected ? Lock : layout ? LayoutDashboard : deleted ? Trash2 : File;
          const name = m.protected ? "Protected file" : layout ? "Layout" : basenameOf(m.path);
          const open = !m.protected && !layout && !deleted && files.has(m.path);
          const row = (
            <>
              <Icon size={17} aria-hidden />
              <span>
                <strong>{name}</strong>
                <small>
                  {m.origin === "restore" ? "Restored" : operation[m.operation]} · {author(m)}
                </small>
              </span>
              <time
                dateTime={new Date(m.recordedAtMs).toISOString()}
                title={new Date(m.recordedAtMs).toLocaleString()}
              >
                {formatClock(m.recordedAtMs)}
              </time>
              {open && <ArrowUpRight size={15} aria-hidden />}
            </>
          );
          return (
            <div key={m.id}>
              {(!i || !sameChatDay(changes[i - 1].recordedAtMs, m.recordedAtMs)) && (
                <h3>{formatChatDay(m.recordedAtMs)}</h3>
              )}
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
              ready && !changes.length && <p role="status">No saved changes yet.</p>
            )}
          </>
        )}
      </section>
    </section>
  );
}
