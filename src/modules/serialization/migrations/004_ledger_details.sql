-- 004 — what each numbered document was FOR: amount, tax, from/to, party and its item lines.
--
-- WHY
-- Until now a ledger row said only "this number went to that resource". For a hand-raised challan or
-- B2B sale the amount was squeezed into resource_name ("KA-HSR → MH-HQ · Rs 3,00,000") and the items
-- lived only on the paper. The founder asked (2026-12-21) for the details to be real fields, so the
-- serial report can total and list them without parsing labels.
--
-- SAFE TO APPLY WHILE TRADING. It only ADDS nullable columns. Every existing reader and writer names
-- its columns, so nothing changes until the middleware starts filling these — and the middleware
-- already tolerates them being absent (it logs and carries on), so the order of deploy and migration
-- does not matter.
--
-- APPLY:  Supabase dashboard → SQL editor → paste → Run.
-- VERIFY: select column_name, data_type from information_schema.columns
--          where table_name = 'serial_ledger'
--            and column_name in ('amount','taxable_value','gst_amount','from_code','to_code','party',
--                                'items','details_source','details_at');
--         → 9 rows.
-- ROLLBACK: alter table serial_ledger drop column if exists amount, drop column if exists taxable_value,
--           drop column if exists gst_amount, drop column if exists from_code, drop column if exists to_code,
--           drop column if exists party, drop column if exists items, drop column if exists details_source,
--           drop column if exists details_at;

alter table serial_ledger
  add column if not exists amount          numeric(12,2),  -- document total, tax included
  add column if not exists taxable_value   numeric(12,2),  -- before GST (= amount on a challan)
  add column if not exists gst_amount      numeric(12,2),  -- 0 / null on a challan
  add column if not exists from_code       text,           -- sending store, e.g. KA-HSR
  add column if not exists to_code         text,           -- receiving store, e.g. MH-HQ, or 'customer'
  add column if not exists party           text,           -- the other side: company / GSTIN / customer
  add column if not exists items           jsonb,          -- [{sku, desc, qty, gross, net, value}]
  add column if not exists details_source  text,           -- sheet | challan | b2b | old_gold
  add column if not exists details_at      timestamptz;    -- when the details were last written
