import { useEffect, useMemo, useRef, useState } from "react";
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
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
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
  revision: number;
  report: Report;
  onTitle(title: string): void;
};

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
  const reads = useRef(0);
  const [recordsChanged, setRecordsChanged] = useState(0);
  useEffect(
    () =>
      bridge().onCollectionRecordsChanged((event) => {
        if (event.workspaceId === workspaceId && event.datasetId === datasetId)
          setRecordsChanged((n) => n + 1);
      }),
    [workspaceId, datasetId],
  );
  // The newest read that failed. What an older read answered stays hidden, even while a new one is out.
  const [failed, setFailed] = useState(0);
  const described = useWorkspaceQuery(useWorkspaceSession(), {
    key: `shared-list:${datasetId}`,
    manual: true,
    load: async (signal) => {
      const read = ++reads.current;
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
      }
    },
  });
  const reread = described.retry;
  useEffect(() => void reread(), [reread, props.revision]);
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
  const title = dataset?.tables.find((table) => table.tableId === tableId)?.name;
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
    const changes = value?.dataset.operations.some(
      (item) => item.operationId === input.operationId && !item.readOnly,
    );
    const send = () =>
      bridge().dataset({ ...input, action: "invoke", ...(changes && { account }) });
    const result = changes
      ? await send()
      : await readSettled(send, () => shows.current, { signal, shared: true });
    signal.throwIfAborted();
    if (result.kind === "refused")
      throw Object.assign(new Error(result.message), {
        code: "operation_refused",
        refusal: { code: result.code, message: result.message },
      });
    if (result.kind !== "invoked") throw Error("dohc could not confirm the Collection action.");
    if (result.copy && shown !== undefined && shown === reads.current)
      setAnswered({ read: shown, copy: result.copy });
    return result;
  };
  return (
    <div className="cv-live cv-live-table">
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
