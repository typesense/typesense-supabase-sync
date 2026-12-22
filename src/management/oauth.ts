import { AuthorizationRevokedError, SupabaseApiError } from './errors.ts';
import type { TokenProvider } from './tokens.ts';

export const SUPABASE_API_URL = 'https://api.supabase.com';

/**
 * Management API scopes the sync needs. Scopes are configured on the OAuth app,
 * not requested per authorization, so changing them forces users to re-authorize.
 */
export const REQUIRED_OAUTH_SCOPES = {
  'database:write': 'Install the sync schema, triggers and cron job',
  'secrets:read': 'Check for conflicting Edge Function secrets',
  'secrets:write': 'Store the Typesense credentials for the Edge Function',
  'edge_functions:read': 'Check Edge Function ownership',
  'edge_functions:write': 'Deploy the sync Edge Function (not needed with an external target)',
  'projects:read': 'List projects for a project picker',
} as const;

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  apiUrl?: string;
  fetch?: typeof fetch;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export async function createPkcePair(): Promise<PkcePair> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

export function createState(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(24)));
}

export function buildAuthorizeUrl(
  config: Pick<OAuthClientConfig, 'clientId' | 'redirectUri' | 'apiUrl'>,
  params: { state: string; codeChallenge: string; organizationSlug?: string },
): string {
  const url = new URL('/v1/oauth/authorize', config.apiUrl ?? SUPABASE_API_URL);
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (params.organizationSlug) url.searchParams.set('organization_slug', params.organizationSlug);
  return url.toString();
}

export function exchangeCode(
  config: OAuthClientConfig,
  params: { code: string; codeVerifier: string },
): Promise<OAuthTokens> {
  return requestTokens(config, {
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: config.redirectUri,
    code_verifier: params.codeVerifier,
  });
}

export function refreshTokens(
  config: OAuthClientConfig,
  refreshToken: string,
): Promise<OAuthTokens> {
  return requestTokens(config, { grant_type: 'refresh_token', refresh_token: refreshToken });
}

async function requestTokens(
  config: OAuthClientConfig,
  form: Record<string, string>,
): Promise<OAuthTokens> {
  const fetchFn = config.fetch ?? fetch;
  const path = '/v1/oauth/token';
  const res = await fetchFn(new URL(path, config.apiUrl ?? SUPABASE_API_URL), {
    method: 'POST',
    headers: {
      authorization: `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: new URLSearchParams(form),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const ErrorClass =
      res.status === 400 || res.status === 401 ? AuthorizationRevokedError : SupabaseApiError;
    throw new ErrorClass(res.status, 'POST', path, body);
  }
  const { access_token, refresh_token, expires_in } = body as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };
  return {
    accessToken: access_token,
    refreshToken: refresh_token,
    expiresAt: Date.now() + expires_in * 1000,
  };
}

export interface OAuthTokenProviderOptions {
  client: OAuthClientConfig;
  tokens: OAuthTokens;
  /** Persist rotated tokens (encrypted). Refresh tokens are single use. */
  onTokens?: (tokens: OAuthTokens) => void | Promise<void>;
  /** Refresh this many milliseconds before expiry. */
  skewMs?: number;
}

/** Access tokens for an OAuth-authorized organization, refreshed on demand. */
export class OAuthTokenProvider implements TokenProvider {
  #tokens: OAuthTokens;
  #pending: Promise<OAuthTokens> | undefined;

  constructor(private readonly options: OAuthTokenProviderOptions) {
    this.#tokens = options.tokens;
  }

  get tokens(): OAuthTokens {
    return this.#tokens;
  }

  async getAccessToken(): Promise<string> {
    if (Date.now() >= this.#tokens.expiresAt - (this.options.skewMs ?? 60_000)) {
      await this.#refresh();
    }
    return this.#tokens.accessToken;
  }

  async refresh(): Promise<boolean> {
    await this.#refresh();
    return true;
  }

  #refresh(): Promise<OAuthTokens> {
    this.#pending ??= (async () => {
      try {
        const tokens = await refreshTokens(this.options.client, this.#tokens.refreshToken);
        this.#tokens = tokens;
        await this.options.onTokens?.(tokens);
        return tokens;
      } finally {
        this.#pending = undefined;
      }
    })();
    return this.#pending;
  }
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}
