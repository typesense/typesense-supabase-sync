import { describe, expect, it } from '@rstest/core';
import {
  appliedVersions,
  LATEST_SCHEMA_VERSION,
  migrate,
  migrations,
} from '../../src/migrations/index.ts';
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
      return [{ present: false }] as T[];
    };
    expect(await migrate(sql)).toEqual([1]);
    expect(statements.at(-1)).toMatch(/^begin;[\s\S]*commit;$/);

    const upToDate = async <T>(query: string) =>
      (query.startsWith('select version') ? [{ version: 1 }] : [{ present: true }]) as T[];
    expect(await migrate(upToDate)).toEqual([]);
  });

  it('distinguishes missing installations from probe or migration read failures', async () => {
    expect(await appliedVersions(async <T>() => [{ present: false }] as T[])).toEqual([]);
    await expect(appliedVersions(async () => [])).rejects.toThrow('installation status');
    await expect(
      appliedVersions(async () => {
        throw new Error('connection lost');
      }),
    ).rejects.toThrow('connection lost');
    const denied = async <T>(query: string) => {
      if (query.includes('to_regclass')) return [{ present: true }] as T[];
      if (query.startsWith('select version')) throw new Error('permission denied');
      return [];
    };
    await expect(appliedVersions(denied)).rejects.toThrow('permission denied');
    await expect(migrate(denied)).rejects.toThrow('permission denied');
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
