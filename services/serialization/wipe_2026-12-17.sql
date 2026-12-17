do $$
declare n int;
begin
  lock table serial_counters, serial_ledger in exclusive mode;

  -- Stop if any new number has been issued since this was written.
  if (select current_value from serial_counters where doc_type='delivery_challan' and state_code='KA-HSR') is distinct from 14
  or (select current_value from serial_counters where doc_type='b2b' and state_code='KA-HSR') is distinct from 2 then
    raise exception 'A new number was issued. Nothing was changed.';
  end if;

  -- Keep a private copy of the records being removed.
  create table serial_ledger_wiped_20261217 as
    select * from serial_ledger where serial_code in ('DC-KAHSR-0013','DC-KAHSR-0014','AURA-KAHSR-0002');
  alter table serial_ledger_wiped_20261217 enable row level security;

  delete from serial_ledger
   where resource_type='manual' and serial_code in ('DC-KAHSR-0013','DC-KAHSR-0014','AURA-KAHSR-0002');
  get diagnostics n = row_count;
  if n <> 3 then raise exception 'Expected 3 records, found %. Nothing was changed.', n; end if;

  update serial_counters set current_value=12, updated_at=now() where doc_type='delivery_challan' and state_code='KA-HSR';
  update serial_counters set current_value=1,  updated_at=now() where doc_type='b2b' and state_code='KA-HSR';
end $$;

select serial_code, status, resource_name from serial_ledger
 where store_code='KA-HSR' and doc_type in ('delivery_challan','b2b') order by doc_type, seq;
