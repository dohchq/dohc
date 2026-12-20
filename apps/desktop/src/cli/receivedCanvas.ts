import { lstat } from "node:fs/promises";
import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import type { LinksWorkResult, WorkReferenceView } from "@dohc/workspace-contracts/links";
import { inkPath, isCanvasFolder } from "../canvasFolder";
import { isWorkCard, sharedSource, workReferences } from "../canvasLayout";
import { readCanvasLayout } from "../workspaces/roomLayout";
import type { ShareViewInfo } from "../workspaces/shareViewInfo";
import { resolveWorkspaceFile } from "../workspaces/workspaceAssets";
import type { ReceivedFileReferenceScope } from "../workspaces/workspaceFileReferenceScopes";
import { workReferenceView } from "../workspaces/workReferenceViews";
import { CliCommandError } from "./socketAdmission";

interface ReceivedCanvasSession {
  rootPath: string;
  shareId: string;
  scope: ReceivedFileReferenceScope<unknown>;
  fetchInfo(shareId: string): Promise<ShareViewInfo>;
  describe(references: string[]): Promise<LinksWorkResult>;
  describeList(id: string): Promise<DatasetDescription>;
}

// A local projection can outlive access. Check the same recipient and grant
// the engine pulled, including its generation, before returning any results.
export async function readReceivedCanvas(session: ReceivedCanvasSession, requested?: string[]) {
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
    const info = await session.fetchInfo(shareId).catch(() => null);
    scope.assertCurrent();
    if (
      !info ||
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
  const lists = new Map<string, DatasetDescription>();
  const references = [...new Set(workReferences(cards))].filter(
    (ref) => !requested || requested.includes(ref),
  );
  const availableFile = async (path: string) => {
    if (
      !path.startsWith(folder + "/") ||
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
        if (!descriptions.has(datasetId))
          descriptions.set(datasetId, await session.describeList(datasetId).catch(() => null));
        const list = descriptions.get(datasetId);
        if (
          !list ||
          list.datasetId !== datasetId ||
          list.archived ||
          !list.tables.some((table) => table.tableId === tableId) ||
          !list.operations.some(
            (op) => op.tableId === source.tableId && op.kind === "read" && op.readOnly,
          )
        )
          continue;
        // A grant may cover more tables than the widgets in this request.
        const included = lists.get(datasetId) ?? { ...list, tables: [], operations: [] };
        if (!included.tables.some((table) => table.tableId === tableId)) {
          included.tables.push(...list.tables.filter((table) => table.tableId === tableId));
          included.operations.push(
            ...list.operations.filter(
              (op) => op.tableId === tableId && (op.readOnly || selector.access === "edit"),
            ),
          );
          lists.set(datasetId, included);
        }
      } else if (source?.kind !== "file" || !(await availableFile(source.path))) continue;
      visible.set(link.reference, link);
    }
  }
  const widgets = cards.flatMap((card) =>
    isWorkCard(card) && visible.has(card.reference)
      ? [{ id: card.id, bounds: card.bounds, reference: card.reference }]
      : [],
  );
  const drawing = inkPath(folder);
  const drawn = await availableFile(drawing);
  await check();
  return {
    lists,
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
