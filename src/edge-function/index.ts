// Supabase Edge Function entrypoint (Deno). Deployed by `typesense-supabase-sync`.
// Secrets: TYPESENSE_URL, TYPESENSE_API_KEY, TYPESENSE_SYNC_SECRET.

import { createHandler } from './handler.ts';

let handler: ((req: Request) => Promise<Response>) | undefined;

Deno.serve((req) => {
  const typesenseUrl = Deno.env.get('TYPESENSE_URL');
  const typesenseApiKey = Deno.env.get('TYPESENSE_API_KEY');
  const secret = Deno.env.get('TYPESENSE_SYNC_SECRET');
  if (!typesenseUrl || !typesenseApiKey || !secret) {
    return Response.json({ error: 'missing function secrets' }, { status: 500 });
  }
  handler ??= createHandler({ typesenseUrl, typesenseApiKey, secret });
  return handler(req);
});
