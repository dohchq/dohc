import {
  datasetColumnFields,
  type DatasetDescription,
  type DatasetOperation,
} from "@dohc/security-contract/dataset";

type Table = DatasetDescription["tables"][number];

// A selection is always relative to one approved create. Derive the preview and
// the maker's field IDs together, in List order, even after hiding and restoring a field.
export function formFields(
  table: Table | undefined,
  create: DatasetOperation | undefined,
  selection: readonly string[] | null,
) {
  const columns = table ? datasetColumnFields(table) : [];
  const allowed = columns.filter(
    (field) => field.type !== "vector" && create?.fieldIds.includes(field.fieldId),
  );
  const required = allowed.filter(
    (field) =>
      field.required &&
      !Object.hasOwn(field, "default") &&
      !(field.type === "text" && field.fieldId === table?.primaryKeyFieldId),
  );
  // Keep the one-field List shortcut. On wider lists every optional field starts private.
  const userFields = columns.filter((field) => field.fieldId !== table?.primaryKeyFieldId);
  const single = userFields.length === 1 ? userFields[0] : undefined;
  const shown = allowed.filter(
    (field) =>
      required.includes(field) ||
      (selection?.includes(field.fieldId) ?? (field === single && field.type !== "relation")),
  );
  return {
    allowed,
    required,
    unavailable: userFields.filter((field) => !allowed.includes(field)),
    fieldIds: shown.map((field) => field.fieldId),
    preview: shown.map((field) => ({
      fieldId: field.fieldId,
      name: field.name,
      type: field.type,
      required: required.includes(field),
      options: field.options,
      default: field.default,
      multiple: field.type === "multi-select" || field.relation?.many === true,
      omitWhenEmpty: Object.hasOwn(field, "default") || field.fieldId === table?.primaryKeyFieldId,
    })),
  };
}

export type PreviewField = ReturnType<typeof formFields>["preview"][number];

// Mirrors the generated form's readDraft for ordinary inputs. A preview never
// opens a file, looks up a related record, or calls the action.
export function previewValues(fields: readonly PreviewField[], form: FormData) {
  const values: Record<string, string | number | boolean | string[] | null> = {};
  for (const { fieldId, type, omitWhenEmpty } of fields) {
    if (type === "checkbox") values[fieldId] = form.has(fieldId);
    else if (type === "multi-select") values[fieldId] = form.getAll(fieldId).map(String);
    else {
      const value = form.get(fieldId);
      if (!value && omitWhenEmpty) continue;
      values[fieldId] = !value ? null : type === "number" ? Number(value) : String(value);
    }
  }
  return values;
}
