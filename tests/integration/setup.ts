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

/** Management API stand-in that accepts every call. The database is reached directly. */
export function fakeManagement() {
  const calls: string[] = [];
  const client = new ManagementClient({
    token: personalAccessToken('sbp_test'),
    fetch: async (input, init) => {
      calls.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);
      return Response.json({});
    },
  });
  return { client, calls };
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
