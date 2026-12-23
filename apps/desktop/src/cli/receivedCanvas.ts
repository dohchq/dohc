import { lstat } from "node:fs/promises";
import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import { sharedCollectionOf } from "@dohc/security-contract/share-selector";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import type { LinksWorkResult, WorkReferenceView } from "@dohc/workspace-contracts/links";
import {
  RelayApiVersionError,
  RelayUnauthorizedError,
  ShareUnavailableError,
} from "@dohc/workspace-contracts/relay";
import { inkPath, isCanvasFolder } from "../canvasFolder";
import { isWorkCard, sharedSource, workReferences } from "../canvasLayout";
import { SERVER_SESSION_ENDED } from "../workspaces/relayShareResponses";
import { readCanvasLayout } from "../workspaces/roomLayout";
import type { ShareViewInfo } from "../workspaces/shareViewInfo";
import { resolveWorkspaceFile } from "../workspaces/workspaceAssets";
import type { ReceivedFileReferenceScope } from "../workspaces/workspaceFileReferenceScopes";
import { workReferenceView } from "../workspaces/workReferenceViews";
import { receivedRevision } from "./canvas";
import { CliCommandError } from "./socketAdmission";

interface ReceivedCanvasSession {
  rootPath: string;
  shareId: string;
  scope: ReceivedFileReferenceScope<unknown>;
  fetchInfo(shareId: string): Promise<ShareViewInfo>;
  describe(references: string[]): Promise<LinksWorkResult>;
  describeList(id: string): Promise<DatasetDescription>;
}

// Restrict a live description to the tables on these widgets. A relation
// can name a field only if this description includes its target.
export function projectCanvasList(
  list: DatasetDescription,
  tableIds: ReadonlySet<string>,
  allowEdits: boolean,
): DatasetDescription {
  const operations = list.operations.filter(
    (op) => tableIds.has(op.tableId) && (allowEdits || op.readOnly),
  );
  const fields = new Set(operations.flatMap((op) => op.fieldIds));
  const tables = list.tables
    .filter((table) => operations.some((op) => op.tableId === table.tableId))
    .map((table) => {
      const projected = {
        ...table,
        fields: table.fields
          .filter((field) => field.type === "button" || fields.has(field.fieldId))
          .map((field) => {
            if (field.type === "button" || !field.relation || fields.has(field.relation.fieldId))
              return field;
            const { relation: _, ...column } = field;
            return column;
          }),
      };
      if (projected.primaryKeyFieldId && !fields.has(projected.primaryKeyFieldId))
        delete projected.primaryKeyFieldId;
      return projected;
    });
  return {
    ...list,
    tables,
    operations: operations.map((op) => {
      const visible = { ...op };
      if (visible.rowFilter && !fields.has(visible.rowFilter.fieldId)) delete visible.rowFilter;
      if (visible.rowStamp && !fields.has(visible.rowStamp.fieldId)) delete visible.rowStamp;
      return visible;
    }),
  };
}

const statusOf = (error: unknown) =>
  error instanceof Error && "status" in error && typeof error.status === "number"
    ? error.status
    : null;

// The server's answer that this account can't have what it asked for. An
// archived list answers 409. Any other failure, such as a lost connection or a
// busy server, says nothing about access.
const refused = (error: unknown) =>
  error instanceof ShareUnavailableError || [403, 404, 409, 410].includes(statusOf(error) ?? 0);

