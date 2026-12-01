import { existsSync, readFileSync } from 'node:fs';
import * as p from '@clack/prompts';
import { SyncKit } from '../kit.ts';
import { ManagementClient } from '../management/client.ts';
import { personalAccessToken } from '../management/tokens.ts';
import { USER_AGENT } from '../version.ts';

export const connectionArgs = {
  'project-ref': {
    type: 'string',
    description:
      'Supabase project ref (env: SUPABASE_PROJECT_REF, or the linked Supabase CLI project)',
  },
  'access-token': {
    type: 'string',
    description: 'Supabase personal access token (env: SUPABASE_ACCESS_TOKEN)',
  },
  'typesense-url': {
    type: 'string',
    description: 'Typesense URL, e.g. https://xyz.a1.typesense.net (env: TYPESENSE_URL)',
  },
  'typesense-api-key': {
    type: 'string',
    description: 'Typesense admin API key (env: TYPESENSE_API_KEY)',
  },
  yes: {
    type: 'boolean',
    alias: 'y',
    description: 'Never prompt, fail if something is missing',
  },
} as const;

export interface ConnectionInput {
  'project-ref'?: string;
  'access-token'?: string;
  'typesense-url'?: string;
  'typesense-api-key'?: string;
  yes?: boolean;
}

const interactive = (input: ConnectionInput) => !input.yes && p.isTTY(process.stdout) && !p.isCI();

export function unwrap<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) {
    p.cancel('Cancelled');
    process.exit(1);
  }
  return value as Exclude<T, symbol>;
}

async function resolve(
  input: ConnectionInput,
  value: string | undefined,
  name: string,
  ask: () => Promise<string | symbol>,
): Promise<string> {
  if (value) return value;
  if (!interactive(input)) throw new Error(`Missing ${name}`);
  return unwrap(await ask());
}

const required = (value: string | undefined) => (value?.trim() ? undefined : 'Required');

/** Builds a SyncKit from flags, environment variables and prompts. */
export async function createKit(input: ConnectionInput): Promise<SyncKit> {
  const accessToken = await resolve(
    input,
    input['access-token'] ?? process.env.SUPABASE_ACCESS_TOKEN,
    '--access-token or SUPABASE_ACCESS_TOKEN',
    () =>
      p.password({
        message: 'Supabase personal access token (https://supabase.com/dashboard/account/tokens)',
        validate: required,
      }),
  );

  const management = new ManagementClient({
    token: personalAccessToken(accessToken),
    apiUrl: process.env.SUPABASE_API_URL,
    userAgent: USER_AGENT,
  });

  const projectRef = await resolve(
    input,
    input['project-ref'] ?? process.env.SUPABASE_PROJECT_REF ?? linkedProjectRef(),
    '--project-ref or SUPABASE_PROJECT_REF',
    async () => {
      const projects = await management.listProjects();
      if (projects.length === 0) throw new Error('No Supabase projects found for this token');
      return p.select({
        message: 'Supabase project',
        options: projects.map((project) => ({
          value: project.ref ?? project.id,
          label: project.name,
          hint: `${project.ref ?? project.id} · ${project.region}`,
        })),
      });
    },
  );

  const url = await resolve(
    input,
    input['typesense-url'] ?? process.env.TYPESENSE_URL,
    '--typesense-url or TYPESENSE_URL',
    () =>
      p.text({
        message: 'Typesense URL',
        placeholder: 'https://xyz.a1.typesense.net',
        validate: (value) => {
          try {
            new URL(value ?? '');
          } catch {
            return 'Enter a full URL including https://';
          }
        },
      }),
  );

  const apiKey = await resolve(
    input,
    input['typesense-api-key'] ?? process.env.TYPESENSE_API_KEY,
    '--typesense-api-key or TYPESENSE_API_KEY',
    () => p.password({ message: 'Typesense admin API key', validate: required }),
  );

  return new SyncKit({
    projectRef,
    management,
    typesense: { url, apiKey },
    onProgress: (event) => progress?.message(event.message),
  });
}

let progress: p.SpinnerResult | undefined;

/** Runs a task behind a spinner that shows SyncKit progress messages. */
export async function task<T>(message: string, fn: () => Promise<T>, done?: (result: T) => string) {
  progress = p.spinner();
  progress.start(message);
  try {
    const result = await fn();
    progress.stop(done ? done(result) : message);
    return result;
  } catch (error) {
    progress.error(message);
    throw error;
  } finally {
    progress = undefined;
  }
}

/** Project ref written by `supabase link`. */
function linkedProjectRef(): string | undefined {
  const file = 'supabase/.temp/project-ref';
  return existsSync(file) ? readFileSync(file, 'utf8').trim() || undefined : undefined;
}

export function splitList(value: string | undefined): string[] | undefined {
  const items = value
    ?.split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items?.length ? items : undefined;
}
