import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import type { TransactionalInvoke } from "../TransactionalCollectionPage";
import type { SeenWidget } from "./seen";
import type { ListWrite } from "./listReads";

type Dataset = Pick<DohcDesktopBridge, "dataset">;

// A table's changes go out through whichever of its pages is newest, so each says which widget made
// it. Null: none here did, as with a change from before a restart.
const makers = new WeakMap<TransactionalInvoke, SeenWidget | null>();
export const madeIn = (request: TransactionalInvoke, widget: SeenWidget | null) =>
  void makers.set(request, widget);
export const makerOf = (request: TransactionalInvoke, widget: SeenWidget | null) =>
  makers.has(request) ? makers.get(request)! : widget;

/** Changes a Collection for a widget, which counts what they save as its own. Reads don't belong here. */
export function ownWrites(widget: SeenWidget | null, api: Dataset): Dataset {
  if (!widget) return api;
  return {
    dataset: async (input) => {
      if (!["invoke", "invokeMany", "approveMigration"].includes(input.action))
        return api.dataset(input);
      const ended = widget.writing();
      let saved: ListWrite[] = [];
      try {
        const answer = await api.dataset(input);
        if (answer.kind === "invoked") saved = [answer];
        else if (answer.kind === "invoked-many")
          saved = answer.rows.flatMap((row) => (row.kind === "saved" ? [row] : []));
        else if (answer.kind === "migrated")
          saved = [{ revision: answer.cursor.revision, rules: answer.cursor.approvedRevisionHash }];
        return answer;
      } finally {
        ended(saved);
      }
    },
  };
}
