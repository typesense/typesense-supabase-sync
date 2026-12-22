import { AuthorizationRevokedError, SupabaseApiError } from './errors.ts';
import { SUPABASE_API_URL } from './oauth.ts';
import type { TokenProvider } from './tokens.ts';

export interface ManagementClientOptions {
  token: TokenProvider;
  apiUrl?: string;
  fetch?: typeof fetch;
  userAgent?: string;
  /** Retries for 429 and 5xx responses. */
  maxRetries?: number;
}

export interface FunctionFile {
  name: string;
  content: string;
}

export interface DeployFunctionOptions {
  slug: string;
  name?: string;
  entrypoint: string;
  files: FunctionFile[];
  verifyJwt?: boolean;
}

export interface Project {
  id: string;
  ref?: string;
  name: string;
  organization_id: string;
  region: string;
  status: string;
}

type Method = 'GET' | 'POST' | 'DELETE' | 'PATCH';

/**
 * Minimal Supabase Management API client covering what the sync needs.
 * Works in any runtime with `fetch` (Node, Deno, Workers), so the same code can
 * run in a CLI or behind an OAuth integration.
 */
export class ManagementClient {
  readonly #apiUrl: string;
  readonly #fetch: typeof fetch;

  constructor(private readonly options: ManagementClientOptions) {
    this.#apiUrl = options.apiUrl ?? SUPABASE_API_URL;
    this.#fetch = options.fetch ?? ((...args) => fetch(...args));
  }

  /** Scope: projects:read */
  listProjects(): Promise<Project[]> {
    return this.request('GET', '/v1/projects');
  }

  /** Scope: projects:read */
  getProject(ref: string): Promise<Project> {
    return this.request('GET', `/v1/projects/${enc(ref)}`);
  }

  /** Scope: database:write (database:read for read-only queries). */
  query<T = Record<string, unknown>>(
    ref: string,
    sql: string,
    options: { readOnly?: boolean } = {},
  ): Promise<T[]> {
    return this.request('POST', `/v1/projects/${enc(ref)}/database/query`, {
      json: { query: sql, ...(options.readOnly ? { read_only: true } : {}) },
    });
  }

  /** Scope: secrets:write */
  async setSecrets(ref: string, secrets: Record<string, string>): Promise<void> {
    const body = Object.entries(secrets).map(([name, value]) => ({ name, value }));
    await this.request('POST', `/v1/projects/${enc(ref)}/secrets`, { json: body });
  }

  /** Scope: secrets:write */
  async deleteSecrets(ref: string, names: string[]): Promise<void> {
    await this.request('DELETE', `/v1/projects/${enc(ref)}/secrets`, { json: names });
  }

  /** Scope: secrets:read */
  listSecrets(ref: string): Promise<{ name: string }[]> {
    return this.request('GET', `/v1/projects/${enc(ref)}/secrets`);
  }

  /** Scope: edge_functions:read */
  listFunctions(ref: string): Promise<{ id: string; slug: string; name: string }[]> {
    return this.request('GET', `/v1/projects/${enc(ref)}/functions`);
  }

  /** Scope: edge_functions:write. Bundling happens on Supabase's side. */
  deployFunction(
    ref: string,
    options: DeployFunctionOptions,
  ): Promise<{ id: string; slug: string; version: number }> {
    const form = new FormData();
    form.set(
      'metadata',
      JSON.stringify({
        name: options.name ?? options.slug,
        entrypoint_path: options.entrypoint,
        verify_jwt: options.verifyJwt ?? false,
      }),
    );
    for (const file of options.files) {
      form.append('file', new Blob([file.content], { type: 'application/typescript' }), file.name);
    }
    return this.request(
      'POST',
      `/v1/projects/${enc(ref)}/functions/deploy?slug=${enc(options.slug)}`,
      { form },
    );
  }

  /** Scope: edge_functions:write */
  async deleteFunction(ref: string, slug: string): Promise<void> {
    await this.request('DELETE', `/v1/projects/${enc(ref)}/functions/${enc(slug)}`, {
      allow404: true,
    });
  }

  async request<T>(
    method: Method,
    path: string,
    init: { json?: unknown; form?: FormData; allow404?: boolean } = {},
  ): Promise<T> {
    const maxRetries = this.options.maxRetries ?? 3;
    let refreshed = false;

    for (let attempt = 0; ; attempt++) {
      const token = await this.options.token.getAccessToken();
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
      };
      if (this.options.userAgent) headers['user-agent'] = this.options.userAgent;
      let body: BodyInit | undefined;
      if (init.form) body = init.form;
      else if (init.json !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(init.json);
      }

      const res = await this.#fetch(new URL(path, this.#apiUrl), { method, headers, body });
      const text = await res.text();
      const data = parse(text);

      if (res.ok) return data as T;
      if (res.status === 404 && init.allow404) return undefined as T;

      if (res.status === 401) {
        if (!refreshed && this.options.token.refresh && (await this.options.token.refresh())) {
          refreshed = true;
          continue;
        }
        throw new AuthorizationRevokedError(res.status, method, path, data);
      }

      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        await sleep(retryDelay(res, attempt));
        continue;
      }

      throw new SupabaseApiError(res.status, method, path, data);
    }
  }
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

function parse(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function retryDelay(res: Response, attempt: number): number {
  const retryAfter = Number(res.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter, 60) * 1000;
  return Math.min(500 * 2 ** attempt, 10_000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
