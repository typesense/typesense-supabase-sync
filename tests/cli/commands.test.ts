import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, expect, it } from '@rstest/core';

// Exercise the distributed CLI against a loopback API with no ambient credentials.
async function run(args: string[], failed = 0, yes = true) {
  const paths: string[] = [];
  const queries: string[] = [];
  let introspections = 0;
  const server = createServer(async (req, res) => {
    const path = String(req.url);
    paths.push(path);
    let body = '';
    for await (const chunk of req) body += chunk;
    const json = (data: unknown) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(data));
    };
    if (path.endsWith('/secrets') && req.method === 'GET')
      return json([{ name: 'TYPESENSE_SYNC_SECRET' }]);
    if (path === '/health') return json({ ok: true });
    if (path.includes('/functions/deploy')) return json({ slug: 'typesense-sync', id: 'fn' });
    if (path === '/collections/products') return json({ name: 'products', fields: [] });
    if (path === '/keys') return json({ id: 0, value: 'example-key' });
    if (path.endsWith('/database/query')) {
      const query = String(JSON.parse(body).query).trim();
      queries.push(query);
      if (query.includes('from pg_attribute a') && query.startsWith('select')) {
        const columns = [
          { name: 'id', type: 'int4', primary_key: true },
          { name: 'title', type: 'text', category: 'S' },
        ];
        // A column appeared after the preview.
        if (introspections++) columns.push({ name: 'private', type: 'text', category: 'S' });
        return json(columns);
      }
      if (query.startsWith('select * from typesense_sync.installation')) {
        return json([
          {
            installation_id: 'fixture',
            target: 'edge-function',
            function_slug: 'typesense-sync',
            secret_names: ['TYPESENSE_SYNC_SECRET'],
            configured: true,
          },
        ]);
      }
      if (query.startsWith('select collection from')) return json([{ collection: 'products' }]);
      if (query.startsWith('select * from typesense_sync.backfill'))
        return json([{ enqueued: 0, last_id: null }]);
      if (query.startsWith('select to_regclass')) return json([{ present: true }]);
      if (query.startsWith('select version')) return json([{ version: 1 }]);
      if (query.startsWith('select * from typesense_sync.status'))
        return json([{ pending: 0, in_flight: 0, failed }]);
    }
    json([]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No local test server');
    const url = `http://127.0.0.1:${address.port}`;
    const child = spawn(process.execPath, ['dist/cli.js', ...args, ...(yes ? ['--yes'] : [])], {
      env: {
        SUPABASE_PROJECT_REF: 'test',
        SUPABASE_ACCESS_TOKEN: 'test',
        SUPABASE_API_URL: url,
        TYPESENSE_URL: url,
        TYPESENSE_API_KEY: 'test',
      },
      timeout: 10000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const [code] = await once(child, 'close');
    return { code, stdout, stderr, queries, paths };
  } finally {
    server.close();
  }
}

describe('built CLI', () => {
  it('shows the sync fields before installation and never generates a key implicitly', async () => {
    const result = await run(['init', '--tables', 'products']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('RLS');
    expect(result.stdout).toContain('id → id, title');
    expect(result.queries[0]).toContain('from pg_attribute');
    expect(result.queries.find((s) => s.includes('typesense_sync.add_table('))).toContain(
      "array['title']",
    );
    expect(result.paths).not.toContain('/keys');
  });
  it('refuses empty field lists instead of syncing everything', async () => {
    const result = await run(['add', 'products', '--columns', ',']);
    expect(result.code).toBe(1);
    expect(result.paths).toEqual([]);
  });
  it('rejects unknown options, missing values, surplus arguments and unattended sync without --yes', async () => {
    for (const args of [
      ['add', 'products', '--column', 'title'],
      ['init', '--dry-run'],
      ['add', 'products', 'other'],
      ['add', 'products', '--columns'],
    ]) {
      expect(await run(args)).toMatchObject({ code: 1, paths: [] });
    }
    expect(await run(['add', 'products'], 0, false)).toMatchObject({ code: 1, paths: [] });
    const result = await run(['add', 'products', '--columns', 'title', '--no-backfill']);
    expect(result.code).toBe(0);
    expect(result.queries.some((q) => q.includes('typesense_sync.backfill'))).toBe(false);
  });
  it('prints only the explicitly requested key on stdout', async () => {
    const result = await run(['search-key', 'products']);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe('example-key');
    expect(result.stderr).toContain('RLS');
  });
  it('exits nonzero with a failure count for backfill --wait', async () => {
    const result = await run(['backfill', 'products', '--wait'], 2);
    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain('2 failed');
    expect((await run(['backfill', 'products', '--wait'])).code).toBe(0);
  });
});
