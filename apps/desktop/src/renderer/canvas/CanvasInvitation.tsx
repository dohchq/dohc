import { useId, useMemo, useState } from "react";
import type { DatasetOperation } from "@dohc/security-contract/dataset";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import {
  SHARED_COLLECTION_DEFINITION,
  sharedCollectionOf,
  visibleSharePath,
} from "@dohc/security-contract/share-selector";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { isDecisionCard } from "@dohc/workspace-contracts/canvas";
import { isBrowserCard, isKnownCard } from "../../canvasLayout";
import type { ShareAccess } from "../../ipc/bridgeContract";
import { basenameOf, dirnameOf } from "../path";
import { shareableOperations } from "../CollectionPermissionsDialog";
import { tableRead } from "../transactionalCollectionModel";
import { SectionLabel } from "../ui/controls";
import type { CanvasListsRead, includedLists } from "./CanvasShareLists";

type Props = {
  paths: readonly string[];
  access: ShareAccess;
  lists: CanvasListsRead;
  included: ReturnType<typeof includedLists>;
  /** The folders of the Document Collections the owner includes. */
  collections: readonly string[];
};

const RECORDS: Record<ShareAccess, string> = {
  view: "List included · read records",
  comment: "List included · read and comment on records",
  edit: "List included · read and change records",
};

// Delete and custom operations are grants, but the shared desktop grid
// supplies neither a delete confirmation nor a custom action handler.
function tableAccess(operations: DatasetOperation[], tableId: string) {
  if (!tableRead(operations, tableId))
    return "List included · this table needs read access to open";
  const changes = operations.some(
    (op) => !op.readOnly && (op.kind === "create" || op.kind === "edit"),
  );
  const outside = operations.some((op) => op.kind === "delete" || op.kind === "action");
  if (outside)
    return changes
      ? "Read and write access · some actions outside the widget"
      : operations.some((op) => !op.readOnly)
        ? "View only here · changes allowed outside the widget"
        : "View only here · other actions outside the widget";
  return changes ? "Can read and change records" : "View only";
}

// This describes the invitation, not the recipient's other grants or sync state.
function widgetRows(
  paths: Props["paths"],
  inventory: CanvasListsRead["inventory"],
  lists: CanvasListsRead["lists"],
  included: Props["included"],
  collections: Props["collections"],
  access: ShareAccess,
) {
  const rows = new Map<string, { name: string; detail: string }>();
  if (!inventory) return [];
  const { cards, sources, unread, policy, listFolders } = inventory;
  const scope = { paths, versionId: null };
  const datasets = new Map(lists.map((list) => [list.datasetId, list]));
  const picks = new Map(included.map((list) => [list.datasetId, list.operationIds]));
  for (const card of cards) {
    const { reference } = card;
    if (isDecisionCard(card)) {
      rows.set(card.id, { name: "Comparison", detail: "Comparison left out" });
      continue;
    }
    if (!isKnownCard(card)) {
      rows.set(card.id, { name: "Unknown widget", detail: "Left out · needs a newer dohc" });
      continue;
    }
    if (isBrowserCard(card)) {
      rows.set(card.id, {
        name: new URL(card.browser.url).hostname,
        detail: "Web widget left out",
      });
      continue;
    }
    if (reference === "room") continue; // Room history travels even without a widget.
    const source = sources.get(reference);
    if (!source || !("path" in source) || unread.has(reference)) {
      rows.set(reference, {
        name: "Widget",
        detail: unread.has(reference) ? "Couldn’t check" : "Unavailable here too",
      });
      continue;
    }
    const { path } = source;
    const inside = visibleSharePath(scope, path) !== null;
    if (source.kind === "table") {
      if (source.recordId !== undefined) {
        rows.set(reference, { name: "Record", detail: "Record widget left out" });
        continue;
      }
      const { datasetId, tableId } = source;
      const key = datasetId + "/" + tableId;
      if (rows.has(key)) continue;
      const dataset = datasets.get(datasetId);
      if (isSharedWithMePath(path) || !dataset) {
        rows.set(key, {
          name: basenameOf(dirnameOf(path)),
          detail: isSharedWithMePath(path)
            ? "Another owner’s list · left out"
            : "Couldn’t check this list",
        });
        continue;
      }
      const table = dataset.tables.find((t) => t.tableId === tableId);
      const name =
        table && dataset.tables.length > 1 ? dataset.name + " · " + table.name : dataset.name;
      const selected = picks.get(datasetId);
      const operations = dataset.operations.filter(
        (op) => op.tableId === tableId && selected?.includes(op.operationId),
      );
      const detail = dataset.archived
        ? "Archived · unavailable"
        : !table
          ? "Table unavailable"
          : !selected
            ? "List left out"
            : tableAccess(operations, tableId);
      rows.set(key, { name, detail });
    } else if (source.kind === "app") {
      const detail = isSharedWithMePath(path)
        ? "Another owner’s app · left out"
        : inside
          ? "Source files may be shared · include the app separately"
          : "Include separately in Manage apps";
      rows.set(path, { name: basenameOf(path), detail });
    } else {
      const name = fileDisplayName(path);
      const list = sharedCollectionOf(collections, path);
      if (list !== null) {
        rows.set(path, {
          name: path === `${list}/${SHARED_COLLECTION_DEFINITION}` ? basenameOf(list) : name,
          detail:
            path === `${list}/${SHARED_COLLECTION_DEFINITION}`
              ? RECORDS[access]
              : `Comes with ${basenameOf(list)}`,
        });
        continue;
      }
      if (inside && (!policy || policy(path).visibility === "hidden")) {
        rows.set(path, { name: "File", detail: "Couldn’t confirm sharing" });
        continue;
      }
      const normalized = pathCollisionKey(path);
      const file = basenameOf(normalized);
      if (file === "collection.yaml" || file === "dataset.json") {
        rows.set(path, {
          name: basenameOf(dirnameOf(path)) || "List",
          detail: isSharedWithMePath(path) ? "Another owner’s list · left out" : "List left out",
        });
        continue;
      }
      if (!inside) continue; // Files outside this canvas lists it.
      let folder = dirnameOf(normalized);
      while (folder && !listFolders.has(folder)) folder = dirnameOf(folder);
      // Local files cannot prove delivery. The server also remembers former list folders.
      rows.set(path, {
        name,
        detail: folder ? "List folder left out" : "In this folder · shared if synced",
      });
    }
  }
  // Include selects reads across the list, even for tables with no placement.
  // Keep these rows in place when Include changes the grant.
  const extra = [];
  for (const dataset of lists) {
    const selected = picks.get(dataset.datasetId);
    const actions = shareableOperations(dataset);
    for (const table of dataset.tables) {
      if (rows.has(dataset.datasetId + "/" + table.tableId)) continue;
      const offered = actions.filter((op) => op.tableId === table.tableId);
      if (!offered.length) continue;
      const grants = offered.filter((op) => selected?.includes(op.operationId));
      const placement = unread.size ? "Placement unknown" : "No widget";
      const access = !grants.length
        ? "left out"
        : grants.some((op) => !op.readOnly)
          ? "changes allowed"
          : tableRead(grants, table.tableId)
            ? "read access"
            : "selected actions only";
      extra.push({
        name: dataset.name + " · " + table.name,
        detail: placement + " · " + access,
      });
    }
  }
  return [...extra, ...rows.values()];
}

