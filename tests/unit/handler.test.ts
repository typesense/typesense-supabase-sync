import { describe, expect, it } from '@rstest/core';
import { createHandler, SECRET_HEADER, type SyncEvent } from '../../src/edge-function/handler.ts';

const schema = {
  name: 'products',
  fields: [
    { name: 'title', type: 'string' },
    { name: 'price', type: 'float' },
  ],
};

function fakeTypesense() {
  const requests: { method: string; url: string; body?: string }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    requests.push({ method, url, body: init?.body as string | undefined });
    if (method === 'GET' && url.endsWith('/collections/products')) return Response.json(schema);
    if (method === 'GET') return Response.json({ message: 'Not Found' }, { status: 404 });
    if (url.includes('/documents/import')) {
      const lines = String(init?.body).split('\n');
      return new Response(
        lines
          .map((line) =>
            JSON.parse(line).title === 'bad'
              ? JSON.stringify({ success: false, error: 'Field `title` must be a string.' })
              : JSON.stringify({ success: true }),
          )
          .join('\n'),
      );
    }
    if (method === 'DELETE') return Response.json({ num_deleted: 1 });
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  return { fetchFn, requests };
}

function post(events: SyncEvent[], secret = 's3cret') {
  return new Request('http://fn', {
    method: 'POST',
    headers: { [SECRET_HEADER]: secret },
    body: JSON.stringify({ events }),
  });
}

describe('edge function handler', () => {
  it('rejects requests without the shared secret', async () => {
    const { fetchFn } = fakeTypesense();
    const handle = createHandler({
      typesenseUrl: 'http://ts',
      typesenseApiKey: 'k',
      secret: 's3cret',
      fetch: fetchFn,
    });
    expect((await handle(post([], 'wrong'))).status).toBe(401);
  });

  it('upserts and deletes, reporting per-event failures', async () => {
    const { fetchFn, requests } = fakeTypesense();
    const handle = createHandler({
      typesenseUrl: 'http://ts',
      typesenseApiKey: 'k',
      secret: 's3cret',
      fetch: fetchFn,
    });

    const res = await handle(
      post([
        {
          id: 1,
          collection: 'products',
          op: 'upsert',
          document_id: '1',
          document: { id: '1', title: 'ok', price: '2.5' },
        },
        {
          id: 2,
          collection: 'products',
          op: 'upsert',
          document_id: '2',
          document: { id: '2', title: 'bad' },
        },
        { id: 3, collection: 'products', op: 'delete', document_id: '3', document: null },
        { id: 4, collection: 'products', op: 'delete', document_id: 'a`b', document: null },
        { id: 5, collection: 'missing', op: 'upsert', document_id: '5', document: { id: '5' } },
      ]),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.processed).toBe(3);
    expect(body.failed).toEqual([
      { id: 2, error: 'Field `title` must be a string.' },
      { id: 5, error: 'collection "missing" does not exist' },
    ]);

    const imported = requests.find((r) => r.url.includes('/import'));
    expect(imported?.body?.split('\n')[0]).toBe('{"id":"1","title":"ok","price":2.5}');
    expect(
      decodeURIComponent(requests.find((r) => r.url.includes('filter_by'))?.url ?? ''),
    ).toContain('filter_by=id:[`3`]');
    expect(requests.some((r) => r.url.endsWith('/documents/a%60b'))).toBe(true);
  });

  it('stops writing after the collection is replaced by an alias', async () => {
    const { fetchFn, requests } = fakeTypesense();
    let replaced = false;
    const handle = createHandler({
      typesenseUrl: 'http://ts',
      typesenseApiKey: 'k',
      secret: 's3cret',
      schemaTtlMs: 0,
      fetch: (url, init) =>
        replaced && init?.method === 'GET'
          ? Promise.resolve(Response.json({ ...schema, name: 'other' }))
          : fetchFn(url, init),
    });
    const events: SyncEvent[] = [
      { id: 1, collection: 'products', op: 'delete', document_id: '1', document: null },
    ];
    expect(await (await handle(post(events))).json()).toEqual({ processed: 1, failed: [] });
    replaced = true;
    expect(await (await handle(post(events))).json()).toMatchObject({
      processed: 0,
      failed: [{ id: 1 }],
    });
    expect(requests.filter((r) => r.method === 'DELETE')).toHaveLength(1);
  });

  it('rejects malformed payloads', async () => {
    const { fetchFn } = fakeTypesense();
    const handle = createHandler({
      typesenseUrl: 'http://ts',
      typesenseApiKey: 'k',
      secret: 's3cret',
      fetch: fetchFn,
    });
    const res = await handle(
      new Request('http://fn', {
        method: 'POST',
        headers: { [SECRET_HEADER]: 's3cret' },
        body: '{}',
      }),
    );
    expect(res.status).toBe(400);
  });

  it('shares a deadline, ignores late successes and stops issuing deletes after timeout', async () => {
    const signals: (AbortSignal | undefined | null)[] = [];
    const fetchFn: typeof fetch = async (_url, init) => {
      signals.push(init?.signal);
      if (init?.method === 'GET') return Response.json(schema);
      // Simulate a transport that completes the request even after cancellation.
      await new Promise((resolve) => setTimeout(resolve, 100));
      return Response.json({ success: true });
    };
    const handle = createHandler({
      typesenseUrl: 'http://ts',
      typesenseApiKey: 'k',
      secret: 's3cret',
      fetch: fetchFn,
    });
    const req = post([
      { id: 1, collection: 'products', op: 'upsert', document_id: '1', document: { id: '1' } },
      { id: 2, collection: 'products', op: 'delete', document_id: '2', document: null },
    ]);
    req.headers.set('x-typesense-sync-timeout-ms', '50');
    const reply = await (await handle(req)).json();
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBe(signals[1]);
    expect(signals[0]?.aborted).toBe(true);
    expect(reply.processed).toBe(0);
    expect(reply.failed).toMatchObject([{ id: 1 }, { id: 2 }]);
  });

  it('aborts a stalled schema fetch and leaves the next request usable', async () => {
    let stalled = true;
    const { fetchFn } = fakeTypesense();
    const handle = createHandler({
      typesenseUrl: 'http://ts',
      typesenseApiKey: 'k',
      secret: 's3cret',
      fetch: (url, init) => {
        if (!stalled) return fetchFn(url, init);
        stalled = false;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      },
    });
    const events: SyncEvent[] = [
      { id: 1, collection: 'products', op: 'delete', document_id: '1', document: null },
    ];
    const req = post(events);
    req.headers.set('x-typesense-sync-timeout-ms', '50');
    expect(await (await handle(req)).json()).toMatchObject({ processed: 0, failed: [{ id: 1 }] });
    expect(await (await handle(post(events))).json()).toEqual({ processed: 1, failed: [] });
  }, 3000);

  it('rejects invalid upserts and duplicate event ids before writing any documents', async () => {
    const { fetchFn, requests } = fakeTypesense();
    const handle = createHandler({
      typesenseUrl: 'http://ts',
      typesenseApiKey: 'k',
      secret: 's3cret',
      fetch: fetchFn,
    });
    const event: SyncEvent = {
      id: 1,
      collection: 'products',
      op: 'upsert',
      document_id: '1',
      document: { id: '1' },
    };
    for (const invalid of [
      { document: null },
      { document: {} },
      { document: { id: '2' } },
      { id: 1 },
    ]) {
      const res = await handle(post([event, { ...event, id: 2, ...invalid }]));
      expect(res.status).toBe(400);
    }
    expect(requests).toHaveLength(0);
  });
});
