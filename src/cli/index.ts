#!/usr/bin/env node
import * as p from '@clack/prompts';
import { defineCommand, runCommand, runMain } from 'citty';
import type { AddTableResult, SyncKit, SyncStatus } from '../kit.ts';
import { VERSION } from '../version.ts';
import { connectionArgs, createKit, splitList, task, unwrap } from './context.ts';

const tableArgs = {
  collection: { type: 'string', description: 'Typesense collection name (default: table name)' },
  'id-column': { type: 'string', description: 'Column used as document id (default: primary key)' },
  columns: {
    type: 'string',
    description: 'Comma-separated columns to sync (default: all supported)',
  },
} as const;

async function addTable(
  kit: SyncKit,
  table: string,
  args: { collection?: string; 'id-column'?: string; columns?: string; backfill?: boolean },
): Promise<AddTableResult> {
  const result = await task(
    `Syncing ${table}`,
    () =>
      kit.addTable({
        table,
        collection: args.collection,
        idColumn: args['id-column'],
        columns: splitList(args.columns),
        backfill: args.backfill,
      }),
    (r) => `Syncing ${table} → ${r.collection} (${r.backfilled} rows queued for backfill)`,
  );
  if (result.skippedColumns.length > 0) {
    p.log.warn(`Skipped columns without a Typesense type: ${result.skippedColumns.join(', ')}`);
  }
  return result;
}

function printStatus(status: SyncStatus) {
  if (!status.installed) {
    p.log.warn('Not installed. Run `typesense-supabase-sync init`.');
    return;
  }
  if (
    status.installedKitVersion !== status.kitVersion ||
    status.schemaVersion < status.latestSchemaVersion
  ) {
    p.log.warn(
      `Installed version ${status.installedKitVersion} (schema v${status.schemaVersion}), this CLI is ${status.kitVersion} (schema v${status.latestSchemaVersion}). Run \`typesense-supabase-sync upgrade\`.`,
    );
  }
  if (status.tables.length === 0) {
    p.log.info('No tables synced yet. Run `typesense-supabase-sync add <table>`.');
    return;
  }
  for (const t of status.tables) {
    const lines = [
      `pending ${t.pending} · in flight ${t.in_flight} · failed ${t.failed}`,
      t.oldest_event_at ? `oldest change ${t.oldest_event_at}` : 'up to date',
      t.last_error ? `last error: ${t.last_error}` : undefined,
    ].filter(Boolean);
    const log = t.failed > 0 ? p.log.error : t.last_error ? p.log.warn : p.log.success;
    log(`${t.source} → ${t.collection}\n${lines.join('\n')}`);
  }
}

const init = defineCommand({
  meta: { name: 'init', description: 'Install the sync into a Supabase project and add tables' },
  args: {
    ...connectionArgs,
    tables: { type: 'string', description: 'Comma-separated tables to sync, e.g. public.products' },
    schedule: {
      type: 'string',
      description: 'pg_cron schedule for retries',
      default: '10 seconds',
    },
    'functions-url': {
      type: 'string',
      description: 'Edge Functions base URL (default: hosted project URL)',
    },
  },
  async run({ args }) {
    p.intro(`typesense-supabase-sync ${VERSION}`);
    const kit = await createKit(args);

    await task(
      'Installing',
      () =>
        kit.install({
          schedule: args.schedule,
          target: { type: 'edge-function', functionsUrl: args['functions-url'] },
        }),
      (r) => `Installed, delivering to ${r.endpoint}`,
    );

    let tables = splitList(args.tables);
    if (!tables && !args.yes && p.isTTY(process.stdout)) {
      const answer = unwrap(
        await p.text({
          message: 'Tables to sync (comma-separated, leave empty to skip)',
          placeholder: 'public.products',
        }),
      );
      tables = splitList(answer);
    }

    const collections: string[] = [];
    for (const table of tables ?? []) {
      collections.push((await addTable(kit, table, {})).collection);
    }

    if (collections.length > 0) {
      const key = await kit.createSearchKey(collections);
      p.note(
        `${key.value}\n\nSearch-only for: ${collections.join(', ')}. Safe to use in the browser.`,
        'Search API key',
      );
    }
    p.outro('Done. Check progress with `typesense-supabase-sync status`.');
  },
});

