import { describe, expect, it } from '@rstest/core';
import { ManagementClient } from '../../src/management/client.ts';
import { AuthorizationRevokedError, SupabaseApiError } from '../../src/management/errors.ts';
import {
  buildAuthorizeUrl,
  createPkcePair,
  OAuthTokenProvider,
} from '../../src/management/oauth.ts';
import { personalAccessToken } from '../../src/management/tokens.ts';

type Call = { url: string; init: RequestInit };

function mockFetch(responses: Array<() => Response>) {
  const calls: Call[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return next();
  }) as typeof fetch;
  return { fn, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('ManagementClient', () => {
  it('runs SQL with a bearer token', async () => {
    const { fn, calls } = mockFetch([() => json([{ ok: 1 }], 201)]);
    const client = new ManagementClient({ token: personalAccessToken('sbp_x'), fetch: fn });

    const rows = await client.query('abc', 'select 1 as ok');

    expect(rows).toEqual([{ ok: 1 }]);
    expect(calls[0]?.url).toBe('https://api.supabase.com/v1/projects/abc/database/query');
    expect(new Headers(calls[0]?.init.headers).get('authorization')).toBe('Bearer sbp_x');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ query: 'select 1 as ok' });
  });

  it('retries rate limited requests', async () => {
    const { fn, calls } = mockFetch([
      () => new Response('slow down', { status: 429, headers: { 'retry-after': '0' } }),
      () => json([]),
    ]);
    const client = new ManagementClient({ token: personalAccessToken('t'), fetch: fn });
    await client.listProjects();
    expect(calls).toHaveLength(2);
  });

  it('throws typed errors', async () => {
    const { fn } = mockFetch([() => json({ message: 'nope' }, 400)]);
    const client = new ManagementClient({ token: personalAccessToken('t'), fetch: fn });
    await expect(client.query('abc', 'select')).rejects.toThrow(SupabaseApiError);
  });

  it('refreshes OAuth tokens once on 401, then reports revocation', async () => {
    const { fn, calls } = mockFetch([
      () => json({ message: 'expired' }, 401),
      () => json({ access_token: 'a2', refresh_token: 'r2', expires_in: 3600 }),
      () => json({ message: 'revoked' }, 401),
    ]);
    const rotated: string[] = [];
    const token = new OAuthTokenProvider({
      client: { clientId: 'id', clientSecret: 'secret', redirectUri: 'http://x', fetch: fn },
      tokens: { accessToken: 'a1', refreshToken: 'r1', expiresAt: Date.now() + 3_600_000 },
      onTokens: (t) => {
        rotated.push(t.refreshToken);
      },
    });
    const client = new ManagementClient({ token, fetch: fn });

    await expect(client.listProjects()).rejects.toThrow(AuthorizationRevokedError);
    expect(rotated).toEqual(['r2']);
    expect(new Headers(calls[2]?.init.headers).get('authorization')).toBe('Bearer a2');
    expect(String(calls[1]?.init.body)).toContain('grant_type=refresh_token');
  });

  it('refreshes expired OAuth tokens before the request', async () => {
    const { fn, calls } = mockFetch([
      () => json({ access_token: 'a2', refresh_token: 'r2', expires_in: 3600 }),
      () => json([]),
    ]);
    const token = new OAuthTokenProvider({
      client: { clientId: 'id', clientSecret: 'secret', redirectUri: 'http://x', fetch: fn },
      tokens: { accessToken: 'a1', refreshToken: 'r1', expiresAt: Date.now() - 1 },
    });
    await new ManagementClient({ token, fetch: fn }).listProjects();
    expect(calls[0]?.url).toBe('https://api.supabase.com/v1/oauth/token');
    expect(new Headers(calls[1]?.init.headers).get('authorization')).toBe('Bearer a2');
  });
});

describe('OAuth helpers', () => {
  it('builds a PKCE authorize URL', async () => {
    const pkce = await createPkcePair();
    const url = new URL(
      buildAuthorizeUrl(
        { clientId: 'cid', redirectUri: 'http://localhost:3000/callback' },
        { state: 's', codeChallenge: pkce.challenge, organizationSlug: 'acme' },
      ),
    );
    expect(url.pathname).toBe('/v1/oauth/authorize');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('organization_slug')).toBe('acme');
    expect(pkce.challenge).toMatch(/^[\w-]{43}$/);
  });
});
