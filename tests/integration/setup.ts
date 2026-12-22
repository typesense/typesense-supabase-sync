import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { ManagementClient } from '../../src/management/client.ts';
import { personalAccessToken } from '../../src/management/tokens.ts';
import type { SqlExecutor } from '../../src/sql.ts';

// Never inherit application database URLs or credentials in a destructive test suite.
function testPort(value: string | undefined, fallback: number): number {
  const port = Number(value ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid test port');
  return port;
}

export const TYPESENSE = {
  url: `http://127.0.0.1:${testPort(process.env.SYNC_TEST_TYPESENSE_PORT, 8108)}`,
  apiKey: process.env.SYNC_TEST_TYPESENSE_API_KEY ?? 'xyz',
};

export function connect() {
  const db = postgres({
    host: '127.0.0.1',
    port: testPort(process.env.SYNC_TEST_POSTGRES_PORT, 54329),
    database: 'postgres',
    username: 'postgres',
    password: 'postgres',
    max: 1,
    onnotice: () => {},
  });
  const sql: SqlExecutor = async <T>(query: string) => {
    const result = (await db.unsafe(query).simple()) as unknown as unknown[];
    // Multiple statements return one result per statement, keep the last like the Management API.
    return (Array.isArray(result[0]) ? result.at(-1) : result) as T[];
  };
  return { db, sql };
}

/** Management API stand-in for deployment and cleanup. The database is reached directly. */
export function fakeManagement() {
  const calls: string[] = [];
  const secrets = new Set<string>();
  const functions = new Map<string, string>();
  const names = new Map<string, string>();
  const values = new Map<string, string>();
  const failures = { deploy: false, lostResponse: false };
  const client = new ManagementClient({
    token: personalAccessToken('sbp_test'),
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url.pathname}`);
      if (url.pathname.endsWith('/secrets')) {
        if (method === 'GET') return Response.json([...secrets].map((name) => ({ name })));
        const items = JSON.parse(String(init?.body));
        for (const item of items) {
          if (method === 'DELETE') {
            secrets.delete(item);
            values.delete(item);
          } else {
            secrets.add(item.name);
            values.set(item.name, item.value);
          }
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith('/functions')) {
        return Response.json(
          [...functions].map(([slug, id]) => ({ slug, id, name: names.get(slug) })),
        );
      }
      if (url.pathname.endsWith('/functions/deploy')) {
        const slug = String(url.searchParams.get('slug'));
        const id = functions.get(slug) ?? crypto.randomUUID();
        if (failures.deploy) throw new Error('deploy failed');
        const form = init?.body as FormData;
        names.set(slug, JSON.parse(String(form.get('metadata'))).name);
        functions.set(slug, id);
        if (failures.lostResponse) throw new Error('lost response');
        return Response.json({ slug, id, version: 1 }, { status: 201 });
      }
      if (method === 'DELETE' && url.pathname.includes('/functions/')) {
        functions.delete(String(url.pathname.split('/').at(-1)));
        return new Response(null, { status: 204 });
      }
      throw new Error('Unexpected Management API request');
    },
  });
  return { client, calls, secrets, functions, values, failures };
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, () => {
      const address = server.address();
      server.close(() =>
        typeof address === 'object' && address ? resolve(address.port) : reject(),
      );
    });
  });
}

/** Runs the real Edge Function entrypoint with Deno. */
export async function startEdgeFunction(secret: string): Promise<{ url: string; stop(): void }> {
  const port = await freePort();
  const entry = fileURLToPath(new URL('../../src/edge-function/index.ts', import.meta.url));
  const child = spawn('deno', ['run', '--allow-net', '--allow-env', entry], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DENO_SERVE_ADDRESS: `tcp:0.0.0.0:${port}`,
      TYPESENSE_URL: TYPESENSE.url,
      TYPESENSE_API_KEY: TYPESENSE.apiKey,
      TYPESENSE_SYNC_SECRET: secret,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  let exited: number | null = null;
  child.once('exit', (code) => {
    exited = code;
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (exited !== null) throw new Error(`deno exited with ${exited}`);
    const ready = await fetch(`http://localhost:${port}`, { method: 'POST' }).then(
      () => true,
      () => false,
    );
    if (ready) break;
    if (Date.now() > deadline) {
      child.kill();
      throw new Error('Edge Function did not start');
    }
    await sleep(200);
  }
  return {
    url: `http://host.docker.internal:${port}`,
    stop: () => child.kill(),
  };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
