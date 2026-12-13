import { ArrowRight, Braces, ChevronRight, FileInput, ListPlus, Table2, X } from "lucide-react";
import type { AddressedDatasetDescription } from "@dohc/cli/dataset";
import { dialogPanel, Overlay } from "./Overlay";
import { dirnameOf } from "./path";
import { IconButton, SecondaryButton } from "./ui/controls";
import { isFormCreate } from "./transactionalCollectionModel";

export function NewAppDialog(props: {
  datasets: readonly AddressedDatasetDescription[];
  onMore?: () => void;
  onClose(): void;
  onNewList(): void;
  onExisting(datasetPath: string, tableId: string, datasetId: string): void;
  onBlank(): void;
}) {
  const lists = props.datasets.flatMap((dataset) => {
    const { datasetId, datasetPath, datasetAddressStatus } = dataset;
    if (
      !datasetPath ||
      dataset.archived ||
      (datasetAddressStatus && datasetAddressStatus !== "available")
    )
      return [];
    const writable = new Set(dataset.operations.filter(isFormCreate).map((op) => op.tableId));
    return dataset.tables
      .filter((table) => writable.has(table.tableId))
      .map((table) => ({
        datasetId,
        datasetPath,
        tableId: table.tableId,
        name: table.name,
      }));
  });
  return (
    <Overlay onClose={props.onClose} panelProps={dialogPanel("New app")}>
      <div className="dohc-elevated dohc-pop-in flex max-h-[85vh] w-[480px] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-line bg-panel">
        <header className="flex items-center gap-2 px-5 pt-4 pb-3">
          <h2 className="m-0 flex-1 text-base font-semibold text-ink">New app</h2>
          <IconButton aria-label="Close" onClick={props.onClose}>
            <X size={15} aria-hidden />
          </IconButton>
        </header>
        <div className="min-h-0 overflow-y-auto px-5 pb-4">
          <button
            type="button"
            onClick={props.onNewList}
            className="dohc-focus-row group flex w-full items-center gap-3 rounded-lg border border-line bg-bg p-4 text-left hover:border-accent hover:bg-hover"
          >
            <span className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="mb-2 flex items-center gap-2 text-accent" aria-hidden>
                <FileInput size={21} />
                <ArrowRight size={14} className="text-subtle" />
                <Table2 size={21} />
              </span>
              <span className="text-sm font-semibold text-ink">New list and form</span>
              <span className="text-[13px] leading-5 text-muted">
                Choose what to ask. Each response adds a row to your list.
              </span>
            </span>
            <ChevronRight
              size={16}
              aria-hidden
              className="shrink-0 text-muted group-hover:text-ink"
            />
          </button>
          {lists.length || props.onMore ? (
            <section aria-label="Make a form from an existing list" className="mt-4">
              <h3 className="m-0 mb-1 text-[12px] font-medium text-muted">
                Make a form from an existing list
              </h3>
              {lists.map((list) => (
                <button
                  key={list.tableId + list.datasetId}
                  type="button"
                  onClick={() => props.onExisting(list.datasetPath, list.tableId, list.datasetId)}
                  className="dohc-focus-row flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-hover"
                >
                  <ListPlus size={16} aria-hidden className="shrink-0 text-muted" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-[13px] font-medium text-ink">{list.name}</span>
                    {dirnameOf(list.datasetPath) !== list.name ? (
                      <span className="truncate text-[12px] text-muted">
                        {dirnameOf(list.datasetPath) || "Workspace folder"}
                      </span>
                    ) : null}
                  </span>
                  <ChevronRight size={14} aria-hidden className="shrink-0 text-muted" />
                </button>
              ))}
              {props.onMore ? (
                <SecondaryButton size="compact" onClick={props.onMore}>
                  Load more Collections
                </SecondaryButton>
              ) : null}
            </section>
          ) : null}
        </div>
        <div className="shrink-0 border-t border-line px-5 py-3">
          <button
            type="button"
            onClick={props.onBlank}
            className="dohc-focus-row flex w-full items-center gap-3 rounded-md p-2 text-left hover:bg-hover"
          >
            <Braces size={17} aria-hidden className="shrink-0 text-muted" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-[13px] font-medium text-ink">Blank app</span>
              <span className="text-[12px] text-muted">
                Edit the code yourself or ask your agent to build it.
              </span>
            </span>
            <ChevronRight size={14} aria-hidden className="shrink-0 text-muted" />
          </button>
        </div>
      </div>
    </Overlay>
  );
}
