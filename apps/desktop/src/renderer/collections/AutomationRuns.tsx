import {
  AlertTriangle,
  CheckCircle2,
  CircleDashed,
  LoaderCircle,
  Server,
  Undo2,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  ListCollectionAutomationRunsResult,
  UndoCollectionAutomationRunResult,
} from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { relativeTime } from "../relativeTime";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { SecondaryButton } from "../ui/controls";
import { useRequestSequence } from "../useRequestSequence";

// One automation's runs on this computer, newest first (claims are local,
// so run history is too), a page at a time. A failed run offers Try again
// unless it failed before it started, and a run that changed records offers
// Undo. The run a notice opens shows first, marked, when no page shown holds it.
// Undo of a run that added dataset records first says what it will delete and
// keep, and asks which delete to use where several qualify. A server run's
// change that a shared file did not accept offers Apply saved change.

type Run = Extract<ListCollectionAutomationRunsResult, { status: "listed" }>["runs"][number];
type RunWrite = Run["writes"][number];
type Undone = Extract<UndoCollectionAutomationRunResult, { status: "undone" }>;
type Preview = Extract<UndoCollectionAutomationRunResult, { status: "confirm" }>["preview"];

function count(value: number, one: string, many: string): string {
  return `${value} ${value === 1 ? one : many}`;
}

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

export function undoSentence(undone: Undone, onServer = false): string {
  const parts: string[] = [];
  const saved = onServer ? "Reversal saved on your server." : "Reversal saved on this computer.";
  if (undone.sharedReversals?.some((write) => write.state === "pending"))
    parts.push(`${saved} The shared host has not accepted it yet.`);
  if (undone.sharedReversals?.some((write) => write.state === "not-accepted"))
    parts.push(`${saved} The shared host did not accept it. Try Undo again.`);
  if (undone.reverted > 0) parts.push(`Undid ${count(undone.reverted, "change", "changes")}.`);
  if (undone.removed > 0)
    parts.push(
      onServer
        ? `Deleted ${count(undone.removed, "added record", "added records")}. History can restore them.`
        : `Moved ${count(undone.removed, "added record", "added records")} to the trash.`,
    );
  if (undone.actionsReversed > 0)
    parts.push(`Undid ${count(undone.actionsReversed, "action", "actions")}.`);
  if (undone.deleted > 0)
    parts.push(`Deleted ${count(undone.deleted, "added record", "added records")}.`);
  if (parts.length === 0) parts.push("Nothing was left to undo.");
  if (undone.kept > 0)
    parts.push(`${count(undone.kept, "added record stays", "added records stay")}.`);
  if (undone.keptChanged > 0) {
    parts.push(
      `${count(undone.keptChanged, "added record stays", "added records stay")} because someone changed ${undone.keptChanged === 1 ? "it" : "them"}.`,
    );
  }
  if (undone.gone > 0)
    parts.push(`${count(undone.gone, "added record was", "added records were")} already gone.`);
  if (undone.changedSince > 0)
    parts.push(`${count(undone.changedSince, "field", "fields")} changed since then.`);
  if (undone.missing > 0) {
    parts.push(
      `${count(undone.missing, "field is", "fields are")} on records no longer in the Collection.`,
    );
  }
  if (undone.irreversible > 0) {
    parts.push(
      `The Collection's rules do not let dohc undo ${count(undone.irreversible, "change", "changes")}.`,
    );
  }
  if (undone.actions > 0)
    parts.push(`${count(undone.actions, "action", "actions")} cannot be undone.`);
  if ((undone.webhooksSent ?? 0) > 0) {
    parts.push(
      `${count(undone.webhooksSent!, "webhook request", "webhook requests")} already sent cannot be undone.`,
    );
  }
  return parts.join(" ");
}

