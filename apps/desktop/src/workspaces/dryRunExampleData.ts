import type { JsonValue } from "@dohc/app-backend-runtime";
import type { AppFrontendDiagnostic } from "@dohc/cli/app-publication";
import {
  datasetColumnFields,
  type DatasetOperation,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import type { CollectionSchema } from "@dohc/workspace-contracts/collection";
import { hasGeneratedDatasetSources } from "@dohc/app-backend-runtime/dataset-host";

const EXAMPLE_ROWS = [0, 1, 2];

/** A made-up value for example row `index`, or undefined when dohc cannot make one up. */
function exampleValue(
  field: { name: string; type: string; options?: readonly string[] },
  index: number,
  primaryKey = false,
): unknown {
  const n = index + 1;
  const option = field.options?.length ? field.options[index % field.options.length] : undefined;
  const values: Record<string, unknown> = {
    text: `Example ${field.name} ${n}`,
    number: primaryKey ? n : n * 10,
    checkbox: index % 2 === 0,
    date: `2026-01-0${n}`,
    url: `https://example.invalid/${n}`,
    select: option,
    "multi-select": option === undefined ? undefined : [option],
  };
  return Object.hasOwn(values, field.type) ? values[field.type] : undefined;
}

export function exampleDataSkipped(detail: string): AppFrontendDiagnostic {
  return {
    code: "example_data_skipped",
    severity: "warning",
    detail,
    remedy: "Add the rows this app needs with seed steps instead.",
  };
}

/**
 * For each table, its generated create action and three inputs for it, or why it gets no example rows.
 * Each row's request id is fixed, so a generated text key comes out the same every time.
 */
export function datasetExamples(
  resolved: { revision: DatasetRevision; schemaSql: string },
  canRun: (operation: DatasetOperation) => boolean,
): Array<{ operation: DatasetOperation; rows: Array<{ id: string; input: JsonValue }> } | string> {
  const { definition } = resolved.revision;
  if (!hasGeneratedDatasetSources(resolved.revision, resolved.schemaSql))
    return [`Collection "${definition.name}" uses custom actions, so it gets no example rows.`];
  return definition.tables.map((table) => {
    const operation = definition.operations.find(
      (entry) => entry.tableId === table.tableId && entry.kind === "create" && canRun(entry),
    );
    if (!operation) return `Table "${table.name}" has no add action to run.`;
    const columns = datasetColumnFields(table);
    const blocked = columns.find(
      (field) =>
        field.required &&
        !field.generated &&
        !Object.hasOwn(field, "default") &&
        exampleValue(field, 0) === undefined,
    );
    if (blocked) return `Field "${blocked.name}" in table "${table.name}" needs a real value.`;
    const written = columns.filter((field) => operation.fieldIds.includes(field.fieldId));
    return {
      operation,
      rows: EXAMPLE_ROWS.map((index) => ({
        id: `example-${table.tableId}-${index + 1}`,
        input: {
          values: Object.fromEntries(
            written.flatMap((field) => {
              const value = exampleValue(field, index, field.sqlColumn === table.primaryKey);
              return value === undefined ? [] : [[field.fieldId, value]];
            }),
          ),
        } as JsonValue,
      })),
    };
  });
}

/** Three records for a document Collection, filling only the fields the app reads or requires. */
export function documentExamples(
  schema: CollectionSchema,
  { readFields, requiredFields }: { readFields: string[]; requiredFields: string[] },
): Array<Record<string, unknown>> | string {
  const blocked = requiredFields.find((name) => {
    const field = schema.fields.find((entry) => entry.name === name);
    return !field || exampleValue(field, 0) === undefined;
  });
  if (blocked !== undefined) return `Field "${blocked}" needs a real value.`;
  return EXAMPLE_ROWS.map((index) =>
    Object.fromEntries(
      schema.fields.flatMap((field) => {
        if (!readFields.includes(field.name) && !requiredFields.includes(field.name)) return [];
        const value = exampleValue(field, index);
        return value === undefined ? [] : [[field.name, value]];
      }),
    ),
  );
}
