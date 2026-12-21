update serial_ledger
   set status = 'active', cancelled_at = null
 where doc_type = 'delivery_challan' and serial_code = 'DC-KAHSR-0012' and status = 'cancelled'
returning serial_code, status, cancelled_at;
