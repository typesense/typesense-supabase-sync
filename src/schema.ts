import type { CollectionSchema, TypesenseField } from './edge-function/typesense.ts';
import { literal, qualifiedTable, type SqlExecutor } from './sql.ts';

export interface ColumnInfo {
  name: string;
  /** pg_type.typname, e.g. int4, timestamptz, _text */
  type: string;
  /** typcategory, e.g. S for strings, E for enums, A for arrays */
  category: string;
  elementType: string | null;
  elementCategory: string | null;
  notNull: boolean;
  primaryKey: boolean;
}

export async function introspectTable(sql: SqlExecutor, table: string): Promise<ColumnInfo[]> {
  const regclass = `${literal(qualifiedTable(table))}::regclass`;
  const rows = await sql<{
    name: string;
    type: string;
    category: string;
    element_type: string | null;
    element_category: string | null;
    not_null: boolean;
    primary_key: boolean;
  }>(`
    select
      a.attname as name,
      t.typname as type,
      t.typcategory as category,
      et.typname as element_type,
      et.typcategory as element_category,
      a.attnotnull as not_null,
      coalesce(a.attnum = any ((pk.indkey::int2[])[0:pk.indnkeyatts-1]), false) as primary_key
    from pg_attribute a
    join pg_type t on t.oid = a.atttypid
    left join pg_type et on et.oid = t.typelem and t.typcategory = 'A'
    left join pg_index pk on pk.indrelid = a.attrelid and pk.indisprimary
    where a.attrelid = ${regclass} and a.attnum > 0 and not a.attisdropped
    order by a.attnum
  `);
  return rows.map((row) => ({
    name: row.name,
    type: row.type,
    category: row.category,
    elementType: row.element_type,
    elementCategory: row.element_category,
    notNull: row.not_null,
    primaryKey: row.primary_key,
  }));
}

/** The single-column primary key, used as the Typesense document id. */
export function detectIdColumn(columns: ColumnInfo[]): string | undefined {
  const keys = columns.filter((column) => column.primaryKey);
  return keys.length === 1 ? keys[0]?.name : undefined;
}

const SCALAR_TYPES: Record<string, string> = {
  int2: 'int32',
  int4: 'int32',
  int8: 'int64',
  float4: 'float',
  float8: 'float',
  numeric: 'float',
  bool: 'bool',
  // Dates become Unix seconds so they can be sorted and filtered by range.
  date: 'int64',
  timestamp: 'int64',
  timestamptz: 'int64',
  uuid: 'string',
  // A single JSON column can mix objects, arrays and primitives. Only an
  // explicitly provided schema can promise a stable nested object shape.
  json: 'string',
  jsonb: 'string',
};

/** Maps a Postgres column to a Typesense field type, or undefined if unsupported. */
export function typesenseType(column: ColumnInfo): string | undefined {
  if (column.category === 'A') {
    if (!column.elementType) return undefined;
    const element = scalarType(column.elementType, column.elementCategory ?? '');
    return element ? `${element}[]` : undefined;
  }
  return scalarType(column.type, column.category);
}

function scalarType(type: string, category: string): string | undefined {
  const mapped = SCALAR_TYPES[type];
  if (mapped) return mapped;
  // Strings (text, varchar, citext, ...) and enums.
  if (category === 'S' || category === 'E') return 'string';
  return undefined;
}

export interface InferredSchema {
  schema: CollectionSchema;
  /** Columns that will be copied into documents. */
  columns: string[];
  /** Columns left out because Typesense has no matching type. */
  skipped: string[];
}

export function inferCollectionSchema(
  collection: string,
  columns: ColumnInfo[],
  options: { idColumn: string; include?: string[] },
): InferredSchema {
  const include = options.include ? new Set(options.include) : undefined;
  if (include) {
    const known = new Set(columns.map((column) => column.name));
    const unknown = [...include].filter((name) => !known.has(name));
    if (unknown.length > 0) throw new Error(`Unknown column(s): ${unknown.join(', ')}`);
  }

  const fields: TypesenseField[] = [];
  const synced: string[] = [];
  const skipped: string[] = [];

  for (const column of columns) {
    // Typesense reserves "id" for the selected document identifier.
    if (column.name === options.idColumn || column.name === 'id') continue;
    if (include && !include.has(column.name)) continue;
    const type = typesenseType(column);
    if (!type) {
      skipped.push(column.name);
      continue;
    }
    synced.push(column.name);
    // A NOT NULL column can still contain a JSON null, omitted during delivery.
    const optional = !column.notNull || column.type === 'json' || column.type === 'jsonb';
    fields.push({ name: column.name, type, optional });
  }

  return { schema: { name: collection, fields }, columns: synced, skipped };
}
