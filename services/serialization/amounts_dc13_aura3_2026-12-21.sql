-- Record the amounts of two sheet-minted numbers issued on 17 Dec 2026 by the old sheet script,
-- which did not ask for an amount. Changes only the label; number, status and date stay as they are.
-- Figures read from the B2B Templates (KA-MH) spreadsheet on 21 Dec 2026, confirmed by the founder before running.
update serial_ledger
   set resource_name = case serial_code
         when 'DC-KAHSR-0013'   then 'KA-HSR → MH-HQ · Rs 3,00,000'
         when 'AURA-KAHSR-0003' then 'KA-HSR → MH-HQ · Rs 56,369'
       end
 where resource_type = 'manual'
   and serial_code in ('DC-KAHSR-0013', 'AURA-KAHSR-0003')
   and resource_name = 'KA-HSR → MH-HQ'
returning serial_code, resource_name, status, created_at;
