// Converts Postgres JSON (as produced by to_jsonb) into values Typesense accepts,
// guided by the collection schema.

export type FieldTypes = ReadonlyMap<string, string>;

const LOCAL_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

// ES2024 typings omit JSON.rawJSON and the reviver's source argument.
// Keep the original numeric token all the way through JSONL serialization.
function exactInteger(source: string): unknown {
  const { rawJSON } = JSON as JSON & { rawJSON?: (value: string) => unknown };
  if (!rawJSON) throw new Error('Preserving large integers requires JSON.rawJSON');
  return rawJSON(source);
}

export function parsePayload(text: string): unknown {
  return JSON.parse(text, (_key, value, context?: { source?: string }) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || Number.isSafeInteger(value)) {
      return value;
    }
    if (!context?.source) throw new Error('Missing source for large integer');
    return /^-?\d+$/.test(context.source) ? exactInteger(context.source) : value;
  });
}

export function coerceDocument(
  document: Record<string, unknown>,
  types: FieldTypes,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(document)) {
    // Upserts replace the whole document, so dropping nulls clears the field.
    if (value === null || value === undefined) continue;
    const type = types.get(key);
    out[key] = type ? coerce(value, type) : value;
  }
  return out;
}

function coerce(value: unknown, type: string): unknown {
  if (type.endsWith('[]')) {
    const base = type.slice(0, -2);
    const items = Array.isArray(value) ? value : [value];
    return items.filter((item) => item !== null).map((item) => coerceScalar(item, base));
  }
  return coerceScalar(value, type);
}

function coerceScalar(value: unknown, type: string): unknown {
  switch (type) {
    case 'int32':
    case 'int64':
      if (typeof value === 'boolean') return value ? 1 : 0;
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^[+-]?\d+$/.test(trimmed) && !Number.isSafeInteger(Number(trimmed))) {
          return exactInteger(BigInt(trimmed).toString());
        }
        return toInteger(trimmed) ?? value;
      }
      if (typeof value === 'number') return Math.trunc(value);
      return value;
    case 'float':
      if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
        return Number(value);
      }
      return value;
    case 'bool':
      if (value === 'true' || value === 't') return true;
      if (value === 'false' || value === 'f') return false;
      return value;
    case 'string':
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      if (typeof value === 'object') return JSON.stringify(value);
      return value;
    default:
      return value;
  }
}

/** Numeric strings become integers, timestamps and dates become Unix seconds. */
function toInteger(trimmed: string): number | undefined {
  if (trimmed === '') return undefined;
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric)) return Math.trunc(numeric);
  // Postgres `timestamp` has no offset. Treat it as UTC rather than the runtime's local time.
  const iso = LOCAL_TIMESTAMP.test(trimmed) ? `${trimmed.replace(' ', 'T')}Z` : trimmed;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
}
