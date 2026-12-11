-- Saint Roman Admin — Phase 22 (Member 1: Razorpay Payments, Refunds, Settlements & COD Remittances)
-- Idempotent migration: safe to re-run via server/scripts/migrate.js.

-- 1. Ensure `confirmed` exists on order_status enum (prepaid orders confirm on payment capture).
alter type order_status add value if not exists 'confirmed';

-- 2. Extend orders and order_items for server-side GST, confirmation token, and Razorpay linkage.
alter table orders
  add column if not exists tax_amount numeric not null default 0,
  add column if not exists confirmation_token text,
  add column if not exists razorpay_order_id text,
  add column if not exists razorpay_payment_id text;

alter table order_items
  add column if not exists sku text,
  add column if not exists hsn_code text,
  add column if not exists gst_percent numeric not null default 0,
  add column if not exists gst_amount numeric not null default 0;

create index if not exists orders_razorpay_order_id_idx on orders (razorpay_order_id);

-- 3. Atomic coupon usage increment RPC so concurrent checkouts cannot lose increments.
create or replace function increment_coupon_usage(p_code text)
returns void
language sql
as $$
  update coupons
  set usage_count = usage_count + 1,
      updated_at = now()
  where code = upper(trim(p_code));
$$;

-- 4. Payment attempts (every gateway order / capture attempt).
create table if not exists payment_attempts (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders (id) on delete cascade,
  gateway text not null default 'razorpay',
  gateway_order_id text,
  gateway_payment_id text,
  method text,
  amount numeric not null default 0,
  amount_paise bigint not null default 0,
  currency text not null default 'INR',
  status text not null default 'created', -- created | authorized | captured | failed | refunded
  failure_code text,
  failure_reason text,
  idempotency_key text unique,
  raw_response jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists payment_attempts_order_id_idx on payment_attempts (order_id);
create index if not exists payment_attempts_gateway_order_id_idx on payment_attempts (gateway_order_id);
create index if not exists payment_attempts_gateway_payment_id_idx on payment_attempts (gateway_payment_id);

-- 5. Inbound payment webhook events (deduplicated by provider_event_id).
create table if not exists payment_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null default 'razorpay',
  provider_event_id text not null unique,
  event_type text not null,
  order_id uuid references orders (id) on delete set null,
  gateway_payment_id text,
  signature_verified boolean not null default false,
  processed boolean not null default false,
  processing_error text,
  payload jsonb not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

create index if not exists payment_events_order_id_idx on payment_events (order_id);
create index if not exists payment_events_received_at_idx on payment_events (received_at desc);

-- 6. Refunds register with maker-checker approval support.
create table if not exists refunds (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders (id) on delete cascade,
  return_id uuid references returns (id) on delete set null,
  payment_attempt_id uuid references payment_attempts (id) on delete set null,
  gateway text not null default 'razorpay',
  gateway_refund_id text,
  amount numeric not null check (amount > 0),
  amount_paise bigint not null default 0,
  currency text not null default 'INR',
  reason text,
  status text not null default 'pending_approval', -- pending_approval | initiated | processed | failed | rejected
  approval_status text not null default 'not_required', -- not_required | pending | approved | rejected
  requested_by text,
  approved_by text,
  approved_at timestamptz,
  idempotency_key text unique,
  raw_response jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists refunds_order_id_idx on refunds (order_id);
create index if not exists refunds_status_idx on refunds (status);

-- 7. Gateway settlement batches for finance reconciliation.
create table if not exists settlement_batches (
  id uuid primary key default gen_random_uuid(),
  gateway text not null default 'razorpay',
  settlement_id text not null unique,
  settlement_date date not null default current_date,
  gross_amount numeric not null default 0,
  fees numeric not null default 0,
  tax_on_fees numeric not null default 0,
  net_amount numeric not null default 0,
  utr text,
  status text not null default 'pending', -- pending | reconciled | discrepancy
  matched_orders_count int not null default 0,
  discrepancy_amount numeric not null default 0,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 8. COD courier remittances for finance reconciliation.
create table if not exists cod_remittances (
  id uuid primary key default gen_random_uuid(),
  courier text not null,
  remittance_id text not null unique,
  remittance_date date not null default current_date,
  expected_amount numeric not null default 0,
  received_amount numeric not null default 0,
  shortage_amount numeric not null default 0,
  utr text,
  status text not null default 'pending', -- pending | reconciled | discrepancy
  order_ids jsonb,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- RLS policies
alter table payment_attempts enable row level security;
alter table payment_events enable row level security;
alter table refunds enable row level security;
alter table settlement_batches enable row level security;
alter table cod_remittances enable row level security;

drop policy if exists "Authenticated users can manage payment_attempts" on payment_attempts;
create policy "Authenticated users can manage payment_attempts"
  on payment_attempts for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

drop policy if exists "Authenticated users can read payment_events" on payment_events;
create policy "Authenticated users can read payment_events"
  on payment_events for select
  using (auth.role() = 'authenticated');

drop policy if exists "Authenticated users can manage refunds" on refunds;
create policy "Authenticated users can manage refunds"
  on refunds for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

drop policy if exists "Authenticated users can manage settlement_batches" on settlement_batches;
create policy "Authenticated users can manage settlement_batches"
  on settlement_batches for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

drop policy if exists "Authenticated users can manage cod_remittances" on cod_remittances;
create policy "Authenticated users can manage cod_remittances"
  on cod_remittances for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');