// Why the server didn't confirm something. Nothing is returned either way.
function unchecked(error: unknown, words: string): Error {
  if (error instanceof RelayUnauthorizedError) return new CliCommandError(SERVER_SESSION_ENDED);
  if (error instanceof RelayApiVersionError) return new CliCommandError(error.message);
  // The caller stopped waiting.
  if (error instanceof Error && error.name === "AbortError") return error;
  const status = statusOf(error);
  if (status !== null && (status === 429 || status >= 500))
    return new CliCommandError(`${words} The server is busy. Wait a moment, then try again.`);
  if (error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError"))
    return new CliCommandError(`${words} Check your connection, then try again.`);
  return new CliCommandError(`${words} Try again. If it keeps failing, update dohc.`);
}

// A local projection can outlive access. Check the same recipient and grant
// the engine pulled, including its generation, before returning any results.
// `onlyList` leaves the canvas's other lists unread.
export async function readReceivedCanvas(
  session: ReceivedCanvasSession,
  requested?: string[],
  onlyList?: string,
) {
  const { scope, shareId, rootPath } = session;
  const { selector, pin } = scope;
  const folder = selector.paths[0];
  const unavailable = () => new CliCommandError("Refresh the shared canvas and check your access.");
  if (
    scope.pathPrefix ||
    selector.wholeWorkspace ||
    selector.versionId !== null ||
    selector.paths.length !== 1 ||
    !folder ||
    !isCanvasFolder(folder)
  )
    throw unavailable();
  const check = async () => {
    scope.assertCurrent();
    const info = await session.fetchInfo(shareId).catch((error: unknown) => {
      scope.assertCurrent();
      throw refused(error)
        ? unavailable()
        : unchecked(error, "dohc could not check this shared canvas with the server.");
    });
    scope.assertCurrent();
    if (
      info.shareId !== shareId ||
      info.receivedIdentity?.grantId !== pin.grantId ||
      info.receivedIdentity.generation !== pin.generation ||
      info.receivedIdentity.receivedSource !== pin.receivedSource ||
      info.selector?.access !== selector.access ||
      info.selector.versionId !== null ||
      info.selector.paths.length !== 1 ||
      info.selector.paths[0] !== folder
    )
      throw unavailable();
  };
  await check();
  const record = await readCanvasLayout(rootPath, folder).catch(() => null);
  if (!record || record.layout.deleted) throw unavailable();
  const { title, cards } = record.layout;
  const visible = new Map<string, WorkReferenceView>();
  const descriptions = new Map<string, DatasetDescription | null>();
  const included = new Map<string, Set<string>>();
  const references = [...new Set(workReferences(cards))].filter(
    (ref) => !requested || requested.includes(ref),
  );
  const availableFile = async (path: string) => {
    if (
      (!path.startsWith(folder + "/") &&
        sharedCollectionOf(selector.collectionFolders ?? [], path) === null) ||
      classifyEngineFilePathForRead(path, process.platform).kind !== "tracked"
    )
      return false;
    const file = await resolveWorkspaceFile(rootPath, path, "read").catch(() => null);
    return (
      file?.resolvedPath === path && (await lstat(file.realTarget).catch(() => null))?.isFile()
    );
  };
  for (let i = 0; i < references.length; i += 64) {
    const { links } = await session.describe(references.slice(i, i + 64));
    for (const link of links) {
      const source = sharedSource(link.open);
      if (source?.kind === "list") {
        // A previously pulled reference can remain after the owner removes
        // the list grant. Only a live description can authorize this table.
        const { datasetId, tableId } = source;
        if (onlyList !== undefined && datasetId !== onlyList) continue;
        if (!descriptions.has(datasetId))
          descriptions.set(
            datasetId,
            await session.describeList(datasetId).catch((error: unknown) => {
              if (refused(error)) return null;
              scope.assertCurrent();
              throw unchecked(error, "dohc could not load a list on this canvas.");
            }),
          );
        const list = descriptions.get(datasetId);
        if (
          !list ||
          list.archived ||
          !list.tables.some((table) => table.tableId === tableId) ||
          !list.operations.some(
            (op) => op.tableId === source.tableId && op.kind === "read" && op.readOnly,
          )
        )
          continue;
        // A grant may cover more tables than the widgets in this request.
        const tables = included.get(datasetId) ?? new Set<string>();
        included.set(datasetId, tables.add(tableId));
      } else if (source?.kind !== "file" || !(await availableFile(source.path))) continue;
      visible.set(link.reference, link);
    }
  }
  const lists = new Map<string, DatasetDescription>();
  for (const [id, tables] of included)
    lists.set(id, projectCanvasList(descriptions.get(id)!, tables, selector.access === "edit"));
  const widgets = cards.flatMap((card) =>
    isWorkCard(card) && visible.has(card.reference)
      ? [
          {
            id: card.id,
            bounds: card.bounds,
            reference: card.reference,
            ...(selector.access === "edit" ? { revision: receivedRevision(card.bounds) } : {}),
          },
        ]
      : [],
  );
  const drawing = inkPath(folder);
  const drawn = await availableFile(drawing);
  await check();
  return {
    lists,
    // What the share covers: the canvas folder and the lists it includes.
    selector,
    grant: { grantId: pin.grantId, generation: pin.generation, access: selector.access },
    canvas: {
      title,
      folder,
      widgets,
      references: widgets.map((widget) => widget.reference),
      ...(drawn ? { drawing } : {}),
    },
    links: (requested ?? references).map((ref) => visible.get(ref) ?? workReferenceView(ref, null)),
  };
}
