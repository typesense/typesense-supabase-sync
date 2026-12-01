import { describe, expect, it } from '@rstest/core';
import { type ColumnInfo, detectIdColumn, inferCollectionSchema } from '../../src/schema.ts';

const column = (name: string, type: string, extra: Partial<ColumnInfo> = {}): ColumnInfo => ({
  name,
  type,
  category: type.startsWith('_') ? 'A' : type === 'text' || type === 'varchar' ? 'S' : 'X',
  elementType: null,
  elementCategory: null,
  notNull: false,
  primaryKey: false,
  ...extra,
});

const columns: ColumnInfo[] = [
  column('id', 'int8', { notNull: true, primaryKey: true }),
  column('title', 'text', { notNull: true }),
  column('price', 'numeric'),
  column('created_at', 'timestamptz', { notNull: true }),
  column('tags', '_text', { elementType: 'text', elementCategory: 'S' }),
  column('status', 'product_status', { category: 'E' }),
  column('meta', 'jsonb'),
  column('search', 'tsvector'),
];

describe('inferCollectionSchema', () => {
  it('maps Postgres columns to Typesense fields', () => {
    const {
      schema,
      columns: synced,
      skipped,
    } = inferCollectionSchema('products', columns, {
      idColumn: 'id',
    });
    expect(schema).toEqual({
      name: 'products',
      enable_nested_fields: true,
      fields: [
        { name: 'title', type: 'string', optional: false },
        { name: 'price', type: 'float', optional: true },
        { name: 'created_at', type: 'int64', optional: false },
        { name: 'tags', type: 'string[]', optional: true },
        { name: 'status', type: 'string', optional: true },
        { name: 'meta', type: 'object', optional: true },
      ],
    });
    expect(synced).toEqual(['title', 'price', 'created_at', 'tags', 'status', 'meta']);
    expect(skipped).toEqual(['search']);
  });

  it('limits fields to the requested columns', () => {
    const { schema } = inferCollectionSchema('products', columns, {
      idColumn: 'id',
      include: ['title'],
    });
    expect(schema.fields.map((f) => f.name)).toEqual(['title']);
    expect(() =>
      inferCollectionSchema('products', columns, { idColumn: 'id', include: ['nope'] }),
    ).toThrow('Unknown column(s): nope');
  });

  it('detects single-column primary keys', () => {
    expect(detectIdColumn(columns)).toBe('id');
    expect(
      detectIdColumn([
        column('a', 'int4', { primaryKey: true }),
        column('b', 'int4', { primaryKey: true }),
      ]),
    ).toBeUndefined();
  });
});
