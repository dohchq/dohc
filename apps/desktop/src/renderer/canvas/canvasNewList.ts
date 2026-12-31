import {
  datasetBaseFolder,
  parseDatasetDefinition,
  type DatasetDefinition,
} from "@dohc/security-contract/dataset";
import {
  validateUserWritePath,
  workspaceDestinationError,
} from "@dohc/workspace-contracts/workspace-paths";
import { bridge } from "../bridge";
import { collectionsRefusalError } from "../../ipc/errorWords";
import {
  datasetDefinitionFromDrafts,
  listDefaults,
  type TransactionalFieldDraft,
} from "../collections/datasetDefinitionFromDrafts";
import { parseOptionsText } from "../collections/FieldForm";
import { reportInstallationFailure } from "../shell/installationNotices";
import { isCanvasFolder } from "./canvasLibrary";
import type { WorkspaceSession } from "../workspace/workspaceSession";
import type { CanvasContext, CanvasView, Source } from "./types";

export type ListKind = CanvasView["kind"];
export type TableSource = Extract<Source, { kind: "table" }>;

export type ListPlan = { kind: ListKind; definition: DatasetDefinition; field?: string };

// A newly requested name may not yet appear in the workspace listing.
const pending = new WeakMap<WorkspaceSession, Map<string, string>>();
export function listNames(ctx: CanvasContext, session: WorkspaceSession) {
  const names = pending.get(session) ?? new Map<string, string>();
  pending.set(session, names);
  function taken(folder: string) {
    const key = folder.toLowerCase();
    const matches = (path: string) => path.split("/", 1)[0]!.toLowerCase() === key;
    return (
      names.has(key) || ctx.folders.some(matches) || ctx.files.some((file) => matches(file.path))
    );
  }
  async function make(plan: ListPlan) {
    const { datasetId, name } = plan.definition;
    const key = name.toLowerCase();
    if (!names.has(key)) names.set(key, datasetId);
    try {
      return await createList(ctx.workspaceId, plan);
    } finally {
      if (names.get(key) === datasetId) names.delete(key);
    }
  }
  return { taken, make };
}

/**
 * A new list keeps its own named folder in the home, outside every canvas folder,
 * so any canvas can place it and removing a card never removes the records.
 */
export function planList(
  kind: ListKind,
  typed: string,
  taken: (folder: string) => boolean,
  platform: string,
  columns?: TransactionalFieldDraft[],
): ListPlan | { error: string } {
  const name = typed.trim();
  if (!name) return { error: "Name the list." };
  if (/[\\/]/.test(name)) return { error: "Remove slashes from the name." };
  if (name === "." || name === ".." || isCanvasFolder(name))
    return { error: "Choose another name." };
  for (const path of [
    name,
    `${name}/dataset.json`,
    `${name}/schema.sql`,
    `${name}/operations.js`,
  ]) {
    const error = workspaceDestinationError(path, platform);
    if (error) return { error };
    const checked = validateUserWritePath(path);
    if (!checked.ok || checked.normalized !== path) return { error: "Choose another name." };
  }
  if (taken(name)) return { error: `${name} already exists.` };
  const bytes = new TextEncoder().encode(name).byteLength;
  if (bytes > 128) return { error: `This name uses ${bytes} bytes. The limit is 128 bytes.` };
  const defaults = listDefaults[kind];
  const fields: TransactionalFieldDraft[] = [
    { name: defaults.first, type: "text", required: false, unique: false },
  ];
  if (kind === "board")
    fields.push({
      name: defaults.field,
      type: "select",
      required: false,
      unique: false,
      options: parseOptionsText(defaults.options),
    });
  if (kind === "calendar")
    fields.push({ name: defaults.field, type: "date", required: false, unique: false });
  const definition = datasetDefinitionFromDrafts({
    name,
    schemaPath: `${name}/schema.sql`,
    operationsPath: `${name}/operations.js`,
    fields: columns ?? fields,
  });
  try {
    parseDatasetDefinition(definition);
  } catch {
    return { error: "Choose another name." };
  }
  // Field 0 is the generated record id, then the fields above in order.
  const field = kind === "table" ? undefined : definition.tables[0]!.fields[2]!.fieldId;
  return { kind, definition, ...(field && { field }) };
}

/** Creates and approves the planned list through the one list creation operation. */
async function createList(workspaceId: string, plan: ListPlan) {
  const { definition, kind, field } = plan;
  const result = await bridge().dataset({ action: "create", workspaceId, definition });
  if (result.kind === "collections-refused") throw collectionsRefusalError(result.refusal);
  if (result.kind !== "approved" || result.revision.datasetId !== definition.datasetId)
    throw Error("dohc created a different list than requested.");
  const base = datasetBaseFolder(result.revision.definition);
  const source: TableSource = {
    kind: "table",
    path: base === "." ? "dataset.json" : `${base}/dataset.json`,
    datasetId: definition.datasetId,
    tableId: definition.tables[0]!.tableId,
    name: definition.tables[0]!.name,
    ...(kind !== "table" && { view: { kind, ...(field && { field }) } }),
  };
  return { source, revision: result.revision };
}

/** Leaving a home ends its work, and only the home shown now can still say so. */
export function reportLeftBehind(name: string, canvas: string) {
  reportInstallationFailure({
    message: `You left before ${name} was ready for ${canvas}. If it isn’t in that home’s Library, add it again there.`,
    serverUrl: null,
  });
}
