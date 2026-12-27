const normalize = (sql: string) => sql.trim().replace(/;$/u, "").replace(/\s+/gu, " ");

export function matchesSchemaSql(actual: unknown, expected: string): boolean {
  return typeof actual === "string" && normalize(actual) === normalize(expected);
}

/** Compare all objects selected by the caller, in sqlite_schema name order. */
export function matchesSchema(
  objects: readonly Record<string, unknown>[],
  schema: Readonly<Record<string, string>>,
): boolean {
  const names = Object.keys(schema).sort();
  return (
    objects.length === names.length &&
    objects.every((row, index) => {
      const name = names[index]!;
      return row.name === name && matchesSchemaSql(row.sql, schema[name]!);
    })
  );
}
