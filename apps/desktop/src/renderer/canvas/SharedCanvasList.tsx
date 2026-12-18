import { useEffect, useMemo, useRef, useState } from "react";
import type { CanvasView } from "../../canvasLayout";
import { tableView } from "./canvasPlacement";
import { bridge } from "../bridge";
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
  // Each read of the list numbers its answer, and the page reads its rows again on a new one.
  const reads = useRef(0);
  const described = useWorkspaceQuery(useWorkspaceSession(), {
    key: `shared-list:${datasetId}`,
    manual: true,
    load: async () => {
      const result = await bridge().dataset({ workspaceId, datasetId, action: "describe" });
      if (result.kind !== "description") throw Error("dohc could not read this list.");
      return { dataset: result.dataset, copy: result.copy, read: ++reads.current };
    },
  });
  const reread = described.retry;
  useEffect(() => void reread(), [reread, props.revision]);
  // A failed read keeps its last answer, which may be a grant the owner has since removed.
  const value = described.error ? undefined : described.value;
  const copy = value?.copy;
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
  useEffect(() => void (title && onTitle(title)), [title, onTitle]);
  // Searching and sorting here stay with this person. The owner's layout doesn't change.
  const [view, setView] = useState(() => tableView(props.placementId, props.view));

  if (!dataset)
    return (
      <p role="status" className="cv-empty px-4">
        {described.error || value?.dataset.archived ? "This list can't be shown." : "Opening list…"}
      </p>
    );
  const invoke = async (input: TransactionalInvoke, signal: AbortSignal) => {
    const result = await bridge().dataset({ ...input, action: "invoke" });
    signal.throwIfAborted();
    if (result.kind === "refused")
      throw Object.assign(new Error(result.message), {
        code: "operation_refused",
        refusal: { code: result.code, message: result.message },
      });
    if (result.kind !== "invoked") throw Error("dohc could not confirm the Collection action.");
    return result;
  };
  return (
    <div className="cv-live cv-live-table">
      <TransactionalCollectionPage
        workspaceId={workspaceId}
        dataset={dataset}
        tableId={tableId}
        placementView={{ compact: props.compact, value: view, change: setView }}
        copy={copy}
        invoke={invoke}
        onError={report}
        onRefresh={reread}
        recordsVersion={value?.read}
      />
    </div>
  );
}
