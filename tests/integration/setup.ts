import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { ManagementClient } from '../../src/management/client.ts';
import { personalAccessToken } from '../../src/management/tokens.ts';
import type { SqlExecutor } from '../../src/sql.ts';

// Services from compose.yml
export const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:54329/postgres';
export const TYPESENSE = {
  url: process.env.TYPESENSE_URL ?? 'http://localhost:8108',
  apiKey: process.env.TYPESENSE_API_KEY ?? 'xyz',
};
/** How the database container reaches services on the host. */
export const HOST_FROM_DATABASE = process.env.HOST_FROM_DATABASE ?? 'host.docker.internal';
/** How the Edge Function reaches Typesense. */
export const TYPESENSE_FROM_FUNCTION = process.env.TYPESENSE_FROM_FUNCTION ?? TYPESENSE.url;

export function connect() {
  const db = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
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
      ...process.env,
      DENO_SERVE_ADDRESS: `tcp:0.0.0.0:${port}`,
      TYPESENSE_URL: TYPESENSE_FROM_FUNCTION,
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
    if (Date.now() > deadline) throw new Error('Edge Function did not start');
    await sleep(200);
  }
  return {
    url: `http://${HOST_FROM_DATABASE}:${port}`,
    stop: () => child.kill(),
  };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
