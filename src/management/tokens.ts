/**
 * Supplies access tokens for the Supabase Management API.
 *
 * The sync kit uses a personal access token, an OAuth integration uses
 * {@link OAuthTokenProvider}. Everything else is shared.
 */
export interface TokenProvider {
  getAccessToken(): Promise<string>;
  /** Called after a 401. Return true if a fresh token is available and the request should be retried. */
  refresh?(): Promise<boolean>;
}

/** A personal access token (`sbp_...`) or any other long-lived token. */
export function personalAccessToken(token: string): TokenProvider {
  if (!token) throw new Error('A Supabase access token is required');
  return { getAccessToken: async () => token };
}
