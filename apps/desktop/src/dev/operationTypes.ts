import {
  datasetColumnFields,
  type AppDatasetCapability,
  type DatasetColumnField,
  type DatasetDefinition,
  type DatasetOperation,
} from "@dohc/security-contract/dataset";
import { datasetFieldKey } from "@dohc/security-contract/dataset-call";
import { dohcDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { contractText, text, union, valueType } from "../workspaces/datasetTypes";

/** One of an app's Collections, with the rules it was approved with. */
export interface AppCollection {
  capability: Pick<AppDatasetCapability, "alias" | "createFields" | "fieldNames"> & {
    operations: ReadonlyArray<Pick<DatasetOperation, "operationId">>;
  };
  definition: DatasetDefinition;
  schemaSql: string;
  operationSource: string;
}

/** What fills in the app kit's `DatasetOperations`, so its hooks know what each operation takes and answers. */
export function operationTypes(collections: readonly AppCollection[]): string {
  return `// dohc-dev writes this from the app's Collections each time it builds the app.
export {};
declare module "dohc/app" {
  interface DatasetOperations {
${collections.map(collectionTypes).join("")}  }
}
`;
}

function collectionTypes(collection: AppCollection): string {
  const { capability, definition } = collection;
  const byDohc = dohcDatasetOperations(collection);
  const operations = capability.operations.map(({ operationId }) => {
    const operation = definition.operations.find((entry) => entry.operationId === operationId)!;
    const { input, output } = byDohc.has(operation.name)
      ? dohcTypes(definition, operation, capability)
      : {
          input: contractText(operation.contract?.input),
          output: contractText(operation.contract?.output),
        };
    return `      ${text(operation.name)}: {
        input: ${input};
        output: ${output};
      };
`;
  });
  return `    ${text(capability.alias ?? "")}: {
${operations.join("")}    };
`;
}

/** What the code dohc writes for an operation takes and answers. See `generateDatasetOperations`. */
function dohcTypes(
  definition: DatasetDefinition,
  operation: DatasetOperation,
  { createFields, fieldNames }: AppCollection["capability"],
): { input: string; output: string } {
  const table = definition.tables.find(({ tableId }) => tableId === operation.tableId)!;
  const form = createFields?.find(({ operationId }) => operationId === operation.operationId);
  const used = form?.fieldIds ?? operation.fieldIds;
  const fields = datasetColumnFields(table).filter(({ fieldId }) => used.includes(fieldId));
  const isKey = (field: DatasetColumnField) => field.sqlColumn === table.primaryKey;
  const id = datasetColumnFields(table).find(isKey)!.type === "number" ? "number" : "string";

  const name = (field: DatasetColumnField) => (fieldNames ? field.name : field.fieldId);
  const picked = (key: string, from: readonly DatasetColumnField[]) =>
    `${key}: ${union(from.map(name), "never")}`;
  const which = fieldNames ? "field" : "fieldId";
  const values = (key: typeof name, optional: (field: DatasetColumnField) => boolean) =>
    `{${fields
      .map(
        (field) =>
          `\n          ${text(key(field))}${optional(field) ? "?" : ""}: ${valueType(definition, field)};`,
      )
      .join("")}\n        }`;
  const answered = fieldNames ? datasetFieldKey : name;

  if (operation.kind === "read") {
    const cursor = `{ id: ${id}; value: unknown } | null`;
    const equal =
      fields
        .map((field) => `{ ${picked(which, [field])}; value: ${valueType(definition, field)} }`)
        .join(" | ") || "never";
    const sortable = fields.filter(
      ({ type, relation }) => !["attachment", "multi-select"].includes(type) && !relation?.many,
    );
    const dates = fields.filter(({ type }) => type === "date");
    return {
      input: `{
          limit?: number;
          after?: ${cursor};
          search?: string;
          filters?: Array<${equal}>;
          sort?: { ${picked(which, sortable)}; direction: "asc" | "desc" };
          range?: { ${picked(which, dates)}; start: string; end: string };
          group?: ${equal};
        }`,
      output: `{
          rows: Array<{ id: ${id}; version: number; values: ${values(answered, () => false)} }>;
          nextCursor: ${cursor};
        }`,
    };
  }
  const saved = `{ id: ${id}; version: number }`;
  if (operation.kind === "create")
    return {
      // dohc gives a record its text id, and SQLite fills in a default.
      input: `{ values: ${values(name, (field) => !field.required || field.default !== undefined || (isKey(field) && id === "string"))} }`,
      output: saved,
    };
  const one = `{ id: ${id}; expectedVersion: number`;
  if (operation.kind === "delete")
    return { input: `${one} }`, output: `{ id: ${id}; version: number; deleted: true }` };
  return {
    input: `${one}; values: ${values(name, () => true)} }`,
    output: `{ id: ${id}; version: number; priorValues: ${values(answered, () => true)} }`,
  };
}
