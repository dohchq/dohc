/**
 * Whether a Data field can sort or group a read: the generated read (datasetOperations.ts) refuses attachments,
 * multi-select fields and many-record relations, and lists no vector. A relation whose reach a caller cannot see
 * might hold many records, so it is not offered either.
 */
export const supportsDatasetSort = (field: {
  readonly type: string;
  readonly relation?: { readonly many: boolean } | undefined;
}): boolean =>
  field.type !== "attachment" &&
  field.type !== "multi-select" &&
  field.type !== "vector" &&
  (field.type !== "relation" || field.relation?.many === false);
