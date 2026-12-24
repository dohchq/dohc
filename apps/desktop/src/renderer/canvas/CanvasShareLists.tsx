import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import {
  SHARED_COLLECTION_DEFINITION,
  sharedCollectionOf,
} from "@dohc/security-contract/share-selector";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { activityAffectsFiles } from "../../ipc/bridgeConstants";
import { isCanvasFolder } from "../../canvasFolder";
import { canvasFolder, workReferences } from "../../canvasLayout";
import type { ShareAccess } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { OperationPicker, shareableOperations } from "../CollectionPermissionsDialog";
import { RetryRow, SecondaryButton, SectionLabel } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { basenameOf, dirnameOf, isDatasetDescriptor } from "../path";
import {
  activityMovesSources,
  markerId,
  readLayout,
  readRoomWire,
  resolveCardsReporting,
} from "./canvasStore";
import { onlyFirstClick } from "./CanvasShareFiles";
import { outsideFiles, type OutsideFile } from "./outsideFiles";
import type { Source } from "./types";

/** A list the owner included, under the rules they saw when they picked. */
export type ListPick = {
  revision: number;
  revisionSha256: string;
  operationIds: readonly string[];
};
export type Picked = Readonly<Record<string, ListPick>>;
export type CanvasListsRead = ReturnType<typeof useCanvasShareLists>;

/** A Document Collection on the canvas, by its folder, with its records' names. */
export type DocumentList = {
  path: string;
  name: string;
  records: readonly string[];
  /** The list has automations, which a record someone changes can start. */
  automated?: true;
};

/**
 * The lists of this home with a widget on the canvas: Data Collections, and
 * Document Collections, whose records are the files directly in their folder.
 * Another owner's list, received under shared-with-me, can't come with it.
 * The Room's wire id follows the canvas's chats and layout while the sheet is open.
 */
const NO_LISTS: readonly DatasetDescription[] = [];
const NO_COLLECTIONS: readonly DocumentList[] = [];
const NO_OUTSIDE: readonly OutsideFile[] = [];
const NO_PATHS: readonly string[] = [];

// The folder whose list a file widget shows, when this home can share it.
function collectionFolderOf(source: Source): string | null {
  if (source.kind !== "file" || basenameOf(source.path) !== SHARED_COLLECTION_DEFINITION)
    return null;
  const folder = dirnameOf(source.path);
  return folder && !isCanvasFolder(folder) && !isSharedWithMePath(folder) ? folder : null;
}