/** What Undo will do, before the person confirms it. */
export function undoPreviewSentences(preview: Preview): string[] {
  const lines: string[] = [];
  const tried = preview.deletes + preview.unchecked;
  if (preview.reverses > 0)
    lines.push(`Undo will reverse ${count(preview.reverses, "action", "actions")}.`);
  if (preview.deletes > 0)
    lines.push(`Undo will delete ${count(preview.deletes, "added record", "added records")}.`);
  if (preview.unchecked > 0) {
    lines.push(
      `Undo will try to delete ${count(preview.unchecked, "added record", "added records")} that dohc could not check. Any that someone changed will stay.`,
    );
  }
  if (preview.reverts > 0)
    lines.push(`Undo will put back ${count(preview.reverts, "change", "changes")}.`);
  if (tried + preview.reverts > 0)
    lines.push("A record or field someone else changed stays as they left it.");
  if (preview.kept > 0) {
    lines.push(
      `${count(preview.kept, "added record", "added records")} will stay. This Collection has no delete action available to the automation.`,
    );
  }
  if (preview.keptChanged > 0) {
    lines.push(
      `${count(preview.keptChanged, "added record", "added records")} will stay because someone changed ${preview.keptChanged === 1 ? "it" : "them"}.`,
    );
  }
  if (preview.gone > 0)
    lines.push(`${count(preview.gone, "added record is", "added records are")} already gone.`);
  if (preview.irreversible > 0)
    lines.push(
      `The Collection's rules do not let dohc undo ${count(preview.irreversible, "change", "changes")}.`,
    );
  if (preview.actions > 0)
    lines.push(`${count(preview.actions, "action", "actions")} cannot be undone.`);
  if (tried > 0)
    lines.push(`dohc cannot undo ${tried === 1 ? "this deletion" : "these deletions"}.`);
  return lines;
}

function recordName(path: string): string {
  return (path.split("/").at(-1) ?? path).replace(/\.md$/i, "");
}

function valueText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "empty";
  if (Array.isArray(value)) return value.length === 0 ? "empty" : value.map(valueText).join(", ");
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function writeText(write: RunWrite): ReactNode {
  if (write.kind === "notice") return `Notified ${write.name}`;
  if (write.kind === "message") return `Sent a message to ${write.name}`;
  if (write.kind === "dataset-action") return `Ran ${write.name}`;
  if (write.kind === "http-sent")
    return `${write.fetched ? "Fetched data from" : write.method === "GET" ? "Sent a GET request to" : "Sent webhook to"} ${write.target} (HTTP ${write.status})`;
  const record =
    "path" in write ? (
      recordName(write.path)
    ) : (
      <span className="font-mono">{String(write.recordId)}</span>
    );
  switch (write.kind) {
    case "field":
      return (
        <>
          {record}
          {` · ${write.field}: ${valueText(write.before)} → ${valueText(write.after)}`}
        </>
      );
    case "dataset-edit":
      return write.fields.map((field, index) => (
        <Fragment key={index}>
          {index > 0 ? "; " : null}
          {record}
          {` · ${field.field}: ${valueText(field.before)} → ${valueText(field.after)}`}
        </Fragment>
      ));
    case "dataset-created":
    case "created":
      return <>Added {record}</>;
    case "dataset-kept":
    case "kept":
      return (
        <>
          {record}
          {` · ${write.field}: kept ${valueText(write.current)}, which someone set after the run began`}
        </>
      );
    case "dataset-skipped":
    case "skipped":
      return (
        <>
          {record}
          {` · ${sentence(write.reason)}`}
        </>
      );
  }
}

function settlementText(
  state: "pending" | "settled" | "not-accepted" | "absent" | undefined,
): string | null {
  switch (state) {
    case "pending":
      return "Awaiting the shared host";
    case "settled":
      return "Accepted by the shared host";
    case "not-accepted":
      return "Not accepted by the shared host";
    default:
      return null;
  }
}

function appliedText(state: "pending" | "settled" | "not-accepted" | "absent"): string {
  switch (state) {
    case "pending":
      return "Applied by you · Awaiting the shared host";
    case "not-accepted":
      return "Applied by you · Not accepted by the shared host";
    default:
      return "Applied by you";
  }
}

