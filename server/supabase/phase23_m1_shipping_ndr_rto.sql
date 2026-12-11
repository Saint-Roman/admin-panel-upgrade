-- Saint Roman Admin — Phase 23 (Member 1: Automated Shipping, Tracking, NDR & RTO)
-- Idempotent migration: safe to re-run via server/scripts/migrate.js.

-- 1. Shipments (courier-neutral; idempotent active shipment per order).
create table if not exists shipments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders (id) on delete cascade,
  provider text not null default 'shiprocket',
  courier_name text,
  provider_order_id text,
  provider_shipment_id text,
  awb text,
  label_url text,
  manifest_url text,
  pickup_id text,
  status text not null default 'created', -- created | pickup_scheduled | in_transit | out_for_delivery | delivered | ndr | rto_initiated | rto_delivered | cancelled | exception
  weight_kg numeric default 0.5,
  dimensions jsonb, -- { length, breadth, height }
  is_active boolean not null default true,
  raw_response jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists shipments_order_id_idx on shipments (order_id);
create index if not exists shipments_awb_idx on shipments (awb);
create index if not exists shipments_status_idx on shipments (status);
create unique index if not exists shipments_one_active_per_order_idx
  on shipments (order_id) where is_active = true;

-- 2. Normalized + raw tracking events timeline.
create table if not exists tracking_events (
  id uuid primary key default gen_random_uuid(),
  shipment_id uuid not null references shipments (id) on delete cascade,
  order_id uuid not null references orders (id) on delete cascade,
  awb text,
  provider_status text,
  normalized_status text not null,
  location text,
  description text,
  event_time timestamptz not null default now(),
  raw_event jsonb,
  created_at timestamptz not null default now()
);

create index if not exists tracking_events_shipment_id_idx on tracking_events (shipment_id, event_time desc);
create index if not exists tracking_events_order_id_idx on tracking_events (order_id);

-- 3. NDR (Non-Delivery Report) workbench cases.
create table if not exists ndr_cases (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders (id) on delete cascade,
  shipment_id uuid references shipments (id) on delete set null,
  awb text,
  courier text,
  reason text not null default 'other', -- customer_unavailable | address_issue | phone_unreachable | refused | cod_issue | other
  reason_detail text,
  attempt_count int not null default 1,
  deadline timestamptz,
  action_taken text, -- reattempt | address_correction | callback | hold | rto
  customer_contact_outcome text,
  updated_address jsonb,
  status text not null default 'open', -- open | action_sent | resolved | rto | escalated
  assigned_to text,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists ndr_cases_order_id_idx on ndr_cases (order_id);
create index if not exists ndr_cases_status_idx on ndr_cases (status);

-- 4. Raw inbound courier webhooks for audit & debugging.
create table if not exists courier_webhooks (
  id uuid primary key default gen_random_uuid(),
  provider text not null default 'shiprocket',
  provider_event_id text,
  awb text,
  event_type text,
  verified boolean not null default false,
  processed boolean not null default false,
  processing_error text,
  payload jsonb not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

create index if not exists courier_webhooks_awb_idx on courier_webhooks (awb);
create index if not exists courier_webhooks_received_at_idx on courier_webhooks (received_at desc);

-- RLS policies
alter table shipments enable row level security;
alter table tracking_events enable row level security;
alter table ndr_cases enable row level security;
alter table courier_webhooks enable row level security;

drop policy if exists "Authenticated users can manage shipments" on shipments;
create policy "Authenticated users can manage shipments"
  on shipments for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

drop policy if exists "Authenticated users can manage tracking_events" on tracking_events;
create policy "Authenticated users can manage tracking_events"
  on tracking_events for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

drop policy if exists "Authenticated users can manage ndr_cases" on ndr_cases;
create policy "Authenticated users can manage ndr_cases"
  on ndr_cases for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

drop policy if exists "Authenticated users can read courier_webhooks" on courier_webhooks;
create policy "Authenticated users can read courier_webhooks"
  on courier_webhooks for select
  using (auth.role() = 'authenticated');
