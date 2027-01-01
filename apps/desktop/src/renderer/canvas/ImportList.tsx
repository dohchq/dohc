import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Columns3, Table2, X } from "lucide-react";
import {
  HELD_COLLECTIONS_REFUSALS,
  KEEPABLE_COLLECTIONS_REFUSALS,
  readCollectionsRefusal,
} from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { RETRYABLE, runCsvImport } from "../datasetCsv";
import { ipcErrorMessage } from "../ipcError";
import { useListAccount } from "../listAccount";
import { dialogPanel, Overlay } from "../Overlay";
import { useCollectionTask } from "../useCollectionRequest";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { trackBoardList, type BoardList } from "./boardList";
import { prepareTable } from "./canvasCells";
import { reportInstallationFailure } from "../shell/installationNotices";
import { listNames, type TableSource } from "./canvasNewList";
import { KeepTablesHere } from "./keepTablesHere";
import type { CanvasContext, Point } from "./types";
import "./tablePaste.css";

type Attempt = ReturnType<typeof prepareTable> & { source?: TableSource; report?: string };

function interrupted(ctx: CanvasContext, job: Attempt) {
  const name = job.list.definition.name;
  const saved = job.plan.rows.filter((row) => row.outcome === "accepted").length;
  const message =
    saved === job.plan.rows.length
      ? `${name} is ready in the Library.` +
        (job.report
          ? ` You can delete ${job.report} from that home. It still contains the imported values.`
          : "")
      : job.report
        ? `Open ${name} from the Library. ${saved} of ${job.plan.rows.length} rows confirmed. Resume with ${job.report} in Import or export CSV.`
        : `Check the Library for ${name}. No rows were sent. Check the list before trying again.`;
  if (ctx.appEdits?.live.current === false)
    return reportInstallationFailure({
      message: "You left " + ctx.title + ". " + message,
      serverUrl: null,
    });
  // Leave placement to the user. The active version or account may have changed.
  ctx.refresh();
  ctx.notice(message);
}

type Props = {
  ctx: CanvasContext;
  at?: Point;
  synced: boolean;
  close(): void;
  rows: string[][];
  columns: Parameters<typeof prepareTable>[4];
  problem?: string | null;
  children: (name: ReactNode, reset: () => void) => ReactNode;
} & (
  | {
      board: true;
      initialName: string;
      validate: (signal: AbortSignal) => Promise<void>;
      pending: boolean;
      // Makes the board at once. The form shows only when something needs a person.
      quick: boolean;
      // Why the form has to show, when its content has the reason.
      stuck: boolean;
      message: string;
      change(): void;
    }
  | { board?: false; header: boolean; pasteText(): void }
);

export function MakingBoard({ stop }: { stop?: () => void }) {
  return (
    <Overlay scrim={false} panelProps={{ ...dialogPanel("Make a board"), className: "cv-making" }}>
      <span role="status">Making a board…</span>
      {stop && (
        <button className="cv-btn" type="button" onClick={stop}>
          Stop
        </button>
      )}
    </Overlay>
  );
}

