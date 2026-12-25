import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { DatasetCopyStatus } from "@dohc/cli/dataset";
import type { CanvasView } from "../../canvasLayout";
import { tableView } from "./canvasPlacement";
import { useListReports } from "../accountNotices";
import { bridge } from "../bridge";
import { readSettled, useListAccount, type ListShown } from "../listAccount";
import {
  TransactionalCollectionPage,
  type TransactionalInvoke,
} from "../TransactionalCollectionPage";
import { transactionalDescription } from "../transactionalCollectionModel";
import { CanvasVisible } from "../ui/CanvasTopLayer";
import { useWindowShown } from "../ui/useWindowShown";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { listGrant } from "./listGrant";
import { makerOf, ownWrites } from "./ownWrites";
import { useSeenFields, useSeenWidget } from "./seen";
import type { Report } from "./types";

type Props = {
  workspaceId: string;
  placementId: string;
  datasetId: string;
  tableId: string;
  view?: CanvasView;
  // Whether the share lets this person change records. Below Edit this view offers no changes.
  writable: boolean;
  compact: boolean;
  // Moves when the list must be read again.
  revision: number;
  // When what last moved it began. A read of the list that started since has answered it.
  since: number;
  // Moves after files change. A list that shows nothing, or a saved copy, tries again.
  looked: number;
  // What the server last said this list gives this person. Undefined when it didn't say.
  grant: string | undefined;
  // Whether this person can still read the list: their access lasts and they are signed in.
  follows: boolean;
  report: Report;
  onTitle(title: string): void;
};

// Causes this close together, such as a Refresh that finds a changed level, share one read.
const READ_SOON_MS = 150;
// Nothing tells this computer that the owner changed a record, so a list someone sees reads its
// records again this long after its last read. That is one request, and the owner's server gives
// back 15 for the list in this time.
const FOLLOW_MS = 30_000;
// Lists on one canvas wait a little more or less, so they don't ask together.
const FOLLOW_SPREAD_MS = 2_000;
// A board reads each column, so it waits longer: no list asks more than 6 times a minute on its own.
const FOLLOW_REQUEST_MS = 10_000;
// How soon a read that had to wait looks again whether it may go. Looking asks the server nothing.
const FOLLOW_HELD_MS = 2_000;