function runSummary(run: Run): string {
  if (run.undoUnfinished) return "Undo unfinished";
  if (run.undoSettlementNotAccepted) return "Reversal not accepted";
  if (run.undoSettlementPending) return "Reversal pending";
  if (run.sharedSettlementNotAccepted) return "Update not accepted";
  if (run.sharedSettlementPending) return "Update pending";
  if (run.state === "pending" || run.state === "running") return "Running";
  if (run.state === "failed")
    return sentence(
      run.chainStopped
        ? "The automation chain stopped before this run"
        : (run.error ?? "The run failed"),
    );
  const fields = run.writes.reduce(
    (total, write) =>
      total +
      (write.kind === "field" ? 1 : write.kind === "dataset-edit" ? write.fields.length : 0),
    0,
  );
  const added = run.writes.filter(
    (write) => write.kind === "created" || write.kind === "dataset-created",
  ).length;
  const messages = run.writes.filter((write) => write.kind === "message").length;
  const notices = run.writes.filter((write) => write.kind === "notice").length;
  const webhooks = run.writes.filter(
    (write) => write.kind === "http-sent" && write.fetched !== true,
  ).length;
  const fetches = run.writes.filter(
    (write) => write.kind === "http-sent" && write.fetched === true,
  ).length;
  const actions = run.writes.filter((write) => write.kind === "dataset-action").length;
  const parts = [
    ...(actions > 0 ? [`ran ${count(actions, "action", "actions")}`] : []),
    ...(notices > 0 ? [`sent ${count(notices, "notice", "notices")}`] : []),
    ...(messages > 0 ? [`sent ${count(messages, "message", "messages")}`] : []),
    ...(webhooks > 0 ? [`sent ${count(webhooks, "webhook", "webhooks")}`] : []),
    ...(fetches > 0 ? [`fetched ${count(fetches, "response", "responses")}`] : []),
    ...(fields > 0 ? [`changed ${count(fields, "field", "fields")}`] : []),
    ...(added > 0 ? [`added ${count(added, "record", "records")}`] : []),
  ];
  const text =
    parts.length === 0
      ? "Nothing changed"
      : new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(parts);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function RunMark({ run }: { run: Run }) {
  if (run.undoUnfinished)
    return (
      <CircleDashed
        size={13}
        aria-label="Undo unfinished"
        className="mt-0.5 shrink-0 text-warning"
      />
    );
  if (run.sharedSettlementNotAccepted || run.undoSettlementNotAccepted)
    return (
      <AlertTriangle size={13} aria-label="Not accepted" className="mt-0.5 shrink-0 text-warning" />
    );
  if (run.sharedSettlementPending || run.undoSettlementPending)
    return <CircleDashed size={13} aria-label="Pending" className="mt-0.5 shrink-0 text-subtle" />;
  if (run.undone)
    return <Undo2 size={13} aria-label="Undone" className="mt-0.5 shrink-0 text-subtle" />;
  if (run.state === "failed")
    return <AlertTriangle size={13} aria-label="Failed" className="mt-0.5 shrink-0 text-warning" />;
  if (run.state === "done")
    return <CheckCircle2 size={13} aria-label="Done" className="mt-0.5 shrink-0 text-success" />;
  return <CircleDashed size={13} aria-label="Running" className="mt-0.5 shrink-0 text-subtle" />;
}

const MISSING_RUN =
  "This run is no longer in run history. dohc keeps runs for 30 days after they end.";

// Newest first, as run history pages them: by when each run's claim was made, then by its id.
function newer(left: Run, right: Run): boolean {
  return (
    left.createdAtMs > right.createdAtMs ||
    (left.createdAtMs === right.createdAtMs && left.claimId > right.claimId)
  );
}

/**
 * The newest page over the runs shown. Older pages stay while the newest
 * page reaches them; otherwise only the newest page shows. Runs read one
 * at a time replace their rows, and leave when run history no longer has them.
 */
function merged(
  shown: { runs: Run[]; next: string | null; opened: Run | null } | null,
  head: { runs: Run[]; next: string | null },
  read: ReadonlyMap<string, Run | null>,
  opened: string | null,
): { runs: Run[]; next: string | null; opened: Run | null } {
  const last = head.runs.at(-1);
  const older =
    shown !== null &&
    head.next !== null &&
    last !== undefined &&
    shown.runs.length > 0 &&
    !newer(last, shown.runs[0]!)
      ? { runs: shown.runs.filter((run) => newer(last, run)), next: shown.next }
      : null;
  const runs = older === null ? head.runs : [...head.runs, ...older.runs];
  const current = runs.flatMap((run) =>
    read.has(run.claimId)
      ? read.get(run.claimId) === null
        ? []
        : [read.get(run.claimId)!]
      : [run],
  );
  const openedRun =
    opened === null ? null : read.has(opened) ? read.get(opened)! : (shown?.opened ?? null);
  return { runs: current, next: older === null ? head.next : older.next, opened: openedRun };
}

function RunRow(props: {
  run: Run;
  onServer: boolean;
  onRetry: () => void;
  onUndo: () => void;
  undoing: boolean;
  onApply: (change: { recordId: string; field: string }) => void;
  applying: string | null;
  applyBusy: boolean;
  /** The run a notice opened: marked, scrolled to, and its changes shown. */
  opened: boolean;
}) {
  const { run } = props;
  const [open, setOpen] = useState(props.opened);
  const row = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    if (props.opened) row.current?.scrollIntoView({ block: "nearest" });
  }, [props.opened]);
  const lastChange = new Map(
    run.writes.flatMap((write, index) =>
      write.kind === "field"
        ? [[JSON.stringify([write.recordId, write.field]), index] as const]
        : [],
    ),
  );
  const canRetry =
    run.undoUnfinished ||
    (run.state === "failed" && !run.neverStarted && !run.undone && !run.unsentChangesLost);
  const canUndo =
    (run.state === "done" || run.state === "failed") &&
    !run.undone &&
    run.writes.some(
      (write) =>
        write.kind === "field" ||
        write.kind === "created" ||
        write.kind === "dataset-edit" ||
        (write.kind === "dataset-action" && write.undo !== undefined) ||
        (write.kind === "dataset-created" && write.deletes.length > 0),
    );
  return (
    <li
      ref={row}
      data-testid={`automation-run-${props.onServer ? "server-" : ""}${run.claimId}`}
      aria-current={props.opened ? "true" : undefined}
      className={`border-b border-line px-3 py-2 last:border-b-0${props.opened ? " bg-selected" : ""}`}
    >
      <div className="flex items-start gap-2">
        <RunMark run={run} />
        {props.onServer ? (
          <Server
            size={13}
            aria-label="Ran on your server"
            className="mt-0.5 shrink-0 text-subtle"
          />
        ) : null}
        <div className="min-w-0 flex-1">
          <p className="m-0 break-words text-[12px] leading-snug text-ink">{runSummary(run)}</p>
          <time
            dateTime={new Date(run.updatedAtMs).toISOString()}
            className="tabular-nums text-[12px] text-subtle"
          >
            {relativeTime(run.updatedAtMs)}
          </time>
        </div>
      </div>
      {run.sharedSettlementPending ? (
        <p
          role="status"
          className="m-0 mt-1.5 flex items-start gap-1.5 pl-5 text-[12px] text-muted"
        >
          <CircleDashed aria-hidden size={13} className="mt-0.5 shrink-0" />
          {props.onServer ? "Saved on your server." : "Saved on this computer."} The shared host has
          not accepted this update yet.
        </p>
      ) : null}
      {run.sharedSettlementNotAccepted ? (
        <p role="status" className="m-0 mt-1.5 pl-5 text-[12px] text-muted">
          {props.onServer ? "Saved on your server." : "Saved on this computer."} The shared host did
          not accept this update. Check the shared file before editing again.
        </p>
      ) : null}
      {run.undoSettlementPending ? (
        <p role="status" className="m-0 mt-1.5 pl-5 text-[12px] text-muted">
          {props.onServer ? "Reversal saved on your server." : "Reversal saved on this computer."}{" "}
          The shared host has not accepted it yet.
        </p>
      ) : null}
      {run.undoSettlementNotAccepted ? (
        <p role="status" className="m-0 mt-1.5 pl-5 text-[12px] text-muted">
          {props.onServer ? "Reversal saved on your server." : "Reversal saved on this computer."}{" "}
          The shared host did not accept it. Try Undo again.
        </p>
      ) : null}
      {canRetry || canUndo || run.writes.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-5">
          {canRetry ? (
            <SecondaryButton
              size="compact"
              disabled={props.undoing}
              onClick={run.undoUnfinished ? props.onUndo : props.onRetry}
            >
              Try again
            </SecondaryButton>
          ) : null}
          {canUndo && !run.undoUnfinished ? (
            <SecondaryButton size="compact" disabled={props.undoing} onClick={props.onUndo}>
              Undo
            </SecondaryButton>
          ) : null}
          {run.writes.length > 0 ? (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
              className="ml-auto rounded-md px-1.5 py-0.5 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              {open ? "Hide changes" : `Show ${count(run.writes.length, "change", "changes")}`}
            </button>
          ) : null}
        </div>
      ) : null}
      {open ? (
        <ul className="m-0 mt-1.5 list-none space-y-0.5 pl-5">
          {run.writes.map((write, index) => {
            const change =
              write.kind === "field" ? JSON.stringify([write.recordId, write.field]) : null;
            const applicable =
              props.onServer &&
              !run.undone &&
              write.kind === "field" &&
              change !== null &&
              lastChange.get(change) === index &&
              (write.applied ?? write.sharedFileUpdateState) === "not-accepted";
            return (
              <li key={index} className="break-words text-[12px] leading-snug text-muted">
                {writeText(write)}
                {write.unconfirmed && run.state !== "running" && run.state !== "pending"
                  ? " · May not be saved"
                  : null}
                {write.kind === "field" && write.applied
                  ? ` · ${appliedText(write.applied)}`
                  : write.kind === "field" && settlementText(write.sharedFileUpdateState)
                    ? ` · ${settlementText(write.sharedFileUpdateState)}`
                    : null}
                {applicable && write.kind === "field" ? (
                  <SecondaryButton
                    size="compact"
                    className="ml-1.5"
                    disabled={props.applyBusy || props.undoing}
                    aria-busy={props.applying === change}
                    onClick={() => props.onApply({ recordId: write.recordId, field: write.field })}
                  >
                    {props.applying === change ? "Applying…" : "Apply saved change"}
                  </SecondaryButton>
                ) : null}
              </li>
            );
          })}
          {run.reversals?.map((write) => (
            <li
              key={JSON.stringify([write.recordId, write.field])}
              className="break-words text-[12px] leading-snug text-muted"
            >
              Undo · {recordName(write.path)} · {write.field}
              {settlementText(write.state) ? ` · ${settlementText(write.state)}` : null}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function AutomationRuns(props: {
  workspaceId: string;
  automationId: string;
  run?: string | null;
  /** Rises when the Collection or its automations may have changed. */
  refreshKey: number;
  onRetry: (target: { automationId: string; claimId: string; onServer: boolean }) => void;
  onError: (fallback: string, error: unknown, retry?: (() => void) | null) => void;
  onNotice: (message: string) => void;
  /** A server run's Undo or Apply changed records. A local Undo tells every window itself. */
  onRecordsChanged?: () => void;
}) {
  const { workspaceId, automationId, onError, onNotice } = props;
  const opened = props.run ?? null;
  // The runs shown, newest first, and the `before` of the page after them, or
  // null after the oldest. `opened` is the run a notice opened, shown first
  // while no page shown holds it. "unavailable" in a shared view: its
  // automations run on the owner's computer.
  const [list, setList] = useState<
    { runs: Run[]; next: string | null; opened: Run | null } | "unavailable" | null
  >(null);
  const listRef = useRef(list);
  listRef.current = list;
  const [serverList, setServerList] = useState<{
    runs: Run[];
    next: string | null;
    opened: Run | null;
  } | null>(null);
  const serverListRef = useRef(serverList);
  serverListRef.current = serverList;
  const serverTouched = useRef(new Set<string>());
  const serverRequest = useRequestSequence([workspaceId, automationId, opened]);
  const serverOpenedChecked = useRef(false);
  const serverOpenedGone = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [applying, setApplying] = useState<{ claimId: string; change: string } | null>(null);
  // Runs a person undid or tried again here. A refresh reads each again when
  // the newest page does not hold it, so a row further down stays current.
  const touched = useRef(new Set<string>());
  // Whether the opened run was looked for yet, and found gone: it is not read again.
  const openedChecked = useRef(false);
  const openedGone = useRef(false);
  // A caller may pass a new function each render; a read must not start again for that.
  const reportError = useRef(onError);
  reportError.current = onError;
  // An Undo waiting for the person to read what it will do, and their choice of delete per table.
  const [previewing, setPreviewing] = useState<{
    claimId: string;
    onServer: boolean;
    epoch: number;
    preview: Preview;
    chosen: Record<string, string>;
  } | null>(null);
  const request = useRequestSequence([workspaceId, automationId, opened]);
  // Rises only when the workspace or automation changes, or the view
  // closes, so an Undo that answers after that reports nothing here.
  const scope = useRequestSequence([workspaceId, automationId]);
  // Reads the newest page, and each touched, opened, or still going run it
  // does not hold, and keeps the older pages already shown.
  const load = useCallback(async () => {
    const token = request.next();
    try {
      const head = await bridge().listCollectionAutomationRuns({ workspaceId, automationId });
      if (!request.isCurrent(token)) return;
      if (head.status === "unavailable") return setList("unavailable");
      // Rows further down that are still going change without a person here touching them.
      const shown = listRef.current;
      const going =
        shown === null || shown === "unavailable"
          ? []
          : shown.runs.filter(
              (run) =>
                run.state === "pending" || run.state === "running" || run.sharedSettlementPending,
            );
      const claims = new Set([...touched.current, ...going.map((run) => run.claimId)]);
      if (opened !== null && !openedGone.current) claims.add(opened);
      const read = new Map<string, Run | null>();
      for (const claimId of claims) {
        if (head.runs.some((run) => run.claimId === claimId)) continue;
        const result = await bridge().getCollectionAutomationRun({
          workspaceId,
          automationId,
          claimId,
          onServer: false,
        });
        if (!request.isCurrent(token)) return;
        read.set(claimId, result.status === "found" ? result.run : null);
      }
      if (opened !== null && !openedChecked.current) {
        openedChecked.current = true;
        openedGone.current = read.get(opened) === null;
        if (openedGone.current && serverOpenedChecked.current && serverOpenedGone.current)
          reportError.current(MISSING_RUN, new Error(MISSING_RUN));
      }
      setList((current) => merged(current === "unavailable" ? null : current, head, read, opened));
    } catch (error) {
      if (request.isCurrent(token))
        reportError.current(
          "dohc could not read this automation's runs.",
          error,
          () => void load(),
        );
    }
  }, [workspaceId, automationId, opened]);
  const loadServer = useCallback(async () => {
    const token = serverRequest.next();
    try {
      const head = await bridge().listServerAutomationRuns({ workspaceId, automationId });
      if (!serverRequest.isCurrent(token)) return;
      const shown = serverListRef.current;
      const going =
        shown?.runs.filter(
          (run) =>
            run.state === "pending" || run.state === "running" || run.sharedSettlementPending,
        ) ?? [];
      const claims = new Set([...serverTouched.current, ...going.map((run) => run.claimId)]);
      if (opened !== null && !serverOpenedGone.current) claims.add(opened);
      const read = new Map<string, Run | null>();
      for (const claimId of claims) {
        if (head.runs?.some((run) => run.claimId === claimId)) continue;
        const result =
          head.runs === null
            ? null
            : await bridge().getCollectionAutomationRun({
                workspaceId,
                automationId,
                claimId,
                onServer: true,
              });
        if (!serverRequest.isCurrent(token)) return;
        read.set(claimId, result?.status === "found" ? result.run : null);
      }
      if (opened !== null && !serverOpenedChecked.current) {
        serverOpenedChecked.current = true;
        serverOpenedGone.current = read.get(opened) === null;
        if (serverOpenedGone.current && openedChecked.current && openedGone.current)
          reportError.current(MISSING_RUN, new Error(MISSING_RUN));
      }
      setServerList(
        head.runs === null
          ? null
          : merged(shown, { runs: head.runs, next: head.next }, read, opened),
      );
    } catch (error) {
      if (serverRequest.isCurrent(token))
        reportError.current(
          "dohc could not read this automation's runs on your server.",
          error,
          () => void loadServer(),
        );
    }
  }, [workspaceId, automationId, opened]);
  useEffect(() => {
    void load();
    void loadServer();
  }, [load, loadServer, props.refreshKey]);
  useEffect(
    () =>
      bridge().onWorkspaceActivity((event) => {
        if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) return;
        const local = listRef.current;
        if (
          local !== null &&
          local !== "unavailable" &&
          (local.opened?.sharedSettlementPending ||
            local.opened?.undoSettlementPending ||
            local.opened?.reversals?.some((write) => write.state === undefined) ||
            local.opened?.writes.some(
              (write) =>
                write.kind === "field" &&
                write.sharedFileUpdate &&
                write.sharedFileUpdateState === undefined,
            ) ||
            local.runs.some(
              (run) =>
                run.sharedSettlementPending ||
                run.undoSettlementPending ||
                run.reversals?.some((write) => write.state === undefined) ||
                run.writes.some(
                  (write) =>
                    write.kind === "field" &&
                    write.sharedFileUpdate &&
                    write.sharedFileUpdateState === undefined,
                ),
            ))
        )
          void load();
        const server = serverListRef.current;
        if (
          server?.opened?.sharedSettlementPending ||
          server?.opened?.undoSettlementPending ||
          server?.runs.some((run) => run.sharedSettlementPending || run.undoSettlementPending)
        )
          void loadServer();
      }),
    [workspaceId, load, loadServer],
  );
  // Relative times stay honest while the view is open.
  const [, tick] = useState(0);
  useEffect(() => {
    const interval = setInterval(() => tick((value) => value + 1), 30_000);
    return () => clearInterval(interval);
  }, []);

  const loadOlder = () => {
    if (list === null || list === "unavailable" || loadingOlder) return;
    const before = list.next;
    const serverBefore = serverList?.next ?? null;
    if (before === null && serverBefore === null) return;
    const epoch = scope.current();
    setLoadingOlder(true);
    const local =
      before === null
        ? Promise.resolve()
        : bridge()
            .listCollectionAutomationRuns({ workspaceId, automationId, before })
            .then((result) => {
              if (!scope.isCurrent(epoch)) return;
              if (result.status === "unavailable") return setList("unavailable");
              // A refresh that dropped the pages this one follows drops it too.
              setList((current) =>
                current === null || current === "unavailable" || current.next !== before
                  ? current
                  : {
                      ...current,
                      runs: [
                        ...current.runs,
                        ...result.runs.filter(
                          (run) => !current.runs.some((shown) => shown.claimId === run.claimId),
                        ),
                      ],
                      next: result.next,
                    },
              );
            })
            .catch((error: unknown) => {
              if (scope.isCurrent(epoch))
                onError("dohc could not read this automation's older runs.", error, loadOlder);
            });
    const server =
      serverBefore === null
        ? Promise.resolve()
        : bridge()
            .listServerAutomationRuns({ workspaceId, automationId, before: serverBefore })
            .then((result) => {
              if (!scope.isCurrent(epoch)) return;
              if (result.runs === null) return setServerList(null);
              const runs = result.runs;
              setServerList((current) =>
                current === null || current.next !== serverBefore
                  ? current
                  : {
                      ...current,
                      runs: [
                        ...current.runs,
                        ...runs.filter(
                          (run) => !current.runs.some((shown) => shown.claimId === run.claimId),
                        ),
                      ],
                      next: result.next,
                    },
              );
            })
            .catch((error: unknown) => {
              if (scope.isCurrent(epoch))
                onError(
                  "dohc could not read this automation's older runs on your server.",
                  error,
                  loadOlder,
                );
            });
    void Promise.all([local, server]).finally(() => {
      if (scope.isCurrent(epoch)) setLoadingOlder(false);
    });
  };

  const undo = (
    claimId: string,
    deletes: { token: string; chosen: Array<{ key: string; operationId: string }> } | null,
    onServer: boolean,
  ) => {
    (onServer ? serverTouched : touched).current.add(claimId);
    const epoch = scope.current();
    setUndoing(`${onServer}:${claimId}`);
    void bridge()
      .undoCollectionAutomationRun({ workspaceId, automationId, claimId, deletes, onServer })
      .then((result) => {
        if (!scope.isCurrent(epoch)) return;
        if (result.status === "refused") {
          onError(result.reason, new Error(result.reason));
        } else if (result.status === "confirm") {
          setPreviewing({ claimId, onServer, epoch, preview: result.preview, chosen: {} });
        } else {
          onNotice(undoSentence(result, onServer));
          if (onServer) props.onRecordsChanged?.();
        }
      })
      .catch((error: unknown) => {
        if (scope.isCurrent(epoch))
          onError("dohc could not undo this run.", error, () => undo(claimId, deletes, onServer));
      })
      .finally(() => {
        if (!scope.isCurrent(epoch)) return;
        setUndoing(null);
        void load();
        void loadServer();
      });
  };

  const apply = (claimId: string, change: { recordId: string; field: string }) => {
    serverTouched.current.add(claimId);
    const epoch = scope.current();
    setApplying({ claimId, change: JSON.stringify([change.recordId, change.field]) });
    void bridge()
      .applyAutomationChange({ workspaceId, automationId, claimId, ...change })
      .then((result) => {
        if (!scope.isCurrent(epoch)) return;
        if (result.status === "refused") return onError(result.reason, new Error(result.reason));
        const applied = `Applied ${result.field} to ${recordName(result.recordPath)}.`;
        onNotice(
          result.shared === "pending"
            ? `${applied} The shared host has not accepted it yet.`
            : applied,
        );
        props.onRecordsChanged?.();
      })
      .catch((error: unknown) => {
        if (scope.isCurrent(epoch))
          onError("dohc could not apply this change.", error, () => apply(claimId, change));
      })
      .finally(() => {
        if (!scope.isCurrent(epoch)) return;
        setApplying(null);
        void loadServer();
      });
  };

  const shownPreview = previewing !== null && scope.isCurrent(previewing.epoch) ? previewing : null;
  const dialog =
    shownPreview === null ? null : (
      <ConfirmDialog
        icon={Undo2}
        title="Undo this run?"
        intent={
          shownPreview.preview.deletes + shownPreview.preview.unchecked > 0 ? "danger" : "default"
        }
        confirmLabel={
          shownPreview.preview.deletes + shownPreview.preview.unchecked > 0
            ? `Undo and delete ${count(shownPreview.preview.deletes + shownPreview.preview.unchecked, "record", "records")}`
            : "Undo"
        }
        testId="automation-undo-preview"
        cancelTestId="automation-undo-preview-cancel"
        confirmTestId="automation-undo-preview-confirm"
        confirmDisabled={shownPreview.preview.choices.some(
          (choice) => shownPreview.chosen[choice.key] === undefined,
        )}
        onCancel={() => setPreviewing(null)}
        onConfirm={() => {
          setPreviewing(null);
          undo(
            shownPreview.claimId,
            {
              token: shownPreview.preview.token,
              chosen: Object.entries(shownPreview.chosen).map(([key, operationId]) => ({
                key,
                operationId,
              })),
            },
            shownPreview.onServer,
          );
        }}
        details={shownPreview.preview.choices.map((choice, index) => (
          <fieldset key={choice.key} className="m-0 flex flex-col gap-1 border-0 p-0">
            <legend className="mb-1 p-0 text-[12px] text-muted">
              Delete {count(choice.records, "added record", "added records")} in {choice.table} with
            </legend>
            {choice.operations.map((operation) => (
              <label
                key={operation.operationId}
                className="flex items-center gap-2 text-[13px] text-ink"
              >
                <input
                  type="radio"
                  name={`automation-undo-delete-${index}`}
                  checked={shownPreview.chosen[choice.key] === operation.operationId}
                  onChange={() =>
                    setPreviewing({
                      ...shownPreview,
                      chosen: { ...shownPreview.chosen, [choice.key]: operation.operationId },
                    })
                  }
                />
                {operation.label}
              </label>
            ))}
          </fieldset>
        ))}
      >
        {undoPreviewSentences(shownPreview.preview).map((line) => (
          <p key={line}>{line}</p>
        ))}
      </ConfirmDialog>
    );

  if (list === null) return null;
  if (list === "unavailable") {
    return (
      <p className="m-0 px-3 py-4 text-[12px] text-muted">
        This Collection's automations run on its owner's computer.
      </p>
    );
  }
  const openedRun = list.opened;
  const localShown =
    openedRun === null || list.runs.some((run) => run.claimId === openedRun.claimId)
      ? list.runs
      : [openedRun, ...list.runs];
  const serverOpened = serverList?.opened ?? null;
  const serverShown =
    serverOpened === null || serverList?.runs.some((run) => run.claimId === serverOpened.claimId)
      ? (serverList?.runs ?? [])
      : [serverOpened, ...(serverList?.runs ?? [])];
  const shown = [
    ...localShown.map((run) => ({ run, onServer: false })),
    ...serverShown.map((run) => ({ run, onServer: true })),
  ].sort((a, b) => {
    const pinned = ({ run, onServer }: { run: Run; onServer: boolean }) =>
      run.claimId === opened &&
      !(onServer ? serverList?.runs : list.runs)?.some((row) => row.claimId === run.claimId);
    return (
      Number(pinned(b)) - Number(pinned(a)) ||
      (newer(a.run, b.run) ? -1 : newer(b.run, a.run) ? 1 : Number(a.onServer) - Number(b.onServer))
    );
  });
  if (shown.length === 0) {
    return (
      <p className="m-0 px-3 py-4 text-[12px] text-muted">
        {serverList === null
          ? "This automation has not run on this computer yet."
          : "This automation has not run on this computer or your server yet."}
      </p>
    );
  }
  return (
    <>
      <ul data-testid="automation-runs" className="m-0 list-none p-0">
        {shown.map(({ run, onServer }) => (
          <RunRow
            key={`${onServer}:${run.claimId}`}
            run={run}
            onServer={onServer}
            opened={run.claimId === opened}
            undoing={undoing === `${onServer}:${run.claimId}`}
            onRetry={() => {
              (onServer ? serverTouched : touched).current.add(run.claimId);
              props.onRetry({ automationId, claimId: run.claimId, onServer });
            }}
            onUndo={() => undo(run.claimId, null, onServer)}
            applying={onServer && applying?.claimId === run.claimId ? applying.change : null}
            applyBusy={applying !== null}
            onApply={(change) => apply(run.claimId, change)}
          />
        ))}
      </ul>
      {list.next !== null || (serverList !== null && serverList.next !== null) ? (
        <div className="flex justify-center px-3 py-2">
          <SecondaryButton
            size="compact"
            className="inline-flex items-center gap-1.5"
            disabled={loadingOlder}
            aria-busy={loadingOlder}
            onClick={loadOlder}
          >
            {loadingOlder ? (
              <LoaderCircle
                aria-hidden
                size={12}
                strokeWidth={1.9}
                className="shrink-0 animate-spin"
              />
            ) : null}
            Older runs
          </SecondaryButton>
        </div>
      ) : null}
      {dialog}
    </>
  );
}