// One creation, retry and recovery path for boards from files and tables from the clipboard.
export function ImportList(props: Props) {
  const { ctx, at, close, synced, rows, columns, problem, board } = props;
  const title = board ? "Make a board" : "Paste as table";
  const noun = board ? "board" : "table";
  const initialName = board ? props.initialName : "Pasted table";
  const { workspaceId } = ctx;
  const { taken, make } = listNames(ctx, useWorkspaceSession());
  const { account, changing } = useListAccount();
  const [name, setName] = useState(() => {
    let free = initialName;
    for (let n = 2; taken(free); n++) free = initialName + " " + n;
    return free;
  });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [stop, setStop] = useState<AbortController>();
  const [saved, setSaved] = useState(0);
  const attempt = useRef<Attempt | null>(null);
  const { run, locked } = useCollectionTask();
  // An in-flight save handles its own late reply. A stopped import can also
  // be closed from outside, without the user pressing Open table.
  const origin = useRef(ctx);
  useLayoutEffect(
    () => () => {
      const job = attempt.current;
      if (job && !locked.current) queueMicrotask(() => interrupted(origin.current, job));
    },
    [locked],
  );
  const created = attempt.current?.source;
  const refusal = readCollectionsRefusal(error);
  const held = refusal && HELD_COLLECTIONS_REFUSALS.includes(refusal.kind);
  const retryable = attempt.current?.plan.rows.some((r) => RETRYABLE.has(r.outcome));
  function reset() {
    attempt.current = null;
    setError(null);
  }
  function finish(source?: TableSource, list?: BoardList) {
    attempt.current = null;
    close();
    if (source) {
      ctx.refresh();
      if (board)
        ctx.open(source, at, {
          board: {
            message: list ? props.message : "Board added. Undo keeps its list in your Library.",
            ...(list && { list, change: props.change }),
          },
        });
      else ctx.open(source, at);
    }
  }

  async function save(signal: AbortSignal) {
    setError(null);
    const fresh = !attempt.current;
    const job: Attempt =
      attempt.current ??
      prepareTable(
        workspaceId,
        bridge().platform,
        name,
        taken,
        columns,
        rows,
        board ? false : props.header,
        noun,
      );
    try {
      if (board && !job.source) {
        await props.validate(signal);
        signal.throwIfAborted();
      }
      attempt.current = job;
      if (!job.source) {
        const { source, revision } = await make(job.list);
        job.source = source;
        job.plan.scope.revision = revision.revision;
        job.plan.scope.revisionSha256 = revision.revisionSha256;
      }
      signal.throwIfAborted();
      if (!job.report) {
        const report = await bridge().createWorkspaceFile({
          workspaceId,
          ...(board && { expectedVersionId: "main" }),
          relativePath: "Table-import-" + crypto.randomUUID() + ".json",
          initialText: JSON.stringify(job.plan, null, 2),
          exclusive: true,
        });
        job.report = report.path;
      }
      signal.throwIfAborted();
      const halt = new AbortController();
      setStop(halt);
      const datasetPath = job.source.path;
      job.plan = await runCsvImport(
        job.plan,
        async ({ datasetId, ...input }) => {
          const result = await bridge().dataset({
            ...input,
            action: "invokeMany",
            datasetPath,
            expectedDatasetId: datasetId,
            account,
            ...(!synced || !account ? { onlyHere: true as const } : {}),
          });
          if (result.kind !== "invoked-many") throw Error("Couldn’t confirm these rows.");
          return result.rows;
        },
        AbortSignal.any([signal, halt.signal]),
        (progress) => {
          job.plan = progress;
          if (!signal.aborted)
            setSaved(progress.rows.filter((r) => r.outcome === "accepted").length);
        },
      );
      signal.throwIfAborted();
      setStop(undefined);
      const failed = job.plan.rows.find((r) => r.outcome !== "accepted");
      if (failed) {
        setError(failed.message || "Stopped before all rows were saved.");
        return;
      }
      try {
        await bridge().deleteWorkspacePath({
          workspaceId,
          relativePath: job.report,
          ...(board && { expectedVersionId: "main" }),
        });
        delete job.report;
      } catch (cause) {
        if (!signal.aborted)
          ctx.report(
            `The ${noun} is ready. You can delete ${job.report} from this home. It contains the imported values.`,
            cause,
          );
      }
      signal.throwIfAborted();
      // Someone could have edited a list whose import stopped and carried on.
      const list =
        board && fresh
          ? await trackBoardList(workspaceId, job.source, job.list.definition.name)
          : undefined;
      signal.throwIfAborted();
      finish(job.source, list);
      if (!board)
        ctx.notice(
          name.trim() + " · " + rows.length + " " + (rows.length === 1 ? "row" : "rows") + " saved",
        );
    } finally {
      if (signal.aborted && attempt.current === job) interrupted(ctx, job);
    }
  }
  const leave = () => finish(created);
  const blocked =
    !!problem || !!held || changing || !name.trim() || !rows.length || (board && props.pending);
  const stuck = board && (props.stuck || !!problem || error !== null);
  const [shown, setShown] = useState(!(board && props.quick));
  if (stuck && !shown) setShown(true);
  const start = !shown && !stuck && !blocked;
  const started = useRef(false);
  useEffect(() => {
    if (!start || started.current) return;
    started.current = true;
    void run(setBusy, save, (cause) => setError(cause));
  }, [start]);
  if (!shown) return <MakingBoard stop={stop ? () => stop.abort() : busy ? undefined : close} />;
  const nameInput = (
    <label>
      {board ? "Board name" : "Table name"}
      <input
        autoFocus
        onFocus={(e) => e.currentTarget.select()}
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          reset();
        }}
      />
    </label>
  );
  return (
    <Overlay
      onClose={busy ? undefined : leave}
      panelProps={{
        ...dialogPanel(title),
        className: "cv-panel cv-table-paste" + (board ? " cv-make-board" : ""),
      }}
    >
      <header>
        <h2>
          {board ? <Columns3 size={18} /> : <Table2 size={18} />}
          {title}
        </h2>
        <button className="cv-icon" disabled={busy} onClick={leave} aria-label="Close">
          <X size={17} />
        </button>
      </header>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && !blocked && (!created || retryable))
            void run(setBusy, save, (cause) => setError(cause));
        }}
      >
        <fieldset disabled={busy || !!created}>{props.children(nameInput, reset)}</fieldset>
        {busy || created ? (
          <div role="status">
            {stop || created
              ? saved + " of " + rows.length + " rows saved"
              : "Creating " + noun + "…"}
            {created &&
              !busy &&
              (attempt.current?.report
                ? " · Resume from " + attempt.current.report + " in Import or export CSV."
                : " · No rows sent yet.")}
          </div>
        ) : (
          <div className="cv-table-help">
            Saved in your Library.{" "}
            {board
              ? "File links don’t grant access to the originals."
              : "Placing the table here doesn’t grant access to its rows."}{" "}
            A retry report keeps the values in this home until all rows save.
            {synced && " Anyone with access to the home folder can read the report."}
          </div>
        )}
        {(problem || error !== null) && (
          <div role="alert">
            {problem ||
              refusal?.words ||
              (typeof error === "string"
                ? error
                : ipcErrorMessage(error, "Couldn’t save the " + noun + "."))}
            {refusal && KEEPABLE_COLLECTIONS_REFUSALS.includes(refusal.kind) && (
              <KeepTablesHere ctx={ctx} onKept={() => setError(null)} />
            )}
          </div>
        )}
        <footer>
          {!board && !created && !busy && (
            <button className="cv-btn" type="button" onClick={props.pasteText}>
              Paste as text
            </button>
          )}
          {busy ? (
            stop && (
              <button className="cv-btn" type="button" onClick={() => stop.abort()}>
                Stop
              </button>
            )
          ) : (
            <>
              <button className="cv-btn" type="button" onClick={leave}>
                {created ? "Open " + noun : "Cancel"}
              </button>
              {(!created || retryable) && (
                <button className="cv-primary" disabled={blocked}>
                  {created ? "Resume" : attempt.current ? "Try again" : "Create " + noun}
                </button>
              )}
            </>
          )}
        </footer>
      </form>
    </Overlay>
  );
}
