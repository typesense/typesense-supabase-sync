import { describe, expect, it } from '@rstest/core';
import { LATEST_SCHEMA_VERSION, migrate, migrations } from '../../src/migrations/index.ts';
import { literal, qualifiedTable, textArray } from '../../src/sql.ts';

describe('migrations', () => {
  it('bundles SQL sources', () => {
    expect(migrations[0]?.sql).toContain('create table typesense_sync.outbox');
    expect(LATEST_SCHEMA_VERSION).toBe(migrations.length);
  });

  it('applies only pending migrations in transactions', async () => {
    const statements: string[] = [];
    const sql = async <T>(query: string) => {
      statements.push(query);
      return (query.includes('array_agg(version') ? [{ version: [] }] : []) as T[];
    };
    expect(await migrate(sql)).toEqual([1]);
    expect(statements.at(-1)).toMatch(/^begin;[\s\S]*commit;$/);

    const upToDate = async <T>(query: string) =>
      (query.includes('array_agg(version') ? [{ version: [1] }] : []) as T[];
    expect(await migrate(upToDate)).toEqual([]);
  });
});

describe('sql helpers', () => {
  it('quotes values and identifiers', () => {
    expect(literal("it's")).toBe("'it''s'");
    expect(literal(null)).toBe('null');
    expect(textArray(['a', 'b'])).toBe("array['a', 'b']::text[]");
    expect(qualifiedTable('products')).toBe('"public"."products"');
    expect(qualifiedTable('shop.Products')).toBe('"shop"."Products"');
  });
});
