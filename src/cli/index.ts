#!/usr/bin/env node
import { type ParseArgsConfig, parseArgs } from 'node:util';
import * as p from '@clack/prompts';
import { type ArgsDef, defineCommand, runCommand, runMain } from 'citty';
import type { AddTableOptions, SyncKit, SyncStatus } from '../kit.ts';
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

const accessWarning =
  'Supabase RLS does not apply in Typesense. A search key can read every row and field in its collections. Use server-generated scoped keys for private or multi-tenant data.';

async function reviewTables(
  kit: SyncKit,
  tables: string[],
  args: {
    collection?: string;
    'id-column'?: string;
    columns?: string;
    backfill?: boolean;
    yes?: boolean;
  },
): Promise<AddTableOptions[] | null> {
  const columns = splitList(args.columns);
  if (args.columns !== undefined && !columns) throw new Error('Specify at least one column');
  if (!tables.length) return [];
  p.log.warn(accessWarning);
  const plans: AddTableOptions[] = [];
  const destinations = new Set<string>();
  for (const table of tables) {
    const preview = await kit.previewTable({
      table,
      collection: args.collection,
      idColumn: args['id-column'],
      columns,
    });
    const { collection, idColumn, skippedColumns } = preview;
    if (destinations.has(collection))
      throw new Error(`Duplicate collection "${collection}". Use add --collection for each table.`);
    destinations.add(collection);
    const fields = [`${idColumn} → id`, ...preview.columns];
    p.log.info(`${table} → ${collection}\n${fields.join(', ')}`);
    if (skippedColumns.length)
      p.log.warn(`Skipped unsupported columns · ${skippedColumns.join(', ')}`);
    // Pin the reviewed list even if another column is added during installation.
    plans.push({ table, collection, idColumn, columns: preview.columns, backfill: args.backfill });
  }
  if (!args.yes) {
    const ok = unwrap(
      await p.confirm({ message: 'Copy these columns to Typesense?', initialValue: false }),
    );
    if (!ok) {
      p.cancel('Cancelled before making changes');
      return null;
    }
  }
  return plans;
}

async function addTable(kit: SyncKit, options: AddTableOptions) {
  await task(
    `Syncing ${options.table}`,
    () => kit.addTable(options),
    (r) => `Syncing ${options.table} → ${r.collection} (${r.backfilled} rows queued for backfill)`,
  );
}

function printStatus(status: SyncStatus) {
  if (status.incomplete) {
    p.log.warn('Installation incomplete. Run init again to resume, or uninstall to clean up.');
    return;
  }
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
    if (t.source_missing) {
      p.log.error(
        `${t.source} → ${t.collection} · source dropped. Remove the mapping before re-adding it.`,
      );
      continue;
    }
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
    columns: tableArgs.columns,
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

    const plans = await reviewTables(kit, tables ?? [], args);
    if (!plans) return;

    await task(
      'Installing',
      () =>
        kit.install({
          schedule: args.schedule,
          target: { type: 'edge-function', functionsUrl: args['functions-url'] },
        }),
      (r) => `Installed, delivering to ${r.endpoint}`,
    );

    for (const plan of plans) await addTable(kit, plan);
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
    const plans = await reviewTables(kit, [args.table], args);
    if (plans?.[0]) await addTable(kit, plans[0]);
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
    console.error(accessWarning);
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

const commands = {
  init,
  add,
  remove,
  backfill,
  status,
  retry,
  upgrade,
  'search-key': searchKey,
  uninstall,
};

const main = defineCommand({
  meta: {
    name: 'typesense-supabase-sync',
    version: VERSION,
    description: 'Keep Typesense collections in sync with Supabase tables',
  },
  subCommands: commands,
});

// Citty accepts unknown options and surplus positionals. Validate the raw
// command before prompting or making any API calls, especially for --columns.
function validateArgs([name, ...args]: string[]) {
  if (!name || !Object.hasOwn(commands, name)) throw new Error('Expected a valid command');
  const command = commands[name as keyof typeof commands];
  const options: NonNullable<ParseArgsConfig['options']> = {};
  let count = 0;
  for (const [key, arg] of Object.entries(command.args as ArgsDef)) {
    if (arg.type === 'positional') count++;
    else
      options[key] = {
        type: arg.type === 'boolean' ? 'boolean' : 'string',
        ...(key === 'yes' ? { short: 'y' } : {}),
      };
  }
  if ('backfill' in options) options['no-backfill'] = { type: 'boolean' };
  const { positionals, values } = parseArgs({
    args,
    options,
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== count)
    throw new Error(`Expected ${count} positional argument(s) for ${name}`);
  if (Object.values(values).some((value) => typeof value === 'string' && !value.trim())) {
    throw new Error('Missing option value');
  }
  if (
    ['init', 'add', 'uninstall'].includes(name) &&
    !values.yes &&
    (!p.isTTY(process.stdin) || !p.isTTY(process.stdout) || p.isCI())
  ) {
    throw new Error('Pass --yes to confirm in non-interactive mode');
  }
}

const argv = process.argv.slice(2);
const wantsHelp =
  argv.length === 0 || argv.some((arg) => ['-h', '--help', '-v', '--version'].includes(arg));

if (wantsHelp) {
  await runMain(main);
} else {
  try {
    validateArgs(argv);
    await runCommand(main, { rawArgs: argv });
  } catch (error) {
    p.log.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