const FIRST = 5;
export function CanvasInvitation({ paths, access, lists, included, collections }: Props) {
  const heading = useId();
  const [all, setAll] = useState(false);
  const rows = useMemo(
    () => widgetRows(paths, lists.inventory, lists.lists, included, collections, access),
    [paths, lists.inventory, lists.lists, included, collections, access],
  );
  return (
    <section
      aria-labelledby={heading}
      aria-busy={lists.pending}
      className="flex flex-col gap-2 rounded-lg bg-panel-2 px-3 py-2.5 text-[12px] leading-4 text-muted"
    >
      <SectionLabel as="h3" id={heading} className="m-0">
        What this invitation includes
      </SectionLabel>
      {lists.pending && !lists.inventory ? (
        <p className="m-0" role="status">
          Checking widgets…
        </p>
      ) : !lists.inventory ? (
        <p className="m-0">Widget preview unavailable.</p>
      ) : rows.length ? (
        <div>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {rows.slice(0, all ? undefined : FIRST).map(({ name, detail }, i) => (
              <li key={i} className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 wrap-anywhere font-medium text-ink">{name}</span>
                <span className="max-w-[65%] shrink-0 text-right">{detail}</span>
              </li>
            ))}
          </ul>
          {rows.length > FIRST ? (
            <button
              type="button"
              className="mt-1 text-ink underline underline-offset-2"
              aria-expanded={all}
              onClick={() => setAll(!all)}
            >
              {all ? "Show fewer" : `Show ${rows.length - FIRST} more`}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-col gap-1">
        <p className="m-0">
          <strong className="font-medium text-ink">Files</strong> ·{" "}
          {access === "edit"
            ? "Edit and view History"
            : access === "comment"
              ? "Read and comment"
              : "Read only"}
          . Every synced file in this canvas, now or later, placed or not. List folders stay out,
          past ones too, except records you include.
        </p>
        <p className="m-0">
          <strong className="font-medium text-ink">Room</strong> ·{" "}
          {access === "view" ? "Read" : "Read and post"}. The whole history, including quotes from
          work you leave out. It opens from its widget.
        </p>
        <p className="m-0">
          <strong className="font-medium text-ink">Layout</strong> ·{" "}
          {access === "edit"
            ? "They can move and resize the widgets open to them."
            : "Only you arrange it."}{" "}
          Web widgets, saved searches and filters stay out, by email or link. Older servers and
          existing copies may still show them. People see every record their access allows.
        </p>
        <p className="m-0">
          <strong className="font-medium text-ink">Apps</strong> · Left out until you include one in
          Manage apps, after inviting. Other shares stay the same.
        </p>
      </div>
    </section>
  );
}
