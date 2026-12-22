import { FUNCTION_ENTRYPOINT, FUNCTION_SLUG, functionFiles } from './edge-function/sources.ts';
import {
  type CollectionSchema,
  createTypesenseClient,
  type TypesenseClient,
  type TypesenseConfig,
} from './edge-function/typesense.ts';
import type { ManagementClient } from './management/client.ts';
import { appliedVersions, LATEST_SCHEMA_VERSION, migrate } from './migrations/index.ts';
import uninstallSql from './migrations/uninstall.sql?raw';
import { detectIdColumn, inferCollectionSchema, introspectTable } from './schema.ts';
import { literal, qualifiedTable, type SqlExecutor, textArray } from './sql.ts';
import { VERSION } from './version.ts';

/** Where Postgres sends change batches. */
export type DeliveryTarget =
  | {
      /** Deploy the bundled Edge Function into the project (the self-hosted kit). */
      type: 'edge-function';
      slug?: string;
      /** Defaults to https://<ref>.supabase.co/functions/v1 */
      functionsUrl?: string;
    }
  | {
      /** Any endpoint speaking the same protocol, e.g. a hosted Typesense ingest service. */
      type: 'endpoint';
      url: string;
      secret: string;
    };

export interface ProgressEvent {
  step: string;
  message: string;
}

export interface SyncKitOptions {
  projectRef: string;
  management: ManagementClient;
  typesense: TypesenseConfig;
  /** Runs SQL. Defaults to the Management API, override with a direct connection if preferred. */
  sql?: SqlExecutor;
  onProgress?: (event: ProgressEvent) => void;
}

export interface InstallOptions {
  target?: DeliveryTarget;
  /** pg_cron schedule for retries and backlog, e.g. '10 seconds' or '* * * * *'. */
  schedule?: string;
}

export interface AddTableOptions {
  /** `table` or `schema.table` */
  table: string;
  /** Defaults to the table name. */
  collection?: string;
  /** Defaults to the single-column primary key. */
  idColumn?: string;
  /** Columns to sync. Defaults to every column with a Typesense-compatible type. */
  columns?: string[];
  /** Use this schema instead of inferring one. Only used when the collection doesn't exist. */
  schema?: CollectionSchema;
  /** Enqueue existing rows. Defaults to true. */
  backfill?: boolean;
}

export interface TablePreview {
  table: string;
  collection: string;
  idColumn: string;
  columns: string[];
  skippedColumns: string[];
}

export interface AddTableResult extends TablePreview {
  collectionCreated: boolean;
  backfilled: number;
}

export interface TableStatus {
  source: string;
  source_missing: boolean;
  collection: string;
  pending: number;
  in_flight: number;
  failed: number;
  oldest_event_at: string | null;
  last_error: string | null;
}

export interface SyncStatus {
  installed: boolean;
  incomplete: boolean;
  schemaVersion: number;
  latestSchemaVersion: number;
  installedKitVersion: string | null;
  kitVersion: string;
  tables: TableStatus[];
}

export const SECRET_NAMES = {
  url: 'TYPESENSE_URL',
  apiKey: 'TYPESENSE_API_KEY',
  secret: 'TYPESENSE_SYNC_SECRET',
} as const;

interface Installation {
  installation_id: string;
  configured: boolean;
  target: DeliveryTarget['type'];
  function_slug: string | null;
  function_id: string | null;
  secret_names: string[];
}

// Persist an installation-specific display name on the remote side, so a
// lost deploy response can be recovered before we know the function ID.
function functionName(installation: Installation): string {
  return `typesense-sync-${installation.installation_id}`;
}

function ownsFunction(installation: Installation, fn: { id: string; name: string }): boolean {
  return installation.function_id
    ? installation.function_id === fn.id
    : functionName(installation) === fn.name;
}

/**
 * Installs and manages Supabase → Typesense sync for one project.
 *
 * Everything goes through the Supabase Management API, so the same class serves the
 * CLI (personal access token) and an OAuth integration (OAuthTokenProvider).
 */
export class SyncKit {
  readonly typesense: TypesenseClient;
  readonly #ref: string;
  readonly #management: ManagementClient;
  readonly #sql: SqlExecutor;
  readonly #config: TypesenseConfig;
  readonly #progress: (event: ProgressEvent) => void;