// A list its owner granted this person through the share, by its id. The
// relay lists and runs only the operations the grant holds.
export function SharedCanvasList(props: Props) {
  const { workspaceId, datasetId, tableId, writable, report, onTitle } = props;
  const { account } = useListAccount();
  const { onError, onSettled } = useListReports(workspaceId, account, {
    onError: (fallback, error, retry, identity) => report(fallback, error, retry, identity),
  });
  const shows = useRef<ListShown>(null);
  // Each read of the list is numbered, and the page reads its rows again on a new answer.
  const descriptions = useRef(0);
  const [recordsChanged, setRecordsChanged] = useState(0);
  const soon = useRef<ReturnType<typeof setTimeout>>(undefined);
  const reading = useRef(0);
  const readStartedAt = useRef(0);
  // The newest read that failed. What an older read answered stays hidden, even while a new one is out.
  const [failed, setFailed] = useState(0);
  const described = useWorkspaceQuery(useWorkspaceSession(), {
    key: `shared-list:${datasetId}`,
    manual: true,
    load: async (signal) => {
      const read = ++descriptions.current;
      reading.current += 1;
      readStartedAt.current = Date.now();
      try {
        const result = await readSettled(
          () => bridge().dataset({ workspaceId, datasetId, action: "describe" }),
          () => shows.current,
          { signal, shared: true },
        );
        if (result.kind !== "description") throw Error("dohc could not read this list.");
        return { dataset: result.dataset, copy: result.copy, read };
      } catch (error) {
        signal.throwIfAborted();
        setFailed((newest) => Math.max(newest, read));
        throw error;
      } finally {
        reading.current -= 1;
      }
    },
  });
  const reread = described.retry;
  // What the causes since the last read need: the whole list, or only its records.
  const wanted = useRef<"list" | "records" | null>(null);
  const readSoon = useCallback(
    (what: "list" | "records") => {
      if (wanted.current !== "list") wanted.current = what;
      soon.current ??= setTimeout(() => {
        const next = wanted.current;
        soon.current = undefined;
        wanted.current = null;
        if (next === "list") void reread();
        // A read of the list still out reads its records once it answers.
        else if (reading.current === 0) setRecordsChanged((n) => n + 1);
      }, READ_SOON_MS);
    },
    [reread],
  );
  useEffect(() => {
    void reread();
    return () => {
      clearTimeout(soon.current);
      soon.current = undefined;
    };
  }, [reread]);
  useEffect(
    () =>
      bridge().onCollectionRecordsChanged((event) => {
        if (event.workspaceId === workspaceId && event.datasetId === datasetId) readSoon("records");
      }),
    [workspaceId, datasetId, readSoon],
  );
  const box = useRef<HTMLDivElement>(null);
  // Reads of records that are out, and when the page last read those it shows.
  const readingRecords = useRef(0);
  const recordsReadAt = useRef(0);
  // How many requests that read took.
  const recordsCost = useRef(1);
  const canvasShown = useContext(CanvasVisible);
  const windowShown = useWindowShown();
  const follows = props.follows && canvasShown && windowShown;
  useEffect(() => {
    if (!follows) return;
    let timer: ReturnType<typeof setTimeout>;
    const wait = () =>
      Math.max(
        0,
        recordsReadAt.current +
          Math.max(FOLLOW_MS, recordsCost.current * FOLLOW_REQUEST_MS) -
          Date.now(),
      );
    const plan = (ms: number) => {
      timer = setTimeout(() => {
        if (wait() > 0) return next();
        const held =
          soon.current !== undefined ||
          reading.current + readingRecords.current > 0 ||
          // New records can move or remove the cell an editor is open on.
          !!box.current?.querySelector("[data-cell-editor]");
        if (held) return plan(FOLLOW_HELD_MS);
        recordsReadAt.current = Date.now();
        recordsCost.current = 0;
        setRecordsChanged((n) => n + 1);
        next();
      }, ms);
    };
    const next = () => plan(wait() + Math.random() * FOLLOW_SPREAD_MS);
    next();
    return () => clearTimeout(timer);
  }, [follows]);
  const { revision, since, looked, grant } = props;
  const read = useRef({ revision, looked });
  const toldGrant = useRef(grant);
  // A failed read may mean the owner removed the grant, so the last answer no longer shows.
  const hidden = !!described.error || failed > (described.value?.read ?? 0);
  const value = hidden ? undefined : described.value;
  // A change can answer from this computer's saved copy too, until a newer read replaces it.
  const [answered, setAnswered] = useState<{ read: number; copy?: DatasetCopyStatus }>();
  const copy = answered && answered.read === value?.read ? answered.copy : value?.copy;
  shows.current = !value ? null : copy?.signedOut ? "signed-out" : "server";
  const dataset = useMemo(() => {
    if (!value || value.dataset.archived) return null;
    // Below Edit, and on this computer's saved copy, the list offers no changes.
    const { operations } = value.dataset;
    const changes = writable && !copy?.offline;
    return transactionalDescription({
      ...value.dataset,
      operations: changes ? operations : operations.filter((op) => op.readOnly),
    });
  }, [value, copy, writable]);
  const incomplete = !dataset || copy?.offline === true;
  useEffect(() => {
    const before = read.current;
    read.current = { revision, looked };
    const asked = before.revision !== revision && readStartedAt.current <= since;
    if (asked || (before.looked !== looked && incomplete)) readSoon("list");
  }, [revision, since, looked, incomplete, readSoon]);
  // The server told what the list gives now. What the list itself last read may already say so.
  const ownGrant = useMemo(() => value && listGrant(value.dataset), [value]);
  useEffect(() => {
    const before = toldGrant.current;
    if (before === grant) return;
    if (grant === ownGrant) {
      toldGrant.current = grant;
      return;
    }
    // A read that is due or out, as the first one, answers first, and then this looks again.
    if (reading.current > 0 || (soon.current !== undefined && wanted.current === "list")) return;
    toldGrant.current = grant;
    readSoon("list");
  }, [grant, ownGrant, value, failed, readSoon]);
  const widget = useSeenWidget();
  const table = dataset?.tables.find((table) => table.tableId === tableId);
  useSeenFields(table, dataset?.revisionSha256);
  const title = table?.name;
  useEffect(() => onTitle(title ?? ""), [title, onTitle]);
  // Searching and sorting here stay with this person. The owner's layout doesn't change.
  const [view, setView] = useState(() => tableView(props.placementId, props.view));

  if (!dataset)
    return (
      <p role="status" className="cv-empty px-4">
        {hidden || value?.dataset.archived ? "This list can't be shown." : "Opening list…"}
      </p>
    );
  const shown = value?.read;
  const invoke = async (input: TransactionalInvoke, signal: AbortSignal) => {
    const reads = dataset.operations.find((op) => op.operationId === input.operationId)?.readOnly;
    if (reads) {
      // A read this soon after another belongs with it, as a board's next column.
      recordsCost.current =
        Date.now() - recordsReadAt.current < FOLLOW_HELD_MS ? recordsCost.current + 1 : 1;
      readingRecords.current += 1;
      // A read of one record leaves the others as they were.
      if ((input.input as { limit?: number }).limit !== 1) recordsReadAt.current = Date.now();
    }
    // A change tried again after the list stopped taking its kind still goes for its account.
    const changes = !reads;
    const api = changes ? ownWrites(makerOf(input, widget), bridge()) : bridge();
    const send = () => api.dataset({ ...input, action: "invoke", ...(changes && { account }) });
    const result = await (
      changes ? send() : readSettled(send, () => shows.current, { signal, shared: true })
    ).finally(() => {
      if (reads) readingRecords.current -= 1;
    });
    signal.throwIfAborted();
    if (result.kind === "refused")
      throw Object.assign(new Error(result.message), {
        code: "operation_refused",
        refusal: { code: result.code, message: result.message },
        nothingSent: result.nothingSent,
      });
    if (result.kind !== "invoked") throw Error("dohc could not confirm the Collection action.");
    // Records the server answered end the saved copy. A change's answer says nothing of it.
    if (shown !== undefined && shown === descriptions.current && (result.copy || reads))
      setAnswered((last) => {
        const marked = last?.read === shown ? last.copy : value?.copy;
        return result.copy || marked?.offline ? { read: shown, copy: result.copy } : last;
      });
    return result;
  };
  return (
    <div ref={box} className="cv-live cv-live-table">
      <TransactionalCollectionPage
        workspaceId={workspaceId}
        dataset={dataset}
        tableId={tableId}
        onServer
        placementView={{ compact: props.compact, value: view, change: setView }}
        copy={copy}
        invoke={invoke}
        onError={onError}
        onSettled={onSettled}
        onRefresh={reread}
        recordsVersion={value?.read}
        recordsChanged={recordsChanged}
      />
    </div>
  );
}