export function useCanvasShareLists(workspaceId: string, canvasId: string | null) {
  const session = useWorkspaceSession();
  const query = useWorkspaceQuery(session, {
    key: `canvas-share-lists:${canvasId}`,
    manual: canvasId === null,
    load: async (signal) => {
      const { layout, hash } = await readLayout(workspaceId, canvasId!);
      signal.throwIfAborted();
      const { sources, missed, unread } = await resolveCardsReporting(workspaceId, [
        ...new Set(workReferences(layout.cards)),
      ]);
      signal.throwIfAborted();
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
      signal.throwIfAborted();
      // A file widget can show a file inside a list folder, which the relay leaves out, or one
      // outside the canvas, which the share doesn't reach.
      const folder = canvasFolder(canvasId!);
      const placed = new Set<string>();
      for (const source of sources.values()) {
        const list = collectionFolderOf(source);
        if (list) placed.add(list);
      }
      const checkFiles = [...sources.values()].some(
        (s) => s.kind === "file" && !isSharedWithMePath(s.path),
      );
      const listing = checkFiles
        ? await bridge()
            .listWorkspaceFiles({ workspaceId, allowCached: true })
            .catch(() => null)
        : undefined;
      const policy =
        listing?.visibility.status === "ready"
          ? prepareVisibilityPolicy(listing.visibility.rules)
          : undefined;
      const listFolders = new Set<string>();
      const prefix = folder.toLowerCase() + "/";
      for (const { path } of listing?.files ?? []) {
        if (!path.toLowerCase().startsWith(prefix)) continue;
        const normalized = pathCollisionKey(path);
        if (isDatasetDescriptor(normalized) || normalized.endsWith("/collection.yaml"))
          listFolders.add(dirnameOf(normalized));
      }
      const collections = policy
        ? documentLists(
            [...placed],
            (listing?.files ?? [])
              .map((file) => file.path)
              .filter((path) => policy(path).visibility !== "hidden"),
          )
        : [];
      const outside = outsideFiles(
        folder,
        sources.values(),
        (listing?.files ?? []).map((file) => file.path),
        policy,
      );
      const lists = read.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : []));
      // Sync can report activity during the share check without changing any widget.
      // Pin the layout, its resolved sources and the rules behind the offered actions.
      const signature = JSON.stringify([
        hash,
        [...sources],
        [...unread],
        lists.map((list) => [list.datasetId, list.revision, list.revisionSha256, !!list.archived]),
        listing?.visibility,
        [...listFolders].sort(),
        collections,
        outside,
      ]);
      return {
        inventory: { cards: layout.cards, sources, unread, policy, listFolders },
        signature,
        hash,
        lists,
        collections,
        outside,
        inside: [...sources.values()].flatMap((s) =>
          s.kind === "file" && s.path.startsWith(folder + "/") ? [s.path] : [],
        ),
        missed:
          missed || (checkFiles && !policy) || read.some((answer) => answer.status === "rejected"),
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
  const { retry: refresh } = query;
  // A retry clears the query error before it replaces the last inventory.
  const [failedRead, setFailedRead] = useState(false);
  const unavailable = query.error !== null || (query.pending && failedRead);
  const signature = unavailable ? undefined : query.value?.signature;
  const latest = useRef(signature);
  const refreshing = useRef<PromiseWithResolvers<void> | null>(null);
  const retry = useCallback(() => {
    refreshing.current ??= Promise.withResolvers<void>();
    void refresh();
  }, [refresh]);
  useLayoutEffect(() => {
    if (query.pending) return;
    setFailedRead(query.error !== null);
    latest.current = signature;
    refreshing.current?.resolve();
    refreshing.current = null;
  }, [query.pending, query.value, query.error, signature]);
  useLayoutEffect(
    () => () => {
      refreshing.current?.resolve();
      refreshing.current = null;
    },
    [refresh],
  );
  const sources = query.value?.inventory.sources;
  useEffect(() => {
    if (canvasId === null) return;
    return bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) return;
      const layoutChanged = !event.paths || event.paths.some((path) => markerId(path) === canvasId);
      if (event.chatChanged || layoutChanged) void reread();
      if (!activityAffectsFiles(event)) return;
      if (
        layoutChanged ||
        event.paths?.some((p) => isDatasetDescriptor(p) || p.endsWith("/collection.yaml")) ||
        activityMovesSources(event, sources ?? new Map(), bridge().platform)
      )
        retry();
    });
  }, [canvasId, reread, retry, sources, workspaceId]);
  return {
    inventory: unavailable ? undefined : query.value?.inventory,
    lists: query.value?.lists ?? NO_LISTS,
    collections: query.value?.collections ?? NO_COLLECTIONS,
    /** The files with a widget here that a share of the canvas doesn't reach. */
    outside: (unavailable ? undefined : query.value?.outside) ?? NO_OUTSIDE,
    /** The files with a widget here that are in the canvas's own folder. */
    inside: (unavailable ? undefined : query.value?.inside) ?? NO_PATHS,
    missed: !!query.value?.missed || unavailable,
    retry,
    /** The lists are being read, as again after a refusal. */
    pending: query.pending,
    /** The Room's wire id, null while it has none, undefined before the first read. */
    room: room.value?.wire,
    /** Changes with each read of the Room that answers. */
    roomRead: room.value,
    roomFailed: room.error !== null,
    retryRoom: (): void => void reread(),
    /** Reads the Room's wire id now. */
    readRoom: async () => {
      if (canvasId === null) return null;
      const wire = await readRoomWire(workspaceId, canvasId, query.value?.hash);
      if (refreshing.current) await refreshing.current.promise;
      if (
        refreshing.current ||
        latest.current !== signature ||
        (wire && room.value?.wire && room.value.wire !== wire)
      )
        throw new Error("The canvas changed. Check what’s included before sharing again.");
      return wire;
    },
  };
}

