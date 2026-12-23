-- Payment recon memory. Run ONCE in Supabase Dashboard → SQL Editor. Idempotent.
--
-- recon_records    every gateway payment, settlement, refund and payout ever uploaded, plus each
--                  document that took money. Keyed by the gateway's own id, so uploading a month
--                  again restates it and never counts it twice. This is what lets a payment from a
--                  month whose files are no longer in the folder still close an order today.
-- recon_overrides  the accountant's corrections, by payment id. They win over the matcher, always.

create table if not exists recon_records (
  kind       text not null,
  key        text not null,
  data       jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (kind, key)
);

create table if not exists recon_overrides (
  txn_id     text primary key,
  order_ref  text not null,
  updated_at timestamptz not null default now()
);

-- Only the middleware's service key may touch these: they hold customer payment data.
alter table recon_records   enable row level security;
alter table recon_overrides enable row level security;
