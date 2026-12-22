// Receives outbox batches from Postgres (via pg_net) and applies them to Typesense.
// Runtime agnostic: only uses web standard APIs.

import { coerceDocument, type FieldTypes, parsePayload } from './transform.ts';
import { createTypesenseClient, type TypesenseClient } from './typesense.ts';

export const SECRET_HEADER = 'x-typesense-sync-secret';

export interface SyncEvent {
  id: number;
  collection: string;
  op: 'upsert' | 'delete';
  document_id: string;
  document: Record<string, unknown> | null;
}

export interface FailedEvent {
  id: number;
  error: string;
}

export interface HandlerOptions {
  typesenseUrl: string;
  typesenseApiKey: string;
  secret: string;
  fetch?: typeof fetch;
  schemaTtlMs?: number;
}

const DELETE_CHUNK = 100;
// Filters interpret wildcards, whitespace and escapes even inside backticks.
// Dot segments must also use the filter because URL parsing normalizes them.
const FILTER_SAFE_ID = /^[a-zA-Z0-9_.-]+$/;

export function createHandler(options: HandlerOptions): (req: Request) => Promise<Response> {
  const schemas = new SchemaCache(options.schemaTtlMs ?? 60_000);

  return async (req) => {
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
    if (!safeEqual(req.headers.get(SECRET_HEADER) ?? '', options.secret)) {
      return json({ error: 'unauthorized' }, 401);
    }

    // Leave pg_net time to receive the response. All calls in this batch
    // share one deadline, including schema lookups and sequential deletes.
    const timeout = Number(req.headers.get('x-typesense-sync-timeout-ms'));
    const budget = timeout > 0 ? Math.max(1, Math.floor(timeout * 0.85)) : 25_000;
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(Math.min(budget, 25_000))]);
    const typesense = createTypesenseClient({
      url: options.typesenseUrl,
      apiKey: options.typesenseApiKey,
      fetch: options.fetch,
      signal,
    });

    let events: SyncEvent[];
    try {
      events = parseEvents(parsePayload(await req.text()));
    } catch (error) {
      return json({ error: `invalid payload: ${message(error)}` }, 400);
    }

    const byCollection = Map.groupBy(events, (event) => event.collection);
    const results = await Promise.all(
      [...byCollection].map(([collection, batch]) => apply(typesense, schemas, collection, batch)),
    );
    const failed = results.flat();
    return json({ processed: events.length - failed.length, failed });
  };
}

async function apply(
  typesense: TypesenseClient,
  schemas: SchemaCache,
  collection: string,
  events: SyncEvent[],
): Promise<FailedEvent[]> {
  const failAll = (list: SyncEvent[], error: unknown) =>
    list.map((event) => ({ id: event.id, error: message(error) }));

  let types: FieldTypes | null;
  try {
    types = await schemas.get(typesense, collection);
  } catch (error) {
    return failAll(events, error);
  }
  if (!types) return failAll(events, `collection "${collection}" does not exist`);

  const upserts = events.filter((event) => event.op === 'upsert');
  const deletes = events.filter((event) => event.op === 'delete');
  const failed: FailedEvent[] = [];

  if (upserts.length > 0) {
    try {
      const documents = upserts.map((event) =>
        coerceDocument(event.document as Record<string, unknown>, types),
      );
      const results = await typesense.importDocuments(collection, documents, 'upsert');
      upserts.forEach((event, i) => {
        const result = results[i];
        if (!result?.success) failed.push({ id: event.id, error: result?.error ?? 'no result' });
      });
    } catch (error) {
      failed.push(...failAll(upserts, error));
    }
    // A type error may mean the schema changed, re-read it next time.
    if (failed.length > 0) schemas.invalidate(collection);
  }

  const filterable: SyncEvent[] = [];
  const individual: SyncEvent[] = [];
  for (const event of deletes) {
    (FILTER_SAFE_ID.test(event.document_id) ? filterable : individual).push(event);
  }

  for (let i = 0; i < filterable.length; i += DELETE_CHUNK) {
    const chunk = filterable.slice(i, i + DELETE_CHUNK);
    const ids = chunk.map((event) => `\`${event.document_id}\``).join(',');
    try {
      await typesense.deleteByFilter(collection, `id:[${ids}]`);
    } catch (error) {
      failed.push(...failAll(chunk, error));
    }
  }
  for (let i = 0; i < individual.length; i += 8) {
    await Promise.all(
      individual.slice(i, i + 8).map(async (event) => {
        try {
          await typesense.deleteDocument(collection, event.document_id);
        } catch (error) {
          failed.push({ id: event.id, error: message(error) });
        }
      }),
    );
  }

  return failed;
}

class SchemaCache {
  readonly #entries = new Map<string, { types: FieldTypes | null; expires: number }>();

  constructor(private readonly ttlMs: number) {}

  async get(typesense: TypesenseClient, collection: string): Promise<FieldTypes | null> {
    const cached = this.#entries.get(collection);
    if (cached && cached.expires > Date.now()) return cached.types;
    const schema = await typesense.getCollection(collection);
    if (schema && schema.name !== collection)
      throw new Error('Collection aliases are not supported');
    const types = schema ? new Map(schema.fields.map((field) => [field.name, field.type])) : null;
    this.#entries.set(collection, { types, expires: Date.now() + (types ? this.ttlMs : 5_000) });
    return types;
  }

  invalidate(collection: string): void {
    this.#entries.delete(collection);
  }
}

function parseEvents(body: unknown): SyncEvent[] {
  const events = (body as { events?: unknown })?.events;
  if (!Array.isArray(events)) throw new Error('expected {"events": [...]}');
  const ids = new Set<number>();
  for (const event of events) {
    if (
      !Number.isSafeInteger(event?.id) ||
      ids.has(event.id) ||
      typeof event.collection !== 'string' ||
      typeof event.document_id !== 'string' ||
      (event.op !== 'upsert' && event.op !== 'delete') ||
      (event.op === 'upsert' && event.document?.id !== event.document_id)
    ) {
      throw new Error('malformed or duplicate event');
    }
    ids.add(event.id);
  }
  return events as SyncEvent[];
}

function safeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0 && b.length > 0;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
