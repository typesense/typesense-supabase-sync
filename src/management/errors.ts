export class SupabaseApiError extends Error {
  override name = 'SupabaseApiError';

  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly body: unknown,
  ) {
    super(`Supabase Management API ${method} ${path} failed with ${status}: ${describe(body)}`);
  }
}

/**
 * The access token was rejected even after a refresh. For OAuth integrations this
 * usually means the user revoked the app, so stored tokens should be discarded.
 */
export class AuthorizationRevokedError extends SupabaseApiError {
  override name = 'AuthorizationRevokedError';
}

function describe(body: unknown): string {
  if (typeof body === 'string') return body.slice(0, 500);
  if (body && typeof body === 'object' && 'message' in body) return String(body.message);
  return JSON.stringify(body)?.slice(0, 500) ?? 'unknown error';
}
