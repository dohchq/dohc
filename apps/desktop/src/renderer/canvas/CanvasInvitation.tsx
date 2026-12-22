import { useId, useMemo, useState } from "react";
import { visibleSharePath } from "@dohc/security-contract/share-selector";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { isBrowserCard, isKnownCard } from "../../canvasLayout";
import type { ShareAccess } from "../../ipc/bridgeContract";
import { basenameOf, dirnameOf } from "../path";
import { tableRead } from "../transactionalCollectionModel";
import { SectionLabel } from "../ui/controls";
import type { CanvasListsRead, includedLists } from "./CanvasShareLists";

type Props = {
  paths: readonly string[];
  access: ShareAccess;
  lists: CanvasListsRead;
  included: ReturnType<typeof includedLists>;
};

// This describes the invitation, not the recipient's other grants or sync state.
function widgetRows(
  paths: Props["paths"],
  inventory: CanvasListsRead["inventory"],
  lists: CanvasListsRead["lists"],
  included: Props["included"],
) {
  const rows = new Map<string, { name: string; detail: string }>();
  if (!inventory) return [];
  const { cards, sources, unread, policy, listFolders } = inventory;
  const scope = { paths, versionId: null };
  const datasets = new Map(lists.map((list) => [list.datasetId, list]));
  const picks = new Map(included.map((list) => [list.datasetId, list.operationIds]));
  for (const card of cards) {
    const { reference } = card;
    if (!isKnownCard(card)) {
      rows.set(card.id, { name: "Unknown widget", detail: "Needs a newer dohc" });
      continue;
    }
    if (isBrowserCard(card)) {
      rows.set(card.id, {
        name: new URL(card.browser.url).hostname,
        detail: "Address visible · page won’t open",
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
            : !tableRead(operations, tableId)
              ? "List included · this table needs read access to open"
              : operations.some((op) => !op.readOnly)
                ? "Can read and change records"
                : "View only";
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
      const file = basenameOf(path).toLowerCase();
      if (file === "collection.yaml" || file === "dataset.json") {
        rows.set(path, { name: basenameOf(dirnameOf(path)), detail: "List folder left out" });
        continue;
      }
      let folder = dirnameOf(path.toLowerCase());
      while (folder && !listFolders.has(folder)) folder = dirnameOf(folder);
      // Local files cannot prove delivery. The server also remembers former list folders.
      if (inside && (!policy || policy(path).visibility === "hidden")) {
        rows.set(path, { name: "File", detail: "Couldn’t confirm sharing" });
        continue;
      }
      rows.set(path, {
        name,
        detail: !inside
          ? "Outside this share"
          : folder
            ? "List folder left out"
            : "In this folder · shared if synced",
      });
    }
  }
  return [...rows.values()];
}

const FIRST = 5;
export function CanvasInvitation({ paths, access, lists, included }: Props) {
  const heading = useId();
  const [all, setAll] = useState(false);
  const rows = useMemo(
    () => widgetRows(paths, lists.inventory, lists.lists, included),
    [paths, lists.inventory, lists.lists, included],
  );
  return (
    <section
      aria-labelledby={heading}
      className="flex flex-col gap-2 rounded-lg bg-panel-2 px-3 py-2.5 text-[12px] leading-4 text-muted"
    >
      <SectionLabel as="h3" id={heading} className="m-0">
        What this invitation includes
      </SectionLabel>
      {lists.pending ? (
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
          . This includes synced files here, even those added later or never placed on the canvas.
          Current and former list folders stay out.
        </p>
        <p className="m-0">
          <strong className="font-medium text-ink">Room</strong> ·{" "}
          {access === "view" ? "Read" : "Read and post"}. They get the whole history, including
          quotes from work you leave out. The Room widget isn’t available on shared canvases on
          desktop yet.
        </p>
        <p className="m-0">
          <strong className="font-medium text-ink">Layout</strong> · You control the arrangement.
          They see web addresses, saved searches and filters even for widgets they can’t open.
          Filters don’t limit access to records.
        </p>
        <p className="m-0">
          Only selected lists are shared. After inviting, use Manage apps to include a built app.
          Other shares stay the same.
        </p>
      </div>
    </section>
  );
}
