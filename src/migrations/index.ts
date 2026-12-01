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
  const rows = await sql<{ version: number }>(`
    select coalesce(
      (select array_agg(version order by version) from typesense_sync.migrations),
      '{}'
    ) as version
    where to_regclass('typesense_sync.migrations') is not null
  `).catch(() => []);
  const versions = rows[0]?.version as unknown;
  return Array.isArray(versions) ? versions.map(Number) : [];
}

/** Applies pending migrations, each in its own transaction. Returns the versions applied. */
export async function migrate(sql: SqlExecutor): Promise<number[]> {
  await sql(bootstrap);
  const applied = new Set(await appliedVersions(sql));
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
