import { useEffect, useId } from "react";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { workReferences } from "../../canvasLayout";
import type { ShareAccess } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { OperationPicker, shareableOperations } from "../CollectionPermissionsDialog";
import { RetryRow, SecondaryButton, SectionLabel } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { markerId, readLayout, readRoomWire, resolveCardsReporting } from "./canvasStore";

/** A list the owner included, under the rules they saw when they picked. */
export type ListPick = {
  revision: number;
  revisionSha256: string;
  operationIds: readonly string[];
};
export type Picked = Readonly<Record<string, ListPick>>;
export type CanvasListsRead = ReturnType<typeof useCanvasShareLists>;

/**
 * The lists of this home with a widget on the canvas, each a Data Collection.
 * Another owner's list, received under shared-with-me, can't come with it.
 * The Room's wire id follows the canvas's chats and layout while the sheet is open.
 */
const NO_LISTS: readonly DatasetDescription[] = [];

export function useCanvasShareLists(workspaceId: string, canvasId: string | null) {
  const session = useWorkspaceSession();
  const query = useWorkspaceQuery(session, {
    key: `canvas-share-lists:${canvasId}`,
    manual: canvasId === null,
    load: async () => {
      const { layout } = await readLayout(workspaceId, canvasId!);
      const { sources, missed } = await resolveCardsReporting(
        workspaceId,
        workReferences(layout.cards),
      );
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
        missed: missed || read.some((answer) => answer.status === "rejected"),
      };
    },
  });
  const room = useWorkspaceQuery(session, {
    key: `canvas-share-room:${canvasId}`,
    manual: canvasId === null,
    // A new object for each read that answers, even with the same wire id.
    load: async () => ({ wire: await readRoomWire(workspaceId, canvasId!) }),
  });
  const { retry: reread } = room;
  useEffect(() => {
    if (canvasId === null) return;
    return bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) return;
      if (
        event.chatChanged ||
        !event.paths ||
        event.paths.some((path) => markerId(path) === canvasId)
      )
        void reread();
    });
  }, [canvasId, reread, workspaceId]);
  return {
    lists: query.value?.lists ?? NO_LISTS,
    missed: !!query.value?.missed || query.error !== null,
    retry: (): void => void query.retry(),
    /** The lists are being read, as again after a refusal. */
    pending: query.pending,
    /** The Room's wire id, null while it has none, undefined before the first read. */
    room: room.value?.wire,
    /** Changes with each read of the Room that answers. */
    roomRead: room.value,
    roomFailed: room.error !== null,
    retryRoom: (): void => void reread(),
    /** Reads the Room's wire id now. */
    readRoom: () =>
      canvasId === null ? Promise.resolve(null) : readRoomWire(workspaceId, canvasId),
  };
}

/** The actions each list offers at this level: below Edit, only reads. */
export const offeredAt = (dataset: DatasetDescription, access: ShareAccess) =>
  shareableOperations(dataset).filter((operation) => access === "edit" || operation.readOnly);

const sameRules = (dataset: DatasetDescription, pick: ListPick | undefined): pick is ListPick =>
  pick !== undefined &&
  pick.revision === dataset.revision &&
  pick.revisionSha256 === dataset.revisionSha256;

/**
 * What stays picked at `access`: only lists on the canvas whose rules are the
 * ones the owner saw, each with only the actions this level offers. A list
 * whose picked actions this level drops goes back to Not shared.
 */
export function pickedAt(
  lists: readonly DatasetDescription[],
  picked: Picked,
  access: ShareAccess,
): Picked {
  const kept: Record<string, ListPick> = {};
  for (const dataset of lists) {
    const pick = picked[dataset.datasetId];
    if (!sameRules(dataset, pick)) continue;
    const offered = offeredAt(dataset, access).map((operation) => operation.operationId);
    const operationIds = pick.operationIds.filter((id) => offered.includes(id));
    if (offered.length && (operationIds.length || !pick.operationIds.length))
      kept[dataset.datasetId] = { ...pick, operationIds };
  }
  return kept;
}

/** The lists a share carries, each under the rules the owner saw. */
export function includedLists(
  lists: readonly DatasetDescription[],
  picked: Picked,
  access: ShareAccess,
) {
  return Object.entries(pickedAt(lists, picked, access)).flatMap(([datasetId, pick]) =>
    pick.operationIds.length
      ? [
          {
            datasetId,
            operationIds: [...pick.operationIds],
            revision: pick.revision,
            revisionSha256: pick.revisionSha256,
          },
        ]
      : [],
  );
}

/** Why a list offers nothing at this level, said in one line. */
function nothingOffered(dataset: DatasetDescription) {
  return shareableOperations(dataset).length
    ? "Its actions change records, so it can come only at Can edit."
    : "It has no actions you can share.";
}

export function CanvasShareLists(props: {
  lists: readonly DatasetDescription[];
  missed: boolean;
  onRetry: () => void;
  access: ShareAccess;
  picked: Picked;
  disabled: boolean;
  onPick: (dataset: DatasetDescription, operationIds: string[] | null) => void;
}) {
  const heading = useId();
  if (!props.lists.length && !props.missed) return null;
  const shown = pickedAt(props.lists, props.picked, props.access);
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
        const pick = shown[datasetId];
        const chosen = pick?.operationIds ?? [];
        const reads = offered.filter((operation) => operation.readOnly);
        const label = chosen.length ? "Leave out" : pick ? "Cancel" : "Include";
        return (
          <div
            key={datasetId}
            data-testid={`canvas-share-list-${datasetId}`}
            className="flex flex-col gap-2"
          >
            <div className="flex items-center gap-2 text-[13px]">
              <span className="min-w-0 flex-1 truncate text-ink">{name}</span>
              {chosen.length ? null : <span className="text-[12px] text-muted">Not shared</span>}
              {offered.length ? (
                <SecondaryButton
                  size="compact"
                  disabled={props.disabled}
                  aria-label={`${pick && !chosen.length ? "Cancel including" : label} ${name}`}
                  onClick={() =>
                    props.onPick(dataset, pick ? null : reads.map((op) => op.operationId))
                  }
                >
                  {label}
                </SecondaryButton>
              ) : null}
            </div>
            {offered.length ? null : (
              <p className="m-0 text-[12px] leading-4 text-muted">{nothingOffered(dataset)}</p>
            )}
            {pick ? (
              <div className="pl-3">
                <OperationPicker
                  operations={offered}
                  selected={chosen}
                  disabled={props.disabled}
                  legend={`What they can do in ${name}`}
                  onChange={(ids) => props.onPick(dataset, ids)}
                />
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

/** What the person you invite gets with a canvas, said plainly. */
export function CanvasShareTerms() {
  return (
    <div data-testid="canvas-share-terms" className="flex flex-col gap-1">
      <p className="m-0 text-[12px] leading-4 text-muted">When you invite someone by email:</p>
      <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-[12px] leading-4 text-muted">
        <li>
          The person sees the Room's whole history, including messages that quote lists or files you
          don't include.
        </li>
        <li>
          The canvas layout comes along as it is, with each widget's saved search and filter text
          and each web widget's address.
        </li>
        <li>Lists come along only when you include them.</li>
        <li>
          To include a built app after inviting someone, open their access menu and choose Manage
          apps.
        </li>
      </ul>
    </div>
  );
}
