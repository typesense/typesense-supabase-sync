-- Never cascade into user objects, even if they depend on our schema.
begin;
select typesense_sync.teardown();
drop view typesense_sync.status;
drop function
  typesense_sync.teardown(),
  typesense_sync.retry_failed(),
  typesense_sync.backfill(regclass, text, int),
  typesense_sync.remove_table(regclass),
  typesense_sync.add_table(regclass, text, text, text[]),
  typesense_sync.validate_table(regclass, text, text),
  typesense_sync.configure(text, text, text, text),
  typesense_sync.kick(),
  typesense_sync.tick(),
  typesense_sync.prune_cron_history(),
  typesense_sync.collect(),
  typesense_sync.ack_failures(text, bigint[]),
  typesense_sync.reschedule(bigint[], text),
  typesense_sync.dispatch(int, boolean),
  typesense_sync.backoff(int),
  typesense_sync.capture(),
  typesense_sync.enqueue(text, text, text, jsonb),
  typesense_sync.build_document(anyelement, text, text[]);
drop table typesense_sync.outbox, typesense_sync.search_keys, typesense_sync.tables,
  typesense_sync.settings, typesense_sync.installation, typesense_sync.migrations;
do $$
begin
  drop schema typesense_sync restrict;
exception when dependent_objects_still_exist then
  raise notice 'Kept nonempty typesense_sync schema';
end;
$$;
commit;
