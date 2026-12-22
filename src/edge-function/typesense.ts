// Minimal fetch-based Typesense client shared by the Edge Function and the installer.

export interface TypesenseConfig {
  /** e.g. https://xyz.a1.typesense.net or http://localhost:8108 */
  url: string;
  apiKey: string;
  fetch?: typeof fetch;
  /** Shared deadline for a batch. Defaults to 30 seconds per request. */
  signal?: AbortSignal;
}

export class TypesenseError extends Error {
  override name = 'TypesenseError';

  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`Typesense responded with ${status}: ${message}`);
  }
}

export interface TypesenseField {
  name: string;
  type: string;
  optional?: boolean;
  facet?: boolean;
  sort?: boolean;
  index?: boolean;
}

export interface CollectionSchema {
  name: string;
  fields: TypesenseField[];
  metadata?: Record<string, unknown>;
  enable_nested_fields?: boolean;
  default_sorting_field?: string;
  num_documents?: number;
}

export interface ImportResult {
  success: boolean;
  error?: string;
}

export function createTypesenseClient(config: TypesenseConfig) {
  const base = config.url.replace(/\/+$/, '');
  const fetchFn = config.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  async function request(
    method: string,
    path: string,
    init: { json?: unknown; text?: string; allow404?: boolean } = {},
  ): Promise<{ status: number; body: string }> {
    const headers: Record<string, string> = { 'x-typesense-api-key': config.apiKey };
    let body: string | undefined;
    if (init.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(init.json);
    } else if (init.text !== undefined) {
      headers['content-type'] = 'text/plain';
      body = init.text;
    }
    const signal = config.signal ?? AbortSignal.timeout(30_000);
    signal.throwIfAborted();
    const res = await fetchFn(`${base}${path}`, { method, headers, body, signal });
    const text = await res.text();
    signal.throwIfAborted();
    if (!res.ok && !(init.allow404 && res.status === 404)) {
      throw new TypesenseError(res.status, errorMessage(text));
    }
    return { status: res.status, body: text };
  }

  const collectionPath = (name: string) => `/collections/${encodeURIComponent(name)}`;

  return {
    async getCollection(name: string): Promise<CollectionSchema | null> {
      const res = await request('GET', collectionPath(name), { allow404: true });
      return res.status === 404 ? null : JSON.parse(res.body);
    },

    async createCollection(schema: CollectionSchema): Promise<CollectionSchema> {
      return JSON.parse((await request('POST', '/collections', { json: schema })).body);
    },

    async deleteCollection(name: string): Promise<void> {
      await request('DELETE', collectionPath(name), { allow404: true });
    },

    async importDocuments(
      collection: string,
      documents: Record<string, unknown>[],
      action: 'upsert' | 'create' | 'update' = 'upsert',
    ): Promise<ImportResult[]> {
      if (documents.length === 0) return [];
      const res = await request(
        'POST',
        `${collectionPath(collection)}/documents/import?action=${action}`,
        { text: documents.map((d) => JSON.stringify(d)).join('\n') },
      );
      return res.body
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ImportResult);
    },

    async deleteDocument(collection: string, id: string): Promise<void> {
      if (!id || id === '.' || id === '..') throw new Error('Invalid document path');
      await request('DELETE', `${collectionPath(collection)}/documents/${encodeURIComponent(id)}`, {
        allow404: true,
      });
    },

    async deleteByFilter(collection: string, filterBy: string): Promise<number> {
      const res = await request(
        'DELETE',
        `${collectionPath(collection)}/documents?filter_by=${encodeURIComponent(filterBy)}`,
      );
      return (JSON.parse(res.body) as { num_deleted: number }).num_deleted;
    },

    async createKey(key: {
      description: string;
      actions: string[];
      collections: string[];
    }): Promise<{ id: number; value: string }> {
      return JSON.parse((await request('POST', '/keys', { json: key })).body);
    },

    async getKey(id: number): Promise<{ id: number; description: string } | null> {
      const res = await request('GET', `/keys/${id}`, { allow404: true });
      return res.status === 404 ? null : JSON.parse(res.body);
    },

    async deleteKey(id: number): Promise<void> {
      await request('DELETE', `/keys/${id}`, { allow404: true });
    },

    async health(): Promise<boolean> {
      const res = await request('GET', '/health');
      return (JSON.parse(res.body) as { ok: boolean }).ok;
    },
  };
}

export type TypesenseClient = ReturnType<typeof createTypesenseClient>;

function errorMessage(text: string): string {
  try {
    return (JSON.parse(text) as { message?: string }).message ?? text;
  } catch {
    return text;
  }
}
