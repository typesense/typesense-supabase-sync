import type { SqlExecutor } from '../sql.ts';
import init from './0001_init.sql?raw';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/** Ordered SQL migrations. Never edit a released migration, add a new one. */
export const migrations: readonly Migration[] = [{ version: 1, name: 'init', sql: init }];

export const LATEST_SCHEMA_VERSION = migrations.at(-1)?.version ?? 0;

const bootstrap = `
create schema if not exists typesense_sync;
create table if not exists typesense_sync.migrations (
  version int primary key,
  name text not null,
  applied_at timestamptz not null default now()
);
`;

export async function appliedVersions(sql: SqlExecutor): Promise<number[]> {
  // A WHERE clause cannot guard a reference to a missing relation at parse time.
  const [row] = await sql<{ present: boolean }>(
    "select to_regclass('typesense_sync.migrations') is not null as present",
  );
  if (typeof row?.present !== 'boolean') throw new Error('Could not determine installation status');
  return row.present ? readVersions(sql) : [];
}

async function readVersions(sql: SqlExecutor): Promise<number[]> {
  const rows = await sql<{ version: number }>(
    'select version from typesense_sync.migrations order by version',
  );
  return rows.map(({ version }) => {
    if (!Number.isInteger(version) || version < 1) throw new Error('Invalid migration version');
    return version;
  });
}

/** Applies pending migrations, each in its own transaction. Returns the versions applied. */
export async function migrate(sql: SqlExecutor): Promise<number[]> {
  await sql(bootstrap);
  const applied = new Set(await readVersions(sql));
  const done: number[] = [];
  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;
    await sql(
      `begin;\n${migration.sql}\ninsert into typesense_sync.migrations (version, name) values (${migration.version}, '${migration.name}');\ncommit;`,
    );
    done.push(migration.version);
  }
  return done;
}
