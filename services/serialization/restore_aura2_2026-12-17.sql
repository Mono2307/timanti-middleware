do $$
declare n int;
begin
  lock table serial_counters, serial_ledger in exclusive mode;
  if (select current_value from serial_counters where doc_type='b2b' and state_code='KA-HSR') is distinct from 1 then
    raise exception 'The counter is not at 1. Nothing was changed.';
  end if;
  insert into serial_ledger
    select * from serial_ledger_wiped_20261217 where serial_code='AURA-KAHSR-0002';
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'Expected 1 saved record, found %. Nothing was changed.', n; end if;
  update serial_counters set current_value=2, updated_at=now() where doc_type='b2b' and state_code='KA-HSR';
end $$;

select serial_code, status, created_at from serial_ledger
 where doc_type='b2b' and store_code='KA-HSR' order by seq;
