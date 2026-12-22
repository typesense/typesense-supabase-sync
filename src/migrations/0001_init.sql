-- typesense-supabase-sync: outbox-based change capture delivered with pg_net.
--
-- Changes are captured into typesense_sync.outbox by row triggers, dispatched in
-- batches to an HTTP endpoint (the sync Edge Function or a hosted ingest
-- endpoint) and removed once the endpoint acknowledges them. A pg_cron job
-- collects pg_net responses, retries failures with backoff and dispatches backlog.

-- The initial migration owns a fresh namespace or fails atomically.
create schema typesense_sync;
create table typesense_sync.migrations (
  version int primary key,
  name text not null,
  applied_at timestamptz not null default now()
);
comment on table typesense_sync.migrations is 'typesense-supabase-sync';

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

-- Record ownership before deploying to allow cleanup after a partial install.
create table typesense_sync.installation (
  id boolean primary key default true check (id),
  installation_id uuid not null default gen_random_uuid(),
  target text not null check (target in ('edge-function', 'endpoint')),
  function_slug text,
  function_id text,
  secret_names text[] not null,
  check ((target = 'edge-function') = (function_slug is not null))
);

create table typesense_sync.settings (
  id boolean primary key default true check (id),
  kit_version text not null,
  endpoint_id uuid not null,
  secret_id uuid not null,
  cron_job_id bigint not null,
  last_cron_cleanup timestamptz,
  batch_size int not null default 250 check (batch_size > 0),
  max_batches int not null default 8 check (max_batches > 0),
  max_attempts int not null default 20 check (max_attempts > 0),
  request_timeout_ms int not null default 30000 check (request_timeout_ms > 0)
);

create table typesense_sync.tables (
  source regclass primary key,
  source_name text not null,
  collection text not null unique,
  id_column text not null,
  columns text[],
  created_at timestamptz not null default now()
);

-- Store identifiers only. Plaintext key values never go through Postgres.
create table typesense_sync.search_keys (
  key_id bigint primary key,
  cluster_url text not null,
  description text not null,
  collections text[] not null check (cardinality(collections) > 0)
);