/** The lists in `folders` that `files` hold, each with the records a share would bring. */
export function documentLists(folders: readonly string[], files: readonly string[]) {
  const records = new Map<string, string[]>();
  const defined = new Set<string>();
  const automated = new Set<string>();
  for (const path of files) {
    if (basenameOf(path) === "automations.yaml") automated.add(dirnameOf(path));
    const folder = sharedCollectionOf(folders, path);
    if (folder === null) continue;
    if (basenameOf(path) === SHARED_COLLECTION_DEFINITION) defined.add(folder);
    else {
      const names = records.get(folder);
      if (names) names.push(fileDisplayName(path));
      else records.set(folder, [fileDisplayName(path)]);
    }
  }
  return folders
    .filter((path) => defined.has(path))
    .map((path): DocumentList => ({
      path,
      name: basenameOf(path),
      records: (records.get(path) ?? []).sort((a, b) => a.localeCompare(b)),
      ...(automated.has(path) ? { automated: true as const } : {}),
    }));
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

const RECORD_ACCESS: Record<ShareAccess, string> = {
  view: "They can read the records and their comments.",
  comment: "They can read the records and comment on them.",
  edit: "They can add, change and delete records, and see earlier versions.",
};
const FIRST_RECORDS = 5;

// What including this list sends, before it's sent: which files, and what stays.
function DocumentListReach({ list, access }: { list: DocumentList; access: ShareAccess }) {
  const [all, setAll] = useState(false);
  const { records } = list;
  const shown = all ? records : records.slice(0, FIRST_RECORDS);
  const more = records.length - FIRST_RECORDS;
  return (
    <div
      data-testid={`canvas-share-collection-reach-${list.path}`}
      className="flex flex-col gap-1 pl-3 text-[12px] leading-4 text-muted"
    >
      <p className="m-0 wrap-anywhere">
        {records.length === 0 ? (
          "No records yet. Any added later are shared."
        ) : (
          <>
            {records.length === 1 ? "1 record" : `${records.length} records`}, and any added later:{" "}
            <span className="text-ink">{shown.join(", ")}</span>
          </>
        )}{" "}
        {more > 0 ? (
          <button
            type="button"
            className="text-ink underline underline-offset-2"
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            {all ? "Show fewer" : `Show ${more} more`}
          </button>
        ) : null}
      </p>
      <p className="m-0">
        {RECORD_ACCESS[access]} Only you change its fields and views. Automations, images and other
        files in {list.name} stay private.
        {access === "edit" && list.automated
          ? " Records they change can run its automations."
          : null}
      </p>
    </div>
  );
}

export function CanvasShareLists(props: {
  lists: readonly DatasetDescription[];
  collections: readonly DocumentList[];
  /** The folders of the Document Collections the owner includes. */
  pickedFolders: readonly string[];
  onPickFolder: (path: string, include: boolean) => void;
  missed: boolean;
  onRetry: () => void;
  access: ShareAccess;
  picked: Picked;
  disabled: boolean;
  onPick: (dataset: DatasetDescription, operationIds: string[] | null) => void;
}) {
  const heading = useId();
  if (!props.lists.length && !props.collections.length && !props.missed) return null;
  const shown = pickedAt(props.lists, props.picked, props.access);
  return (
    <section aria-labelledby={heading} className="flex flex-col gap-2">
      <SectionLabel as="h3" id={heading} className="m-0">
        Lists on this canvas
      </SectionLabel>
      {props.missed ? (
        <RetryRow testId="canvas-share-lists-failed" onRetry={props.onRetry}>
          dohc couldn’t check all the widgets on this canvas.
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
            onClickCapture={onlyFirstClick}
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
                  operations={
                    dataset.tables.length > 1
                      ? offered.map((op) => {
                          const table = dataset.tables.find((t) => t.tableId === op.tableId);
                          return table ? { ...op, label: table.name + " · " + op.label } : op;
                        })
                      : offered
                  }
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
      {props.collections.map((list) => {
        const included = props.pickedFolders.includes(list.path);
        const label = included ? "Leave out" : "Include";
        return (
          <div
            key={list.path}
            data-testid={`canvas-share-collection-${list.path}`}
            onClickCapture={onlyFirstClick}
            className="flex flex-col gap-2"
          >
            <div className="flex items-center gap-2 text-[13px]">
              <span title={list.path} className="min-w-0 flex-1 truncate text-ink">
                {list.name}
              </span>
              {included ? null : <span className="text-[12px] text-muted">Not shared</span>}
              <SecondaryButton
                size="compact"
                disabled={props.disabled}
                aria-label={`${label} ${list.name}`}
                onClick={() => props.onPickFolder(list.path, !included)}
              >
                {label}
              </SecondaryButton>
            </div>
            {included ? <DocumentListReach list={list} access={props.access} /> : null}
          </div>
        );
      })}
    </section>
  );
}