const upgrade = defineCommand({
  meta: { name: 'upgrade', description: 'Apply new migrations and redeploy the Edge Function' },
  args: {
    ...connectionArgs,
    schedule: {
      type: 'string',
      description: 'pg_cron schedule for retries',
      default: '10 seconds',
    },
    'functions-url': { type: 'string', description: 'Edge Functions base URL' },
  },
  async run({ args }) {
    const kit = await createKit(args);
    await task(
      'Upgrading',
      () =>
        kit.install({
          schedule: args.schedule,
          target: { type: 'edge-function', functionsUrl: args['functions-url'] },
        }),
      (r) =>
        r.migrations.length > 0
          ? `Upgraded to ${VERSION}, applied migrations ${r.migrations.join(', ')}`
          : `Up to date (${VERSION})`,
    );
  },
});

const add = defineCommand({
  meta: { name: 'add', description: 'Sync a table into a Typesense collection' },
  args: {
    table: {
      type: 'positional',
      description: 'Table name, e.g. products or shop.products',
      required: true,
    },
    ...tableArgs,
    backfill: {
      type: 'boolean',
      description: 'Index existing rows (use --no-backfill to skip)',
      default: true,
    },
    ...connectionArgs,
  },
  async run({ args }) {
    const kit = await createKit(args);
    await addTable(kit, args.table, args);
  },
});

const remove = defineCommand({
  meta: { name: 'remove', description: 'Stop syncing a table' },
  args: {
    table: { type: 'positional', required: true },
    'drop-collection': {
      type: 'boolean',
      description: 'Also delete the collection if created by this installation',
    },
    ...connectionArgs,
  },
  async run({ args }) {
    const kit = await createKit(args);
    await task(`Removing ${args.table}`, () =>
      kit.removeTable(args.table, { dropCollection: args['drop-collection'] }),
    );
  },
});

const backfill = defineCommand({
  meta: { name: 'backfill', description: 'Re-index every row of a synced table' },
  args: {
    table: { type: 'positional', required: true },
    wait: { type: 'boolean', description: 'Wait until all rows are delivered' },
    ...connectionArgs,
  },
  async run({ args }) {
    const kit = await createKit(args);
    await task(
      `Backfilling ${args.table}`,
      () => kit.backfill(args.table),
      (n) => `Queued ${n} rows`,
    );
    if (args.wait) {
      await task('Delivering', () =>
        kit.waitForIdle({ table: args.table, throwOnFailed: true, timeoutMs: 3_600_000 }),
      );
    }
  },
});

const status = defineCommand({
  meta: { name: 'status', description: 'Show sync backlog and errors' },
  args: { ...connectionArgs, json: { type: 'boolean', description: 'Print JSON' } },
  async run({ args }) {
    const kit = await createKit(args);
    const result = await kit.status();
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else printStatus(result);
  },
});

const retry = defineCommand({
  meta: { name: 'retry', description: 'Retry changes that exhausted their delivery attempts' },
  args: connectionArgs,
  async run({ args }) {
    const kit = await createKit(args);
    const count = await kit.retryFailed();
    await kit.flush();
    p.log.success(`Retrying ${count} failed change(s)`);
  },
});

const searchKey = defineCommand({
  meta: { name: 'search-key', description: 'Create a search-only API key for collections' },
  args: {
    collections: { type: 'positional', description: 'Comma-separated collections', required: true },
    ...connectionArgs,
  },
  async run({ args }) {
    const kit = await createKit(args);
    const key = await kit.createSearchKey(splitList(args.collections) ?? []);
    console.log(key.value);
  },
});

const uninstall = defineCommand({
  meta: {
    name: 'uninstall',
    description: 'Remove triggers, schema, cron job, secrets and the Edge Function',
  },
  args: {
    ...connectionArgs,
    'drop-collections': {
      type: 'boolean',
      description: 'Also delete synced collections created by this installation',
    },
  },
  async run({ args }) {
    const kit = await createKit(args);
    if (!args.yes) {
      const ok = unwrap(
        await p.confirm({
          message: `Remove typesense-supabase-sync from project ${kit.projectRef}?${args['drop-collections'] ? ' Kit-created collections will be deleted.' : ''}`,
          initialValue: false,
        }),
      );
      if (!ok) return;
    }
    await task('Uninstalling', () => kit.uninstall({ dropCollections: args['drop-collections'] }));
  },
});

const main = defineCommand({
  meta: {
    name: 'typesense-supabase-sync',
    version: VERSION,
    description: 'Keep Typesense collections in sync with Supabase tables',
  },
  subCommands: {
    init,
    add,
    remove,
    backfill,
    status,
    retry,
    upgrade,
    'search-key': searchKey,
    uninstall,
  },
});

const argv = process.argv.slice(2);
const wantsHelp =
  argv.length === 0 || argv.some((arg) => ['-h', '--help', '-v', '--version'].includes(arg));

if (wantsHelp) {
  await runMain(main);
} else {
  try {
    await runCommand(main, { rawArgs: argv });
  } catch (error) {
    p.log.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
