import { useId } from "react";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { workReferences } from "../../canvasLayout";
import type { ShareAccess } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { OperationPicker, shareableOperations } from "../CollectionPermissionsDialog";
import { RetryRow, SecondaryButton, SectionLabel } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { readLayout, resolveCards } from "./canvasStore";

export type Picked = Readonly<Record<string, readonly string[]>>;
export type CanvasListsRead = ReturnType<typeof useCanvasShareLists>;

/**
 * The lists of this home with a widget on the canvas, each a Data Collection.
 * Another owner's list, received under shared-with-me, can't come with it.
 */
const NO_LISTS: readonly DatasetDescription[] = [];

export function useCanvasShareLists(workspaceId: string, canvasId: string | null) {
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: `canvas-share-lists:${canvasId}`,
    manual: canvasId === null,
    load: async () => {
      const { layout } = await readLayout(workspaceId, canvasId!);
      const sources = await resolveCards(workspaceId, workReferences(layout.cards));
      const paths = new Map<string, string>();
      for (const source of sources.values())
        if (source.kind === "table" && !isSharedWithMePath(source.path))
          paths.set(source.datasetId, source.path);
      const read = await Promise.allSettled(
        [...paths].map(async ([datasetId, datasetPath]) => {
          const result = await bridge().dataset({ workspaceId, datasetPath, action: "describe" });
          if (result.kind !== "description" || result.dataset.datasetId !== datasetId)
            throw Error("This list moved.");
          return result.dataset as DatasetDescription;
        }),
      );
      return {
        lists: read.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : [])),
        missed: read.some((answer) => answer.status === "rejected"),
      };
    },
  });
  return {
    lists: query.value?.lists ?? NO_LISTS,
    missed: !!query.value?.missed || query.error !== null,
    retry: () => void query.retry(),
  };
}

/** The actions each list offers at this level: below Edit, only reads. */
export const offeredAt = (dataset: DatasetDescription, access: ShareAccess) =>
  shareableOperations(dataset).filter((operation) => access === "edit" || operation.readOnly);

/** What stays picked at `access`, leaving out any list with nothing left. */
export function pickedAt(
  lists: readonly DatasetDescription[],
  picked: Picked,
  access: ShareAccess,
) {
  const kept: Record<string, string[]> = {};
  for (const dataset of lists) {
    const offered = offeredAt(dataset, access).map((operation) => operation.operationId);
    const ids = (picked[dataset.datasetId] ?? []).filter((id) => offered.includes(id));
    if (ids.length) kept[dataset.datasetId] = ids;
  }
  return kept;
}

export function CanvasShareLists(props: {
  lists: readonly DatasetDescription[];
  missed: boolean;
  onRetry: () => void;
  access: ShareAccess;
  picked: Picked;
  disabled: boolean;
  onPick: (datasetId: string, operationIds: string[]) => void;
}) {
  const heading = useId();
  if (!props.lists.length && !props.missed) return null;
  return (
    <section aria-labelledby={heading} className="flex flex-col gap-2">
      <SectionLabel as="h3" id={heading} className="m-0">
        Lists on this canvas
      </SectionLabel>
      {props.missed ? (
        <RetryRow testId="canvas-share-lists-failed" onRetry={props.onRetry}>
          dohc could not read some lists on this canvas.
        </RetryRow>
      ) : null}
      {props.lists.map((dataset) => {
        const { datasetId, name } = dataset;
        const offered = offeredAt(dataset, props.access);
        const chosen = props.picked[datasetId] ?? [];
        const reads = offered.filter((operation) => operation.readOnly);
        return (
          <div
            key={datasetId}
            data-testid={`canvas-share-list-${datasetId}`}
            className="flex flex-col gap-2"
          >
            <div className="flex items-center gap-2 text-[13px]">
              <span className="min-w-0 flex-1 truncate text-ink">{name}</span>
              {chosen.length ? null : <span className="text-[12px] text-muted">Not shared</span>}
              <SecondaryButton
                size="compact"
                disabled={props.disabled || (!chosen.length && !reads.length)}
                aria-label={`${chosen.length ? "Leave out" : "Include"} ${name}`}
                onClick={() =>
                  props.onPick(datasetId, chosen.length ? [] : reads.map((op) => op.operationId))
                }
              >
                {chosen.length ? "Leave out" : "Include"}
              </SecondaryButton>
            </div>
            {chosen.length ? (
              <div className="pl-3">
                <OperationPicker
                  operations={offered}
                  selected={chosen}
                  disabled={props.disabled}
                  legend={`What they can do in ${name}`}
                  onChange={(ids) => props.onPick(datasetId, ids)}
                />
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

/** What the person gets with a canvas, said plainly. */
export function CanvasShareTerms() {
  return (
    <ul
      data-testid="canvas-share-terms"
      className="m-0 flex list-disc flex-col gap-1 pl-4 text-[12px] leading-4 text-muted"
    >
      <li>
        The person sees the Room's whole history, including messages that quote lists or files you
        don't include.
      </li>
      <li>
        The canvas layout comes along as it is, with each widget's saved search and filter text and
        each web widget's address.
      </li>
      <li>Lists come along only when you include them.</li>
    </ul>
  );
}
