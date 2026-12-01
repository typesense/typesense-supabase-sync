/** Runs SQL against a project database and returns the result rows of the last statement. */
export type SqlExecutor = <T = Record<string, unknown>>(sql: string) => Promise<T[]>;

/** Quotes a value as a SQL string literal (standard_conforming_strings is on in Postgres 9.1+). */
export function literal(value: string | null | undefined): string {
  if (value === null || value === undefined) return 'null';
  return `'${value.replaceAll("'", "''")}'`;
}

export function textArray(values: readonly string[] | null | undefined): string {
  if (!values) return 'null::text[]';
  return `array[${values.map(literal).join(', ')}]::text[]`;
}

/** Quotes an identifier. */
export function ident(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Normalizes `table` or `schema.table` into a quoted, schema-qualified name. */
export function qualifiedTable(table: string): string {
  const [schema, name] = table.includes('.') ? table.split('.', 2) : ['public', table];
  return `${ident(schema ?? 'public')}.${ident(name ?? '')}`;
}