create table typesense_sync.outbox (
  id bigint generated always as identity primary key,
  collection text not null,
  document_id text not null,
  op text not null check (op in ('upsert', 'delete')),
  document jsonb,
  status text not null default 'pending' check (status in ('pending', 'in_flight', 'failed')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  request_id bigint,
  dispatched_at timestamptz,
  last_error text,
  xact_id xid8 not null default pg_current_xact_id(),
  created_at timestamptz not null default now()
);

create index outbox_document_idx on typesense_sync.outbox (collection, document_id, id);
create index outbox_due_idx on typesense_sync.outbox (next_attempt_at, id) where status = 'pending';
create index outbox_request_idx on typesense_sync.outbox (request_id) where status = 'in_flight';
create index outbox_xact_idx on typesense_sync.outbox (xact_id) where status = 'pending';

alter table typesense_sync.installation enable row level security;
alter table typesense_sync.settings enable row level security;
alter table typesense_sync.tables enable row level security;
alter table typesense_sync.search_keys enable row level security;
alter table typesense_sync.outbox enable row level security;

-- Document shape -------------------------------------------------------------

-- Project before converting to jsonb. Even an excluded json column may contain
-- values that jsonb cannot represent. Only quoted identifiers enter this query.
create function typesense_sync.build_document(p_row anyelement, p_id_column text, p_columns text[])
returns jsonb
language plpgsql stable
set search_path = ''
set timezone = 'UTC'
as $$
declare
  v_fields text;
  v_doc jsonb;
begin
  if p_columns is null then
    v_doc := to_jsonb(p_row);
  else
    select string_agg(format('($1).%I', col), ', ') into v_fields
    from unnest(array_append(p_columns, p_id_column)) col;
    execute format('select to_jsonb(projected.*) from (select %s) projected', v_fields)
      into v_doc using p_row;
  end if;
  return (v_doc - p_id_column) || jsonb_build_object('id', v_doc ->> p_id_column);
end;
$$;

-- Capture --------------------------------------------------------------------

-- Newer events supersede undelivered ones for the same document.
create function typesense_sync.enqueue(
  p_collection text, p_document_id text, p_op text, p_document jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from typesense_sync.outbox
  where collection = p_collection and document_id = p_document_id and status in ('pending', 'failed');

  insert into typesense_sync.outbox (collection, document_id, op, document)
  values (p_collection, p_document_id, p_op, p_document);
$$;

-- Row trigger. Arguments: collection, id column, optional column list ('{a,b}').
create function typesense_sync.capture()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_collection text := tg_argv[0];
  v_id_column text := tg_argv[1];
  v_columns text[] := case when tg_nargs > 2 then tg_argv[2]::text[] end;
  v_old jsonb;
  v_new jsonb;
begin
  if tg_op <> 'INSERT' then
    v_old := typesense_sync.build_document(old, v_id_column, v_columns);
  end if;
  if tg_op <> 'DELETE' then
    v_new := typesense_sync.build_document(new, v_id_column, v_columns);
  end if;

  if v_old is not null and (v_new is null or v_old ->> 'id' is distinct from v_new ->> 'id') then
    perform typesense_sync.enqueue(v_collection, v_old ->> 'id', 'delete', null);
  end if;

  if v_new is not null and v_new is distinct from v_old then
    perform typesense_sync.enqueue(v_collection, v_new ->> 'id', 'upsert', v_new);
  end if;

  return null;
end;
$$;

-- Delivery -------------------------------------------------------------------

create function typesense_sync.backoff(p_attempts int)
returns interval
language sql immutable
set search_path = ''
as $$
  select make_interval(secs => least(power(2, greatest(p_attempts, 1)), 600))
$$;

-- Sends due outbox rows in batches. Only the oldest undelivered event of a
-- document is eligible, so a document never has two requests in flight.
create function typesense_sync.dispatch(
  p_max_batches int default null,
  p_current_transaction_only boolean default false
)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  s typesense_sync.settings;
  v_url text;
  v_secret text;
  v_ids bigint[];
  v_body jsonb;
  v_request_id bigint;
  v_sent int := 0;
begin
  select * into s from typesense_sync.settings where id;
  if not found then
    return 0;
  end if;

  select decrypted_secret into v_url from vault.decrypted_secrets where id = s.endpoint_id;
  select decrypted_secret into v_secret from vault.decrypted_secrets where id = s.secret_id;
  if v_url is null or v_secret is null then
    return 0;
  end if;

  for i in 1..coalesce(p_max_batches, s.max_batches) loop
    select array_agg(c.id) into v_ids
    from (
      select o.id
      from typesense_sync.outbox o
      where o.status = 'pending'
        and o.next_attempt_at <= now()
        and (not p_current_transaction_only or o.xact_id = pg_current_xact_id())
        and not exists (
          select 1
          from typesense_sync.outbox p
          where p.collection = o.collection
            and p.document_id = o.document_id
            and p.id < o.id
            and p.status in ('pending', 'in_flight')
        )
      order by o.id
      limit s.batch_size
      for update of o skip locked
    ) c;

    exit when v_ids is null;

    -- A failed predecessor can survive a backfill or finish its final attempt
    -- while a newer write is being captured. Retire it before sending the newer
    -- version so a later manual retry cannot reverse that write.
    delete from typesense_sync.outbox older
    using typesense_sync.outbox newer
    where newer.id = any (v_ids)
      and older.collection = newer.collection and older.document_id = newer.document_id
      and older.id < newer.id and older.status = 'failed';

    select jsonb_build_object(
      'events',
      jsonb_agg(
        jsonb_build_object(
          'id', o.id,
          'collection', o.collection,
          'op', o.op,
          'document_id', o.document_id,
          'document', o.document
        )
        order by o.id
      )
    )
    into v_body
    from typesense_sync.outbox o
    where o.id = any (v_ids);

    v_request_id := net.http_post(
      url := v_url,
      body := v_body,
      headers := jsonb_build_object(
        'content-type', 'application/json',
        'x-typesense-sync-secret', coalesce(v_secret, ''),
        'x-typesense-sync-timeout-ms', s.request_timeout_ms::text,
        'x-typesense-sync-version', s.kit_version
      ),
      timeout_milliseconds := s.request_timeout_ms
    );

    update typesense_sync.outbox
    set status = 'in_flight',
        request_id = v_request_id,
        dispatched_at = now(),
        attempts = attempts + 1
    where id = any (v_ids);

    v_sent := v_sent + cardinality(v_ids);
  end loop;

  return v_sent;
end;
$$;

create function typesense_sync.reschedule(p_ids bigint[], p_error text)
returns void
language sql
security definer
set search_path = ''
as $$
  -- A newer full upsert or delete supersedes this failed attempt.
  delete from typesense_sync.outbox o
  where o.id = any (p_ids) and o.status = 'in_flight'
    and exists (
      select 1 from typesense_sync.outbox n
      where n.collection = o.collection and n.document_id = o.document_id and n.id > o.id
    );

  update typesense_sync.outbox o
  set status = case when o.attempts >= s.max_attempts then 'failed' else 'pending' end,
      next_attempt_at = now() + typesense_sync.backoff(o.attempts),
      request_id = null,
      last_error = left(p_error, 2000)
  from typesense_sync.settings s
  where o.id = any (p_ids) and o.status = 'in_flight';
$$;

-- A valid receipt accounts for every submitted event exactly once. Return null
-- for an invalid response, including an empty body or a non-JSON success page.
create function typesense_sync.ack_failures(p_content text, p_ids bigint[])
returns jsonb
language plpgsql immutable strict
set search_path = ''
as $$
declare
  v_reply jsonb;
  v_failed jsonb;
  v_count int;
begin
  v_reply := p_content::jsonb;
  v_failed := v_reply -> 'failed';
  if jsonb_typeof(v_failed) is distinct from 'array' then
    return null;
  end if;

  select count(distinct e ->> 'id') into v_count
  from jsonb_array_elements(v_failed) e
  where jsonb_typeof(e -> 'id') = 'number'
    and e ->> 'id' = any(p_ids::text[])
    and jsonb_typeof(e -> 'error') = 'string';

  if v_count <> jsonb_array_length(v_failed)
     or v_reply -> 'processed' is distinct from to_jsonb(cardinality(p_ids) - v_count) then
    return null;
  end if;
  return v_failed;
exception when data_exception then
  return null;
end;
$$;

-- Applies pg_net responses: acknowledged rows are deleted, failures are retried.
create function typesense_sync.collect()
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  f record;
  v_failed jsonb;
  v_ids bigint[];
  v_done int := 0;
  v_count int;
begin
  for r in
    select h.id, h.status_code, h.timed_out, h.error_msg, h.content
    from net._http_response h
    where h.id in (select o.request_id from typesense_sync.outbox o where o.status = 'in_flight')
  loop
    select array_agg(o.id) into v_ids
    from typesense_sync.outbox o
    where o.request_id = r.id and o.status = 'in_flight';

    if r.status_code between 200 and 299 and not coalesce(r.timed_out, false) and r.error_msg is null then
      v_failed := typesense_sync.ack_failures(r.content, v_ids);
      if v_failed is null then
        perform typesense_sync.reschedule(v_ids, 'invalid acknowledgment from endpoint');
        continue;
      end if;

      for f in
        select (e ->> 'id')::bigint as id, e ->> 'error' as error
        from jsonb_array_elements(v_failed) e
      loop
        perform typesense_sync.reschedule(array[f.id], f.error);
      end loop;

      delete from typesense_sync.outbox o where o.id = any (v_ids) and o.status = 'in_flight';
      get diagnostics v_count = row_count;
      v_done := v_done + v_count;
    else
      perform typesense_sync.reschedule(
        v_ids,
        coalesce(
          r.error_msg,
          case when r.timed_out then 'request timed out' end,
          format('HTTP %s: %s', r.status_code, left(r.content, 500))
        )
      );
    end if;
  end loop;

  -- Requests that left the queue but never produced a response.
  perform typesense_sync.reschedule(array_agg(o.id), 'no response from endpoint')
  from typesense_sync.outbox o, typesense_sync.settings s
  where o.status = 'in_flight'
    and o.dispatched_at < now() - make_interval(secs => s.request_timeout_ms / 1000.0 + 300)
    and not exists (select 1 from net._http_response h where h.id = o.request_id)
    and not exists (select 1 from net.http_request_queue q where q.id = o.request_id)
  having count(*) > 0;

  return v_done;
end;
$$;

create function typesense_sync.prune_cron_history()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job_id bigint;
begin
  update typesense_sync.settings
  set last_cron_cleanup = now()
  where last_cron_cleanup is null or last_cron_cleanup < now() - interval '1 hour'
  returning cron_job_id into v_job_id;
  if found then
    begin
      delete from cron.job_run_details
      where jobid = v_job_id and username = current_user
        and end_time < now() - interval '7 days';
    exception when insufficient_privilege or undefined_table then
      raise warning 'typesense_sync: unable to prune cron history: %', sqlerrm;
    end;
  end if;
end;
$$;

create function typesense_sync.tick()
returns int
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not pg_try_advisory_xact_lock(hashtext('typesense_sync.tick')) then
    return 0;
  end if;
  perform typesense_sync.collect();
  perform typesense_sync.prune_cron_history();
  return typesense_sync.dispatch();
end;
$$;

-- Statement trigger: sends this transaction's changes right away. pg_net only
-- queues the request when the transaction commits. Never fails the write.
create function typesense_sync.kick()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    perform typesense_sync.dispatch(null, true);
  exception when others then
    raise warning 'typesense_sync: dispatch failed, the cron job will retry: %', sqlerrm;
  end;
  return null;
end;
$$;

-- Management -----------------------------------------------------------------

create function typesense_sync.configure(
  p_endpoint text,
  p_secret text,
  p_kit_version text,
  p_schedule text default '10 seconds'
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_endpoint_id uuid;
  v_secret_id uuid;
begin
  if exists (
    select 1 from cron.job j
    where j.jobname = 'typesense-sync' and j.username = current_user
      and not exists (select 1 from typesense_sync.settings where cron_job_id = j.jobid)
  ) then
    raise exception 'A cron job named typesense-sync already exists';
  end if;
  select endpoint_id, secret_id into v_endpoint_id, v_secret_id from typesense_sync.settings for update;
  if found then
    perform vault.update_secret(v_endpoint_id, p_endpoint);
    -- A redeploy keeps the shared secret on both sides, even if deployment fails.
    if p_secret is not null then
      perform vault.update_secret(v_secret_id, p_secret);
    end if;
  else
    if p_secret is null or p_secret = '' then
      raise exception 'A shared secret is required';
    end if;
    v_endpoint_id := vault.create_secret(p_endpoint, 'typesense_sync_endpoint', 'typesense-supabase-sync');
    v_secret_id := vault.create_secret(p_secret, 'typesense_sync_secret', 'typesense-supabase-sync');
  end if;

  insert into typesense_sync.settings (id, kit_version, endpoint_id, secret_id, cron_job_id)
  values (true, p_kit_version, v_endpoint_id, v_secret_id,
    cron.schedule('typesense-sync', p_schedule, 'select typesense_sync.tick()'))
  on conflict (id) do update
  set kit_version = excluded.kit_version, cron_job_id = excluded.cron_job_id;
end;
$$;

create function typesense_sync.validate_table(p_table regclass, p_id_column text, p_collection text)
returns void
language plpgsql stable
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1
    from pg_attribute a
    join pg_index i on i.indrelid = a.attrelid and i.indkey[0] = a.attnum
    where a.attrelid = p_table and a.attname = p_id_column
      and a.attnum > 0 and not a.attisdropped and a.attnotnull
      and i.indisunique and i.indimmediate and i.indisvalid and i.indisready
      and i.indnkeyatts = 1 and i.indpred is null and i.indexprs is null
  ) then
    raise exception 'Document id "%" on % must be NOT NULL with an immediate, non-partial, single-column UNIQUE index', p_id_column, p_table;
  end if;
  if exists (
    select 1 from pg_trigger
    where tgrelid = p_table and (
      (tgname = 'typesense_sync_capture' and tgfoid <> 'typesense_sync.capture()'::regprocedure)
      or (tgname = 'typesense_sync_kick' and tgfoid <> 'typesense_sync.kick()'::regprocedure)
    )
  ) then
    raise exception 'A sync trigger name on % is already in use outside this installation', p_table;
  end if;
  if exists (
    select 1 from typesense_sync.tables t
    where t.source_name = p_table::text and not exists (select 1 from pg_class where oid = t.source)
  ) then
    raise exception 'Remove the stale sync for % before adding the recreated table', p_table;
  end if;
  if exists (select 1 from typesense_sync.tables where collection = p_collection and source <> p_table) then
    raise exception 'Collection "%" is already synced from another table', p_collection;
  end if;
  if exists (
    select 1 from typesense_sync.tables
    where source = p_table and (collection <> p_collection or id_column <> p_id_column)
  ) then
    raise exception 'Remove the sync for % before changing its collection or document id', p_table;
  end if;
end;
$$;

create function typesense_sync.add_table(
  p_table regclass,
  p_collection text,
  p_id_column text default 'id',
  p_columns text[] default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Recheck the preflight under the same lock required by CREATE TRIGGER.
  execute format('lock table %s in share row exclusive mode', p_table);
  perform typesense_sync.validate_table(p_table, p_id_column, p_collection);

  insert into typesense_sync.tables (source, source_name, collection, id_column, columns)
  select p_table, format('%I.%I', n.nspname, c.relname), p_collection, p_id_column, p_columns
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.oid = p_table
  on conflict (source) do update set columns = excluded.columns, source_name = excluded.source_name;

  execute format('drop trigger if exists typesense_sync_capture on %s', p_table);
  execute format('drop trigger if exists typesense_sync_kick on %s', p_table);
  execute format(
    'create trigger typesense_sync_capture after insert or update or delete on %s '
    'for each row execute function typesense_sync.capture(%L, %L%s)',
    p_table, p_collection, p_id_column,
    case when p_columns is null then '' else format(', %L', p_columns::text) end
  );
  execute format(
    'create trigger typesense_sync_kick after insert or update or delete on %s '
    'for each statement execute function typesense_sync.kick()',
    p_table
  );
end;
$$;

create function typesense_sync.remove_table(p_table regclass)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_collection text;
begin
  delete from typesense_sync.tables where source = p_table returning collection into v_collection;
  if not found then
    return;
  end if;

  if exists (select 1 from pg_class where oid = p_table) then
    execute format('lock table %s in share row exclusive mode', p_table);
    if exists (select 1 from pg_trigger where tgrelid = p_table
      and tgname = 'typesense_sync_capture' and tgfoid = 'typesense_sync.capture()'::regprocedure) then
      execute format('drop trigger typesense_sync_capture on %s', p_table);
    end if;
    if exists (select 1 from pg_trigger where tgrelid = p_table
      and tgname = 'typesense_sync_kick' and tgfoid = 'typesense_sync.kick()'::regprocedure) then
      execute format('drop trigger typesense_sync_kick on %s', p_table);
    end if;
  end if;

  -- Do not retry old requests after this collection has been disconnected.
  delete from typesense_sync.outbox where collection = v_collection;
end;
$$;

-- Enqueues one page of existing rows, ordered by the id column. Call again with
-- the returned last_id until it is null. A concurrent delete can empty a page.
create function typesense_sync.backfill(p_table regclass, p_after text default null, p_limit int default 1000)
returns table (enqueued int, last_id text)
language plpgsql
security definer
set search_path = ''
set timezone = 'UTC'
as $$
declare
  t typesense_sync.tables;
begin
  select * into t from typesense_sync.tables where source = p_table;
  if not found then
    raise exception '% is not synced, call typesense_sync.add_table first', p_table;
  end if;

  return query execute format(
    $q$
      -- Freeze the cursor before waiting for writers. An id change must not
      -- advance the cursor past rows that weren't part of this page.
      with page as materialized (
        select s.%1$I as key
        from %3$s s
        where %4$s
        order by s.%1$I
        limit %5$s
      ),
      locked as (
        select typesense_sync.build_document(s, %1$L, %2$L::text[]) as doc, page.key
        from page join %3$s s on s.%1$I = page.key
        order by page.key
        for share of s
      ),
      inserted as (
        insert into typesense_sync.outbox (collection, document_id, op, document)
        select %6$L, doc ->> 'id', 'upsert', doc from locked order by key
        returning 1
      )
      select
        (select count(*)::int from inserted),
        -- page.key, not key: an unqualified name would sort by the text output column
        (select page.key::text from page order by page.key desc limit 1)
    $q$,
    t.id_column,
    t.columns,
    p_table,
    case when p_after is null then 'true' else format('s.%I > %L', t.id_column, p_after) end,
    p_limit,
    t.collection
  );
end;
$$;

create function typesense_sync.retry_failed()
returns int
language sql
security definer
set search_path = ''
as $$
  with retried as (
    update typesense_sync.outbox o
    set status = 'pending', attempts = 0, next_attempt_at = now()
    where o.status = 'failed'
      and not exists (
        select 1 from typesense_sync.outbox n
        where n.collection = o.collection and n.document_id = o.document_id and n.id > o.id
      )
    returning 1
  )
  select count(*)::int from retried
$$;

-- Removes triggers, the cron job and secrets. Dropping the schema is left to the caller.
create function typesense_sync.teardown()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  t record;
begin
  for t in select source from typesense_sync.tables loop
    perform typesense_sync.remove_table(t.source);
  end loop;

  perform cron.unschedule(j.jobid) from cron.job j
  join typesense_sync.settings s on s.cron_job_id = j.jobid
  where j.jobname = 'typesense-sync' and j.username = current_user;
  delete from vault.secrets v using typesense_sync.settings s
  where v.id in (s.endpoint_id, s.secret_id);
end;
$$;

create view typesense_sync.status
with (security_invoker = true)
as
select
  case when c.oid is null then t.source_name else t.source::text end as source,
  c.oid is null as source_missing,
  t.collection,
  count(o.id) filter (where o.status = 'pending') as pending,
  count(o.id) filter (where o.status = 'in_flight') as in_flight,
  count(o.id) filter (where o.status = 'failed') as failed,
  min(o.created_at) as oldest_event_at,
  (array_agg(o.last_error order by o.id desc) filter (where o.last_error is not null))[1] as last_error
from typesense_sync.tables t
left join pg_class c on c.oid = t.source
left join typesense_sync.outbox o on o.collection = t.collection
group by t.source, t.collection, c.oid;

-- Lock down: only privileged roles may call into the schema. Triggers still fire
-- for every role because trigger functions are checked when the trigger is created.
do $$
declare
  r text;
begin
  foreach r in array array['public', 'anon', 'authenticated'] loop
    if r = 'public' or exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on schema typesense_sync from %s', r);
      execute format('revoke all on all tables in schema typesense_sync from %s', r);
      execute format('revoke all on all functions in schema typesense_sync from %s', r);
      execute format('alter default privileges in schema typesense_sync revoke all on functions from %s', r);
    end if;
  end loop;
end;
$$;
