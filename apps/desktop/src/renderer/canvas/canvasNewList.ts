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
  type TransactionalFieldDraft,
} from "../collections/datasetDefinitionFromDrafts";
import { parseOptionsText } from "../collections/FieldForm";
import { isCanvasFolder } from "./canvasLibrary";
import type { CanvasView, Source } from "./types";

export type ListKind = CanvasView["kind"];
export type ListDraft = { name: string; first: string; field: string; options: string };
type TableSource = Extract<Source, { kind: "table" }>;

/** The least a fresh list needs to work in each view: a board groups by a choice, a calendar by a date. */
export const listDefaults: Record<ListKind, Omit<ListDraft, "name">> = {
  table: { first: "Name", field: "", options: "" },
  board: { first: "Name", field: "Status", options: "To do, Doing, Done" },
  calendar: { first: "Name", field: "Date", options: "" },
};

export type ListPlan = { kind: ListKind; definition: DatasetDefinition; field?: string };

/**
 * A new list keeps its own named folder in the home, outside every canvas folder,
 * so any canvas can place it and removing a card never removes the records.
 */
export function planList(
  kind: ListKind,
  draft: ListDraft,
  taken: (folder: string) => boolean,
  platform: string,
): ListPlan | { error: string } {
  const name = draft.name.trim();
  if (!name) return { error: "Name the list." };
  if (name === "." || name === ".." || /[\\/]/.test(name))
    return { error: "Use a name without slashes." };
  if (isCanvasFolder(name)) return { error: "Choose another name." };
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
  if (taken(name)) return { error: `${name} is already in this home. Choose another name.` };
  const fields: TransactionalFieldDraft[] = [
    { name: draft.first.trim(), type: "text", required: false, unique: false },
  ];
  if (kind === "board")
    fields.push({
      name: draft.field.trim(),
      type: "select",
      required: false,
      unique: false,
      options: parseOptionsText(draft.options),
    });
  if (kind === "calendar")
    fields.push({ name: draft.field.trim(), type: "date", required: false, unique: false });
  const names = fields.map((f) => f.name.toLowerCase());
  if (names.some((n) => !n)) return { error: "Name each field." };
  if (new Set(names).size < names.length) return { error: "Give each field its own name." };
  if (names.includes("record id")) return { error: "Record ID is reserved. Choose another name." };
  const options = fields[1]?.options ?? [];
  if (kind === "board" && !options.length) return { error: "Add at least one column." };
  if (options.length > 100)
    return { error: `Use up to 100 columns. You entered ${options.length}.` };
  const encoder = new TextEncoder();
  for (const [label, values, limit] of [
    ["name", [name, ...fields.map((f) => f.name)], 128],
    ["column", options, 200],
  ] as const) {
    for (const value of values) {
      const bytes = encoder.encode(value).byteLength;
      if (bytes > limit)
        return {
          error: `This ${label} uses ${bytes} bytes. Shorten it to ${limit} bytes or less.`,
        };
    }
  }
  const definition = datasetDefinitionFromDrafts({
    name,
    schemaPath: `${name}/schema.sql`,
    operationsPath: `${name}/operations.js`,
    fields,
  });
  try {
    parseDatasetDefinition(definition);
  } catch {
    return { error: "Shorten the names or columns, or remove unusual characters." };
  }
  // Field 0 is the generated record id, then the fields above in order.
  const field = kind === "table" ? undefined : definition.tables[0]!.fields[2]!.fieldId;
  return { kind, definition, ...(field && { field }) };
}

/** Creates and approves exactly the fields the person saw, through the one list creation operation. */
export async function createList(workspaceId: string, plan: ListPlan): Promise<TableSource> {
  const { definition, kind, field } = plan;
  const result = await bridge().dataset({ action: "create", workspaceId, definition });
  if (result.kind === "collections-refused") throw collectionsRefusalError(result.refusal);
  if (result.kind !== "approved" || result.revision.datasetId !== definition.datasetId)
    throw Error("dohc created a different list than requested.");
  const base = datasetBaseFolder(result.revision.definition);
  return {
    kind: "table",
    path: base === "." ? "dataset.json" : `${base}/dataset.json`,
    datasetId: definition.datasetId,
    tableId: definition.tables[0]!.tableId,
    ...(kind !== "table" && { view: { kind, ...(field && { field }) } }),
  };
}
