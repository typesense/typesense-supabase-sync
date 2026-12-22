# typesense-supabase-sync

Backfill [Supabase](https://supabase.com) Postgres tables into [Typesense](https://typesense.org), then sync inserts, updates and deletes within seconds with automatic retries.

## Quick start

You'll need Node.js 22+, a Supabase project and [personal access token](https://supabase.com/dashboard/account/tokens), and the URL and admin key for [Typesense Cloud](https://cloud.typesense.org) or a self-hosted server.

**Supabase Row Level Security (RLS) doesn't apply in Typesense.** The default sync copies every row and supported column. For private data, limit columns, keep the parent key private and issue [scoped search keys](https://typesense.org/docs/latest/api/api-keys.html#generate-scoped-search-key) server-side with enforced user or tenant filters.

```bash
# Interactive setup
npx typesense-supabase-sync init

# Or specify a table and columns (ID always included)
npx typesense-supabase-sync init --tables public.products --columns title,description,price
```

`init` prompts for credentials, project and tables. Review the fields before confirming. The kit enables `pg_net` and `pg_cron`, configures Vault, installs the `typesense_sync` schema and triggers, deploys the `typesense-sync` Edge Function, creates missing collections and queues existing rows.

Check progress with `npx typesense-supabase-sync status`. Optionally run `npx typesense-supabase-sync search-key products` to grant search access to every indexed row and field. **Share this key with browsers only for public data.**

## CLI

Run `npx typesense-supabase-sync <command>`. Separate list values with commas. Use `add` for per-table column selections.

| Command                                       | Purpose                                                     |
| --------------------------------------------- | ----------------------------------------------------------- |
| `init [--tables a,b] [--columns x,y]`         | Install and optionally sync tables                          |
| `add <table> [--columns x,y] [--no-backfill]` | Set `--collection name` and `--id-column key` if needed     |
| `status [--json]`                             | Show backlog, failures and last error per table             |
| `backfill <table> [--wait]`                   | Reindex rows. `--wait` exits nonzero on failure             |
| `retry`                                       | Retry changes that reached the attempt limit                |
| `search-key <collections>`                    | Print a new search-only key                                 |
| `upgrade`                                     | Apply pending migrations in order and redeploy the function |
| `remove <table> [--drop-collection]`          | Stop syncing one table                                      |
| `uninstall [--drop-collections]`              | Remove the installation                                     |

For all commands, flags override environment variables. The CLI also detects projects linked with `supabase link`.

| Flag                  | Environment variable    |
| --------------------- | ----------------------- |
| `--project-ref`       | `SUPABASE_PROJECT_REF`  |
| `--access-token`      | `SUPABASE_ACCESS_TOKEN` |
| `--typesense-url`     | `TYPESENSE_URL`         |
| `--typesense-api-key` | `TYPESENSE_API_KEY`     |

`--yes` skips prompts. Non-interactive `init`, `add` and `uninstall` require it. Unknown options and extra arguments fail before API calls. `init` and `upgrade` accept `--schedule` (default `10 seconds`) and `--functions-url` (base URL).

## Schema mapping

Each table gets its own collection, named after the table by default. Use `--collection` to distinguish same-named tables across schemas. Aliases and collections marked for another installation are rejected.

The single-column primary key becomes a string `id`. Use `--id-column` to override it or handle missing or composite keys. The chosen column must be `NOT NULL` with an immediate, non-partial, single-column unique index. Choosing another column omits the original `id`. Timestamp IDs use UTC.

| Postgres                                           | Inferred Typesense field        |
| -------------------------------------------------- | ------------------------------- |
| `text`, `varchar`, `char`, `citext`, `uuid`, enums | `string`                        |
| `int2`, `int4`                                     | `int32`                         |
| `int8`                                             | `int64`                         |
| `float4`, `float8`, `numeric`                      | `float`                         |
| `bool`                                             | `bool`                          |
| `date`, `timestamp`, `timestamptz`                 | `int64` (sortable Unix seconds) |
| `json`, `jsonb`                                    | `string`                        |
| Arrays of supported types                          | `type[]`                        |

Nullable and JSON fields are optional. The kit omits `null` values and skips unsupported types including `bytea`, `tsvector` and PostGIS types.

- **JSON fields** keep strings as-is, convert numbers and booleans to text and serialize objects and arrays as JSON strings. For consistent nested shapes, pre-create an `object` or `object[]` field with `enable_nested_fields: true`.
- **Bigints** stay exact through import, including arrays. JavaScript clients may round large integers when parsing JSON. Use `string` for exact identifiers.
- **Custom collections** support facets, sorting and embeddings. Create yours before `add`. Conversion follows destination types, including `timestamptz` to `int64` and numeric strings to `float`.

## Changes and recovery

| Situation                                | Action                                                                                                                                                                                                |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status --json` shows `incomplete: true` | Rerun `init` with the original settings or run `uninstall`.                                                                                                                                           |
| New columns                              | Update the collection schema if needed, then rerun `add` to include them.                                                                                                                             |
| Fewer columns                            | Update or rebuild the collection if omitted fields are required. Removing fields with `add --columns` requires a backfill and waits for delivery. Restrict search until you verify sensitive changes. |
| Table, collection or ID changes          | Run `remove` before dropping a table, switching collections or changing the ID column, its name or constraints.                                                                                       |
| `source_missing: true`                   | Run `remove` with the original table name from `status --json` before syncing its replacement.                                                                                                        |

Delivery is **at least once**. A timed-out write can still finish in Typesense. Backfill repairs existing rows only. The kit skips `TRUNCATE`. To clear stale documents after truncation or missed deletes, recreate the collection and backfill.

## How sync works

```mermaid
flowchart LR
  T[(Postgres table)] -- row trigger --> O[(typesense_sync.outbox)]
  O -- pg_net on commit / pg_cron --> F[Edge Function]
  F -- bulk upsert / delete by ID --> TS[(Typesense)]
  F -. per-event results .-> O
```

1. An `AFTER` row trigger skips unchanged documents and replaces pending or failed events per ID. Capture errors roll back the write.
2. A statement trigger dispatches the oldest eligible event per ID. Only committed requests leave Postgres. Dispatch failures stay queued.
3. The function upserts in bulk via JSONL and deletes by ID. Each batch gets 85% of the configured `pg_net` timeout, capped at 25 seconds.
4. Cron reads responses, removes successes and retries failures, timeouts and lost requests with exponential backoff. Hourly, it clears its own completed runs older than seven days from `cron.job_run_details`.

Backfills take shared row locks per page, which can briefly delay edits and deletes. Reduce the 5,000-row default with `kit.backfill('products', { pageSize: 500 })`.

<details>
<summary>Credentials, ownership and cleanup</summary>

- Vault stores the function URL and shared secret. The Edge Function reads that secret and Typesense credentials from function secrets. With `verify_jwt = false`, it checks the shared secret on every request. `anon` and `authenticated` cannot access `typesense_sync`.
- Setup rejects unrecognized sync schemas and conflicting triggers, functions or secrets. The function display name includes the installation ID for recovery after lost deployment responses. The saved function ID then establishes ownership. Upgrades preserve the secret.
- Uninstall before changing delivery targets or slugs. Cleanup uses saved function IDs, slugs, secret names and Vault IDs without cascading. Drop flags only delete collections with this installation's `metadata.typesense_supabase_sync` marker.
- Postgres tracks generated key IDs, cluster URLs, descriptions and collections. `remove` revokes matching keys, including multi-collection keys. `uninstall` revokes all remaining tracked keys even for retained collections. Keys created outside the kit remain valid.

</details>

## Library

`SyncKit` powers the CLI. It uses `fetch` and bundles SQL and function sources as strings, so installs need no filesystem.

```ts
import { ManagementClient, personalAccessToken, SyncKit } from 'typesense-supabase-sync';

const env = process.env;
const token = personalAccessToken(env.SUPABASE_ACCESS_TOKEN!);
const kit = new SyncKit({
  projectRef: env.SUPABASE_PROJECT_REF!,
  management: new ManagementClient({ token }),
  typesense: { url: env.TYPESENSE_URL!, apiKey: env.TYPESENSE_API_KEY! },
});

await kit.install();
await kit.addTable({ table: 'public.products', columns: ['title', 'description', 'price'] });
console.log(await kit.status());
```

<details>
<summary>OAuth and custom delivery endpoints</summary>

Each [Supabase Management API](https://supabase.com/docs/reference/api/introduction) request uses a `TokenProvider`. For a [Supabase OAuth app](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration), configure `REQUIRED_OAUTH_SCOPES`. Edge Function deployments need read/write access to functions and secrets for ownership checks, deployment and cleanup. External endpoints need neither scope group.

```ts
import * as sync from 'typesense-supabase-sync';

const client = { clientId, clientSecret, redirectUri: 'https://example.com/supabase/callback' };
const pkce = await sync.createPkcePair();
const state = sync.createState();
const url = sync.buildAuthorizeUrl(client, { state, codeChallenge: pkce.challenge });

// Save state and pkce.verifier in the session, then redirect to url.
// In the callback, verify state before exchanging the code.
const tokens = await sync.exchangeCode(client, { code, codeVerifier: pkce.verifier });
await saveEncrypted(tokens);

const token = new sync.OAuthTokenProvider({ client, tokens, onTokens: saveEncrypted });
const management = new sync.ManagementClient({ token });
const kit = new sync.SyncKit({ projectRef, management, typesense });
await kit.install({
  target: { type: 'endpoint', url: 'https://ingest.example.com/supabase', secret },
});
```

Load saved tokens from encrypted storage on later requests. Tokens refresh before expiry and once after a `401`. Handle `AuthorizationRevokedError` by requesting reauthorization.

For a custom endpoint, use `createHandler` or reply with HTTP 2xx and JSON such as `{"processed":1,"failed":[{"id":42,"error":"invalid field"}]}`. Count only successes in `processed`. Include each failure's unique outbox event ID and message. Invalid or incomplete responses retry the whole batch.

</details>

## Development

```bash
bun install
docker compose --env-file /dev/null up -d --wait
bun run test                     # Unit tests
bun run build && bun run test:cli # Packaged CLI
bun run test:integration         # Postgres → pg_net → Deno → Typesense
bun run typecheck                # TypeScript and Deno
bun run lint
```

Integration tests ignore application URLs and credentials. They require loopback services, the Compose test marker and an unused sync schema. Override both Compose and tests with `SYNC_TEST_POSTGRES_PORT`, `SYNC_TEST_TYPESENSE_PORT` and `SYNC_TEST_TYPESENSE_API_KEY`. For the default test key, unset `TYPESENSE_API_KEY` in the shell.

Add new SQL files in `src/migrations`. Never edit a released migration.

## License

[Apache-2.0](LICENSE)
