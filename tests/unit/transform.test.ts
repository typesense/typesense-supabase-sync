import { describe, expect, it } from '@rstest/core';
import { coerceDocument, parsePayload } from '../../src/edge-function/transform.ts';

describe('coerceDocument', () => {
  const types = new Map([
    ['created_at', 'int64'],
    ['published_on', 'int64'],
    ['price', 'float'],
    ['stock', 'int32'],
    ['sku', 'string'],
    ['tags', 'string[]'],
    ['active', 'bool'],
  ]);

  it('maps Postgres JSON to schema types', () => {
    expect(
      coerceDocument(
        {
          id: '1',
          created_at: '2024-01-02T03:04:05.123+00:00',
          published_on: '2024-01-02',
          price: '19.90',
          stock: '7',
          sku: 1234,
          tags: ['a', null, 2],
          active: 't',
          extra: { nested: true },
          removed: null,
        },
        types,
      ),
    ).toEqual({
      id: '1',
      created_at: 1704164645,
      published_on: 1704153600,
      price: 19.9,
      stock: 7,
      sku: '1234',
      tags: ['a', '2'],
      active: true,
      extra: { nested: true },
    });
  });

  it('treats timestamps without offset as UTC', () => {
    expect(coerceDocument({ created_at: '2024-01-02T03:04:05' }, types)).toEqual({
      created_at: 1704164645,
    });
  });

  it('leaves unparseable values for Typesense to reject', () => {
    expect(coerceDocument({ stock: 'lots' }, types)).toEqual({ stock: 'lots' });
  });

  it('keeps integer tokens exact in nested data, arrays and custom string fields', () => {
    const document = parsePayload(
      '{"sku":9007199254740993,"nested":{"value":9223372036854775807},"ids":[-9223372036854775808,"9007199254740993",1]}',
    ) as Record<string, unknown>;
    const fields = new Map(types).set('ids', 'int64[]');
    expect(JSON.stringify(coerceDocument(document, fields))).toBe(
      '{"sku":"9007199254740993","nested":{"value":9223372036854775807},"ids":[-9223372036854775808,9007199254740993,1]}',
    );
  });
});
