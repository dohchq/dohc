import { useEffect, useMemo, useState } from "react";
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
  // Whether the share lets this person change records. The relay refuses changes below Edit.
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
  const described = useWorkspaceQuery(useWorkspaceSession(), {
    key: `shared-list:${datasetId}`,
    manual: true,
    load: async () => {
      const result = await bridge().dataset({ workspaceId, datasetId, action: "describe" });
      if (result.kind !== "description") throw Error("dohc could not read this list.");
      return result.dataset;
    },
  });
  const reread = described.retry;
  useEffect(() => void reread(), [reread, props.revision]);
  const dataset = useMemo(() => {
    const value = described.value;
    if (!value || value.archived) return null;
    // Below Edit a granted change would be refused, so the list offers none.
    const operations = writable ? value.operations : value.operations.filter((op) => op.readOnly);
    return transactionalDescription({ ...value, operations });
  }, [described.value, writable]);
  const title = dataset?.tables.find((table) => table.tableId === tableId)?.name;
  useEffect(() => void (title && onTitle(title)), [title, onTitle]);
  // Searching and sorting here stay with this person. The owner's layout doesn't change.
  const [view, setView] = useState(() => tableView(props.placementId, props.view));

  if (!dataset)
    return (
      <p role="status" className="cv-empty px-4">
        {described.error || described.value?.archived
          ? "This list can't be shown."
          : "Opening list…"}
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
        invoke={invoke}
        onError={report}
      />
    </div>
  );
}