  constructor(options: SyncKitOptions) {
    this.#ref = options.projectRef;
    this.#management = options.management;
    this.#config = options.typesense;
    this.typesense = createTypesenseClient(options.typesense);
    this.#sql = options.sql ?? ((query) => options.management.query(options.projectRef, query));
    this.#progress = options.onProgress ?? (() => {});
  }

  get projectRef(): string {
    return this.#ref;
  }

  sql<T = Record<string, unknown>>(query: string): Promise<T[]> {
    return this.#sql<T>(query);
  }

  async #installation(): Promise<Installation | undefined> {
    const [installation] = await this.#sql<Installation>(
      `select * from typesense_sync.installation
       cross join (select exists (select 1 from typesense_sync.settings) as configured) state`,
    );
    return installation;
  }

  async #requireInstallation(): Promise<Installation> {
    const installation = await this.#installation();
    if (!installation?.configured)
      throw new Error('Complete installation before managing collections');
    return installation;
  }

  async #reserveTarget(target: DeliveryTarget, slug: string | null): Promise<Installation> {
    const existing = await this.#installation();
    if (existing && (existing.target !== target.type || existing.function_slug !== slug)) {
      throw new Error('Uninstall before changing the delivery target or Edge Function slug');
    }
    const names = target.type === 'edge-function' ? Object.values(SECRET_NAMES) : [];
    if (target.type === 'edge-function') {
      const functions = await this.#management.listFunctions(this.#ref);
      const found = functions.find((fn) => fn.slug === slug);
      if (found && (!existing || !ownsFunction(existing, found))) {
        throw new Error(`Edge Function "${slug}" already exists outside this installation`);
      }
      const secrets = await this.#management.listSecrets(this.#ref);
      const conflict = names.find(
        (name) => !existing?.secret_names.includes(name) && secrets.some((s) => s.name === name),
      );
      if (existing?.configured && !secrets.some((s) => s.name === SECRET_NAMES.secret))
        throw new Error('Missing shared function secret. Restore it from Vault or reinstall.');
      if (conflict)
        throw new Error(`Secret "${conflict}" already exists outside this installation`);
    }
    if (!existing) {
      await this.#sql(`
        insert into typesense_sync.installation (target, function_slug, secret_names)
        values (${literal(target.type)}, ${literal(slug)}, ${textArray(names)})
      `);
    }
    const reserved = existing ?? (await this.#installation());
    if (!reserved) throw new Error('Could not reserve installation');
    return reserved;
  }

  /** Installs or upgrades the database objects and the delivery target. Idempotent. */
  async install(options: InstallOptions = {}): Promise<{ endpoint: string; migrations: number[] }> {
    const target = options.target ?? { type: 'edge-function' };

    this.#progress({ step: 'typesense', message: 'Checking Typesense connection' });
    if (!(await this.typesense.health())) throw new Error('Typesense is not ready');

    this.#progress({ step: 'migrate', message: 'Applying database migrations' });
    const applied = await migrate(this.#sql);
    let endpoint: string;
    let secret: string | null;
    if (target.type === 'edge-function') {
      const slug = target.slug ?? FUNCTION_SLUG;
      if (!slug) throw new Error('Missing Edge Function slug');
      const installation = await this.#reserveTarget(target, slug);
      secret = installation.configured ? null : randomSecret();
      this.#progress({ step: 'secrets', message: 'Storing Edge Function secrets' });
      await this.#management.setSecrets(this.#ref, {
        [SECRET_NAMES.url]: this.#config.url,
        [SECRET_NAMES.apiKey]: this.#config.apiKey,
        ...(secret ? { [SECRET_NAMES.secret]: secret } : {}),
      });
      this.#progress({ step: 'function', message: `Deploying Edge Function "${slug}"` });
      const deployed = await this.#management.deployFunction(this.#ref, {
        slug,
        name: functionName(installation),
        entrypoint: FUNCTION_ENTRYPOINT,
        files: [...functionFiles],
        verifyJwt: false,
      });
      if (!deployed.id || deployed.slug !== slug)
        throw new Error('Unexpected Edge Function response');
      await this.#sql(
        `update typesense_sync.installation set function_id = ${literal(deployed.id)}`,
      );
      const base = target.functionsUrl ?? `https://${this.#ref}.supabase.co/functions/v1`;
      endpoint = `${base.replace(/\/+$/, '')}/${slug}`;
    } else {
      await this.#reserveTarget(target, null);
      if (!target.secret) throw new Error('Missing endpoint secret');
      endpoint = target.url;
      secret = target.secret;
    }

    this.#progress({ step: 'configure', message: 'Configuring delivery and cron job' });
    await this.#sql(
      `select typesense_sync.configure(${literal(endpoint)}, ${literal(secret)}, ${literal(VERSION)}, ${literal(options.schedule ?? '10 seconds')})`,
    );

    return { endpoint, migrations: applied };
  }

  /** Read-only, also available before installation. */
  async previewTable(
    options: AddTableOptions,
  ): Promise<TablePreview & { schema: CollectionSchema }> {
    const table = qualifiedTable(options.table);
    const collection = options.collection ?? tableName(options.table);

    this.#progress({ step: 'introspect', message: `Reading columns of ${options.table}` });
    const columns = await introspectTable(this.#sql, options.table);
    if (columns.length === 0) throw new Error(`Table ${options.table} has no columns`);
    const idColumn = options.idColumn ?? detectIdColumn(columns);
    if (!idColumn) {
      throw new Error(`${options.table} has no single-column primary key, pass idColumn`);
    }

    const inferred = inferCollectionSchema(collection, columns, {
      idColumn,
      include: options.columns,
    });

    return {
      table,
      collection,
      idColumn,
      columns: inferred.columns,
      skippedColumns: inferred.skipped,
      schema: options.schema ?? inferred.schema,
    };
  }

  /** Creates the collection if needed, attaches triggers and optionally backfills. */
  async addTable(options: AddTableOptions): Promise<AddTableResult> {
    const { schema, ...preview } = await this.previewTable(options);
    const { table, collection, idColumn, columns } = preview;
    await this.#sql(
      `select typesense_sync.validate_table(${literal(table)}::regclass, ${literal(idColumn)}, ${literal(collection)})`,
    );
    let collectionCreated = false;
    const installation = await this.#requireInstallation();
    const current = await this.typesense.getCollection(collection);
    const [previous] = await this.#sql<{ columns: string[] | null }>(
      `select columns from typesense_sync.tables where source = ${literal(table)}::regclass`,
    );
    const narrowing =
      previous &&
      (previous.columns === null || previous.columns.some((name) => !columns.includes(name)));
    if (narrowing && options.backfill === false)
      throw new Error('Removing synced fields requires a backfill to clear historical documents');
    if (current && current.name !== collection)
      throw new Error(`Collection aliases are not supported. Use "${current.name}" directly`);
    const owner = current?.metadata?.typesense_supabase_sync;
    if (owner !== undefined && owner !== installation.installation_id)
      throw new Error('Collection belongs to another sync installation');
    const missing = (current ?? schema).fields.filter(
      (field) =>
        !field.optional &&
        !('embed' in field) &&
        field.name !== 'id' &&
        !columns.some((name) => field.name === name || field.name.startsWith(`${name}.`)),
    );
    if (missing.length)
      throw new Error(
        `Required collection fields missing: ${missing.map((f) => f.name).join(', ')}. Update the collection schema or rebuild it before syncing.`,
      );
    if (!current) {
      this.#progress({ step: 'collection', message: `Creating collection "${collection}"` });
      await this.typesense.createCollection({
        ...schema,
        name: collection,
        metadata: { ...schema.metadata, typesense_supabase_sync: installation.installation_id },
      });
      collectionCreated = true;
    }

    this.#progress({ step: 'triggers', message: `Attaching triggers to ${options.table}` });
    await this.#sql(
      `select typesense_sync.add_table(${literal(table)}::regclass, ${literal(collection)}, ${literal(idColumn)}, ${textArray(columns)})`,
    );

    const backfilled = options.backfill === false ? 0 : await this.backfill(options.table);

    if (narrowing) await this.waitForIdle({ table: options.table, throwOnFailed: true });
    return { ...preview, collectionCreated, backfilled };
  }

  /** Enqueues every existing row of a synced table. Delivery happens in the background. */
  async backfill(table: string, options: { pageSize?: number } = {}): Promise<number> {
    const pageSize = options.pageSize ?? 5000;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1)
      throw new Error('Invalid backfill page size');
    let after: string | null = null;
    let total = 0;
    for (;;) {
      const rows: { enqueued: number; last_id: string | null }[] = await this.#sql(
        `select * from typesense_sync.backfill(${literal(qualifiedTable(table))}::regclass, ${literal(after)}, ${pageSize})`,
      );
      const page = rows[0];
      if (!page) throw new Error('Missing backfill result');
      if (page.last_id === null) break;
      total += page.enqueued;
      after = page.last_id;
      this.#progress({ step: 'backfill', message: `Enqueued ${total} rows from ${table}` });
    }
    await this.#sql('select typesense_sync.tick()');
    return total;
  }

  async #dropOwnedCollection(name: string, installation: Installation): Promise<void> {
    const collection = await this.typesense.getCollection(name);
    if (!collection) return;
    if (
      collection.name !== name ||
      collection.metadata?.typesense_supabase_sync !== installation.installation_id
    ) {
      this.#progress({
        step: 'collection',
        message: `Keeping externally managed collection "${name}"`,
      });
      return;
    }
    this.#progress({ step: 'collection', message: `Dropping collection "${name}"` });
    await this.typesense.deleteCollection(name);
  }

  async removeTable(table: string, options: { dropCollection?: boolean } = {}): Promise<void> {
    const name = literal(qualifiedTable(table));
    const rows = await this.#sql<{ collection: string; oid: string }>(
      `select collection, source::oid::text as oid from typesense_sync.tables t
       where source = to_regclass(${name}) or (
         not exists (select 1 from pg_class where oid = t.source)
         and parse_ident(source_name) = parse_ident(${name})
       )`,
    );
    if (rows.length > 1) throw new Error('Ambiguous mapping for this table name');
    if (!rows[0]) return;
    const { collection, oid } = rows[0];
    await this.#revokeSearchKeys(collection);
    if (options.dropCollection) {
      await this.#dropOwnedCollection(collection, await this.#requireInstallation());
    }
    await this.#sql(`select typesense_sync.remove_table(${literal(oid)}::oid::regclass)`);
  }

  async status(table?: string): Promise<SyncStatus> {
    const versions = await appliedVersions(this.#sql);
    const schemaVersion = Math.max(0, ...versions);
    if (schemaVersion === 0) {
      return {
        installed: false,
        incomplete: false,
        schemaVersion,
        latestSchemaVersion: LATEST_SCHEMA_VERSION,
        installedKitVersion: null,
        kitVersion: VERSION,
        tables: [],
      };
    }
    const [settings] = await this.#sql<{ kit_version: string }>(
      'select kit_version from typesense_sync.settings',
    );
    const name = table && literal(qualifiedTable(table));
    const where = name
      ? `where (source_missing and parse_ident(source) = parse_ident(${name}))
           or (not source_missing and source = to_regclass(${name})::text)`
      : '';
    const tables = await this.#sql<TableStatus>(
      `select * from typesense_sync.status ${where} order by source`,
    );
    return {
      installed: !!settings,
      incomplete: !settings,
      schemaVersion,
      latestSchemaVersion: LATEST_SCHEMA_VERSION,
      installedKitVersion: settings?.kit_version ?? null,
      kitVersion: VERSION,
      tables: tables.map((row) => ({
        ...row,
        pending: Number(row.pending),
        in_flight: Number(row.in_flight),
        failed: Number(row.failed),
      })),
    };
  }

  /** Delivers outstanding changes now instead of waiting for the cron job. */
  async flush(): Promise<number> {
    const [row] = await this.#sql<{ tick: number }>('select typesense_sync.tick()');
    return Number(row?.tick ?? 0);
  }

  async retryFailed(): Promise<number> {
    const [row] = await this.#sql<{ retry_failed: number }>('select typesense_sync.retry_failed()');
    return Number(row?.retry_failed ?? 0);
  }

  /** Waits until every captured change has been delivered (or has permanently failed). */
  async waitForIdle(
    options: {
      timeoutMs?: number;
      intervalMs?: number;
      table?: string;
      throwOnFailed?: boolean;
    } = {},
  ): Promise<SyncStatus> {
    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    for (;;) {
      const status = await this.status(options.table);
      if (options.table && (!status.tables.length || status.tables.some((t) => t.source_missing))) {
        throw new Error(`${options.table} is no longer synced`);
      }
      if (status.tables.every((t) => t.pending === 0 && t.in_flight === 0)) {
        const failed = status.tables.reduce((sum, t) => sum + t.failed, 0);
        if (options.throwOnFailed && failed > 0) {
          throw new Error(
            `${failed} failed change(s) remain. Check status and run retry after fixing the cause.`,
          );
        }
        return status;
      }
      if (Date.now() > deadline) throw new Error('Timed out waiting for the outbox to drain');
      await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 1000));
    }
  }

  /** Grants access to every indexed row in these synced collections. RLS does not apply. */
  async createSearchKey(collections: string[]): Promise<{ id: number; value: string }> {
    const names = [...new Set(collections)];
    if (!names.length || names.some((name) => !name.trim()))
      throw new Error('Specify a collection');
    const rows = await this.#sql<{ collection: string }>(
      'select collection from typesense_sync.tables',
    );
    const unknown = names.find((name) => !rows.some((row) => row.collection === name));
    if (unknown) throw new Error(`Collection "${unknown}" is not synced by this installation`);
    const { installation_id } = await this.#requireInstallation();
    const description = `Search-only key for ${names.join(', ')} (typesense-supabase-sync ${installation_id})`;
    const key = await this.typesense.createKey({
      description,
      actions: ['documents:search'],
      // Typesense accepts regular expressions here. Treat each name literally.
      collections: names.map((name) => `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
    });
    if (!Number.isSafeInteger(key.id)) throw new Error('Missing Typesense key ID');
    try {
      await this.#sql(`insert into typesense_sync.search_keys (key_id, cluster_url, description, collections)
        values (${key.id}, ${literal(clusterUrl(this.#config.url))}, ${literal(description)}, ${textArray(names)})`);
    } catch (error) {
      await this.typesense.deleteKey(key.id);
      throw error;
    }
    return key;
  }

  async #revokeSearchKeys(collection?: string): Promise<void> {
    const where = collection ? `where ${literal(collection)} = any(collections)` : '';
    const keys = await this.#sql<{
      key_id: number | string;
      cluster_url: string;
      description: string;
    }>(`select key_id, cluster_url, description from typesense_sync.search_keys ${where}`);
    for (const row of keys) {
      const id = Number(row.key_id);
      if (!Number.isSafeInteger(id)) throw new Error('Invalid stored Typesense key ID');
      const key = await this.typesense.getKey(id);
      if (!key && clusterUrl(this.#config.url) !== row.cluster_url) {
        throw new Error(
          `Cannot confirm revocation of search key ${id}. Use the original Typesense URL.`,
        );
      }
      if (key) {
        if (key.id !== id || key.description !== row.description) {
          throw new Error(
            `Search key ${id} does not match this installation. Check the Typesense cluster.`,
          );
        }
        await this.typesense.deleteKey(id);
      }
      await this.#sql(`delete from typesense_sync.search_keys where key_id = ${id}`);
    }
  }

  /** Removes triggers, the schema, the cron job, secrets and the Edge Function. */
  async uninstall(options: { dropCollections?: boolean; slug?: string } = {}): Promise<void> {
    const status = await this.status();
    if (!status.installed && !status.incomplete) return;
    const installation = await this.#installation();
    if (options.slug && options.slug !== installation?.function_slug) {
      throw new Error('Edge Function slug does not match this installation');
    }

    // Keep ownership records until remote cleanup succeeds so uninstall can be retried.
    await this.#revokeSearchKeys();
    if (installation?.target === 'edge-function') {
      this.#progress({ step: 'function', message: 'Deleting Edge Function and secrets' });
      const functions = await this.#management.listFunctions(this.#ref);
      const owned = functions.find((fn) => fn.slug === installation.function_slug);
      if (owned && ownsFunction(installation, owned)) {
        await this.#management.deleteFunction(this.#ref, owned.slug);
      }
      const secrets = await this.#management.listSecrets(this.#ref);
      const names = installation.secret_names.filter((name) =>
        secrets.some((s) => s.name === name),
      );
      if (names.length) await this.#management.deleteSecrets(this.#ref, names);
    }

    if (options.dropCollections && installation) {
      for (const { collection } of status.tables) {
        await this.#dropOwnedCollection(collection, installation);
      }
    }

    this.#progress({ step: 'database', message: 'Removing triggers, cron job and schema' });
    await this.#sql(uninstallSql);
  }
}

function clusterUrl(url: string): string {
  const { origin, pathname } = new URL(url);
  return origin + pathname.replace(/\/+$/, '');
}

function tableName(table: string): string {
  return table.includes('.') ? (table.split('.', 2)[1] ?? table) : table;
}

function randomSecret(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}
