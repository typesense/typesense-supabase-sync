# typesense-supabase-sync

Keep [Typesense](https://typesense.org) collections in sync with [Supabase](https://supabase.com) Postgres tables. Inserts, updates and deletes are captured by triggers and delivered to Typesense within seconds, with retries.

```bash
npx typesense-supabase-sync init
```

**Supabase Row Level Security does not apply in Typesense.** The default sync includes all rows and all supported columns. For private or multi-tenant data, restrict the columns and generate [scoped search keys](https://typesense.org/docs/latest/api/api-keys.html#generate-scoped-search-key) on your server with enforced filters. Keep the parent key private.

`init` asks for a Supabase access token, a project, your Typesense URL and admin key, and the tables to sync. It previews the fields before making changes. After confirmation it performs the following steps.

1. Installs a `typesense_sync` schema with triggers, an outbox table and a `pg_cron` job.
2. Deploys the `typesense-sync` Edge Function and stores the Typesense credentials as function secrets.
3. Creates a Typesense collection per table, with a schema inferred from the table's columns.
4. Backfills existing rows.

To sync a subset of columns, pass `--columns`. The identifier is always included. Use `add` separately when you need different columns per table.

```bash
npx typesense-supabase-sync init --tables public.products --columns title,description,price
```

Creating a search key is a separate action. Run `npx typesense-supabase-sync search-key products` to grant search access to every record in the collection. Only distribute this key directly to browsers when all indexed data is public.

## How it works

```mermaid
flowchart LR
  T[(your table)] -- row trigger --> O[(typesense_sync.outbox)]
  O -- pg_net on commit / pg_cron --> F[Edge Function]
  F -- import / delete --> TS[(Typesense)]
  F -. per-event results .-> O
```

- **Capture.** An `AFTER INSERT OR UPDATE OR DELETE` trigger writes each change to `typesense_sync.outbox`. A newer change replaces any undelivered one for the same row. Updates that don't touch synced columns are ignored.
- **Dispatch.** A statement-level trigger sends the transaction's changes with `pg_net`. The HTTP request is only queued if the transaction commits, so rolled-back writes never reach Typesense.
- **Acknowledge.** The Edge Function upserts in bulk (JSONL import) and deletes by id, then replies with any events that failed. Every few seconds the cron job reads the `pg_net` responses, deletes delivered events, and reschedules failures with exponential backoff. Requests that time out or get lost are retried as well.
- **Ordering.** The outbox dispatches the oldest pending event for each document first. The Edge Function shares a single deadline across a batch, capped at 25 seconds and 85% of the configured pg_net timeout.
- **Backfill.** Each page locks its source rows for reading while it queues the documents. Concurrent edits or deletes may briefly wait for that page. Use a smaller `pageSize` with `kit.backfill()` on busy tables.
- **Cron history.** Once an hour the sync job removes its own completed runs older than seven days from `cron.job_run_details`.

If dispatch fails, the change stays in the outbox for the cron job. Capture runs in the same transaction as the application write. A capture error rolls back that write to prevent silent data loss. Remove the sync before dropping or renaming an ID column or changing its constraints.

## Requirements

- A Supabase project. `pg_net`, `pg_cron` and Vault are enabled automatically.
- A [Supabase personal access token](https://supabase.com/dashboard/account/tokens).
- A Typesense server or [Typesense Cloud](https://cloud.typesense.org) cluster, and an admin API key.
- Node.js 22+.

## CLI

Every command accepts `--project-ref`, `--access-token`, `--typesense-url` and `--typesense-api-key`, or reads `SUPABASE_PROJECT_REF`, `SUPABASE_ACCESS_TOKEN`, `TYPESENSE_URL` and `TYPESENSE_API_KEY`. Inside a directory linked with `supabase link`, the project ref is picked up automatically. Pass `--yes` to disable prompts. Non-interactive `init`, `add` and `uninstall` require it. Unknown options and extra positional arguments fail before any API calls.

| Command                                                                    | Description                                         |
| -------------------------------------------------------------------------- | --------------------------------------------------- |
| `init [--tables a,b] [--columns x,y]`                                      | Install into a project and optionally sync tables   |
| `add <table> [--collection] [--id-column] [--columns a,b] [--no-backfill]` | Sync a table                                        |
| `remove <table> [--drop-collection]`                                       | Stop syncing a table                                |
| `backfill <table> [--wait]`                                                | Re-index rows. `--wait` exits nonzero on failures   |
| `status [--json]`                                                          | Backlog, failures and the last error per table      |
| `retry`                                                                    | Retry changes that exhausted their attempts         |
| `upgrade`                                                                  | Apply new migrations and redeploy the Edge Function |
| `search-key <collections>`                                                 | Create a search-only API key                        |
| `uninstall [--drop-collections]`                                           | Remove everything from the project                  |

## Schema mapping

Use one physical collection per source table. Collection aliases and collections marked as owned by another installation are rejected. For tables with the same name in different schemas, use `add --collection` to give each a distinct collection. Remove an existing mapping before changing its collection or document ID.

When removing columns with `add --columns`, the kit requires a backfill and waits for delivery. If the collection still requires an omitted field, update the collection schema or rebuild the collection first. For sensitive changes, restrict search access until you verify the stored documents. A backfill only updates rows that still exist in Postgres.

Remove a mapping before dropping its table. If the table is already gone, `status` shows the original name and `source_missing: true` in JSON. Run `remove` with that name before syncing a recreated table. Rebuild the collection if you need to clear old documents.

The kit marks collections it creates with an installation ID in `metadata.typesense_supabase_sync`. The `--drop-collection` and `--drop-collections` options only delete collections with that installation's marker. Pre-existing collections are preserved.

When the collection doesn't exist, it is created from the table's columns. The single-column primary key becomes the document `id` (as a string). Use `--id-column` for tables without one. The column must be `NOT NULL` and have an immediate, non-partial unique index on that column alone. If you select another column as the identifier, the original `id` field is omitted.

| Postgres                                           | Typesense                        |
| -------------------------------------------------- | -------------------------------- |
| `text`, `varchar`, `char`, `citext`, `uuid`, enums | `string`                         |
| `int2`, `int4`                                     | `int32`                          |
| `int8`                                             | `int64`                          |
| `float4`, `float8`, `numeric`                      | `float`                          |
| `bool`                                             | `bool`                           |
| `date`, `timestamp`, `timestamptz`                 | `int64` (Unix seconds, sortable) |
| `json`, `jsonb`                                    | `string`                         |
| arrays of the above                                | `type[]`                         |

Other types, such as `bytea`, `tsvector` and PostGIS types, are skipped. To control the schema yourself (facets, sorting, embeddings), create the collection before running `add`. Values are converted using the collection's field types, so `timestamptz` columns can target `int64` fields and numeric strings can target `float`.

JSON columns can contain different shapes in each row. With an inferred schema, the kit keeps strings as text, converts numbers and booleans to text and serializes arrays and objects as JSON strings. For nested search on consistently shaped objects, pre-create a collection with `enable_nested_fields: true` and an `object` or `object[]` field.

Nullable columns and JSON columns become optional fields, and `null` values are omitted from documents. Timestamp identifiers use UTC for both backfills and live changes.

The Edge Function preserves exact `bigint` values, including arrays. JavaScript search clients can round integers beyond the safe range when parsing JSON. Use a string field in a custom collection for identifiers that clients must read exactly.

## Using it as a library

The CLI is a thin wrapper around `SyncKit`, which works in any runtime with `fetch`:

```ts
import { ManagementClient, personalAccessToken, SyncKit } from 'typesense-supabase-sync';

const kit = new SyncKit({
  projectRef: 'abcdefghijklmnop',
  management: new ManagementClient({
    token: personalAccessToken(process.env.SUPABASE_ACCESS_TOKEN!),
  }),
  typesense: { url: 'https://xyz.a1.typesense.net', apiKey: process.env.TYPESENSE_API_KEY! },
});

await kit.install();
await kit.addTable({ table: 'public.products', columns: ['name', 'description', 'price'] });
console.log(await kit.status());
```

### OAuth integrations

All project changes go through the [Supabase Management API](https://supabase.com/docs/reference/api/introduction), and every call takes its token from a `TokenProvider`. Moving from a personal access token to a [Supabase OAuth app](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration) only means swapping the provider:

```ts
import {
  buildAuthorizeUrl,
  createPkcePair,
  createState,
  exchangeCode,
  ManagementClient,
  OAuthTokenProvider,
  SyncKit,
} from 'typesense-supabase-sync';

const client = { clientId, clientSecret, redirectUri: 'https://example.com/supabase/callback' };

// 1. Redirect the user (keep `pkce.verifier` and `state` in their session)
const pkce = await createPkcePair();
const state = createState();
const authorizeUrl = buildAuthorizeUrl(client, { state, codeChallenge: pkce.challenge });

// 2. In the callback
const tokens = await exchangeCode(client, { code, codeVerifier: pkce.verifier });

// 3. Later, with tokens loaded from (encrypted) storage
const token = new OAuthTokenProvider({ client, tokens, onTokens: saveEncrypted });
const kit = new SyncKit({ projectRef, management: new ManagementClient({ token }), typesense });
await kit.install({
  target: { type: 'endpoint', url: 'https://ingest.example.com/supabase', secret },
});
```

- Tokens are refreshed before they expire, and once more after a `401`. When that fails, `AuthorizationRevokedError` is thrown, which means the user revoked access.
- `REQUIRED_OAUTH_SCOPES` lists the scopes to configure on the OAuth app. The Edge Function target needs read and write access to functions and secrets so it can check ownership before deploying or removing resources. An external endpoint needs neither.
- With `target: { type: 'endpoint' }`, the database delivers to a URL you host instead of the bundled Edge Function. That endpoint has to speak the same protocol, so `createHandler` from this package can serve it as-is.
- A successful endpoint response must be HTTP 2xx with JSON such as `{"processed":1,"failed":[{"id":42,"error":"invalid field"}]}`. Count only successful events in `processed`. Each failure must include its unique outbox event ID and error message. An incomplete or invalid response retries the whole batch.
- Edge Function sources and SQL migrations are bundled as strings, so installs need no filesystem access.

## Security

- Row Level Security doesn't apply in Typesense. Only sync columns that are safe to search, or use [scoped search keys](https://typesense.org/docs/latest/api/api-keys.html#generate-scoped-search-key) to filter per user or tenant.
- The Typesense admin key is stored as an Edge Function secret. The function URL and shared secret are stored in Vault.
- Installation refuses an unrecognized `typesense_sync` schema, conflicting trigger or function names, and conflicting secrets. Uninstall removes kit objects without cascading into unrelated database objects. It uses the saved function ID, slug, secret names and Vault IDs. Changing delivery targets or slugs requires uninstalling first.
- The kit records generated search key IDs, cluster addresses, descriptions and collection names in Postgres. Removing a table revokes every key issued by the kit for that collection, including multi-collection keys. Uninstall revokes all remaining tracked keys, even when you keep the collections. Keys created outside the kit are left alone.
- The Edge Function is deployed with `verify_jwt = false` and only accepts requests carrying the shared secret.
- `anon` and `authenticated` have no access to the `typesense_sync` schema.

## Recovering an interrupted installation

If `status --json` shows `incomplete: true`, rerun `init` with the original settings to resume, or use `uninstall` to clean up. The function display name contains the installation ID so the kit can recognize a deployment whose response was lost. Once recorded, the function ID determines ownership. Ordinary upgrades keep the existing shared secret.

## Limitations

- `TRUNCATE` isn't captured. Run `backfill` after recreating the collection.
- New columns aren't synced automatically. Run `add` again to pick them up, after updating the collection schema if needed.
- Composite primary keys need `--id-column` pointing at a unique column.
- Delivery is at least once. A timeout can occur after Typesense accepts a write. Aborting a request cannot cancel work already accepted by the server. If late writes cause drift, backfill affected records or rebuild the collection to clear stale deletions.

## Development

```bash
bun install
docker compose --env-file /dev/null up -d --wait   # Disposable Postgres and Typesense
bun run test               # unit tests
bun run build && bun run test:cli  # exercise the packaged CLI
bun run test:integration   # Postgres → pg_net → Edge Function (Deno) → Typesense
bun run typecheck          # tsc + deno check
bun run lint
```

Integration tests only connect to loopback services. They require the test marker from `compose.yml` and an unused sync schema. They ignore application URLs and credentials. Use `SYNC_TEST_POSTGRES_PORT`, `SYNC_TEST_TYPESENSE_PORT` and `SYNC_TEST_TYPESENSE_API_KEY` to override the defaults for both Compose and the tests. When using the default test key, leave `TYPESENSE_API_KEY` unset in the shell.

Database changes ship as new files in `src/migrations`. Never edit a released migration. `upgrade` applies pending migrations in order.

## License

Apache-2.0
