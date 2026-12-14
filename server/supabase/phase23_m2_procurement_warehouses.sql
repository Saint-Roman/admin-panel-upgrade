-- Saint Roman Admin — Phase 23 (Member 2: Warehouses, Locations, Transfers, Suppliers, POs, GRN & Cycle Counts)
-- Idempotent migration: safe to re-run.

-- 1. Inventory Locations
create table if not exists inventory_locations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  code text not null unique,
  address text,
  city text,
  state text,
  pincode text,
  is_default boolean not null default false,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into inventory_locations (name, code, is_default, is_active)
values ('Main Warehouse', 'MAIN', true, true)
on conflict (code) do nothing;

-- 2. Per-location variant balances (complements aggregate product_variants balances)
create table if not exists location_inventory (
  id uuid primary key default gen_random_uuid(),
  location_id uuid not null references inventory_locations (id) on delete cascade,
  variant_id uuid not null references product_variants (id) on delete cascade,
  on_hand int not null default 0,
  reserved int not null default 0,
  in_transit int not null default 0,
  damaged int not null default 0,
  quarantined int not null default 0,
  updated_at timestamptz not null default now(),
  unique (location_id, variant_id)
);

create index if not exists location_inventory_location_idx on location_inventory (location_id);
create index if not exists location_inventory_variant_idx on location_inventory (variant_id);

-- 3. Suppliers
create table if not exists suppliers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  code text unique,
  contact_name text,
  email text,
  phone text,
  address text,
  lead_time_days int not null default 7,
  payment_terms text,
  notes text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 4. Purchase Orders & Lines
create table if not exists purchase_orders (
  id uuid primary key default gen_random_uuid(),
  po_number text not null unique,
  supplier_id uuid not null references suppliers (id) on delete restrict,
  location_id uuid not null references inventory_locations (id) on delete restrict,
  status text not null default 'draft' check (
    status in ('draft', 'approved', 'sent', 'partially_received', 'received', 'closed', 'cancelled')
  ),
  expected_date date,
  notes text,
  total_cost numeric not null default 0,
  created_by uuid references profiles (id) on delete set null,
  approved_by uuid references profiles (id) on delete set null,
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists purchase_orders_supplier_idx on purchase_orders (supplier_id);
create index if not exists purchase_orders_status_idx on purchase_orders (status);

create table if not exists purchase_order_lines (
  id uuid primary key default gen_random_uuid(),
  purchase_order_id uuid not null references purchase_orders (id) on delete cascade,
  variant_id uuid not null references product_variants (id) on delete restrict,
  ordered_qty int not null check (ordered_qty > 0),
  received_qty int not null default 0,
  damaged_qty int not null default 0,
  unit_cost numeric not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists po_lines_po_idx on purchase_order_lines (purchase_order_id);
create index if not exists po_lines_variant_idx on purchase_order_lines (variant_id);

-- 5. Goods Received Notes (GRN)
create table if not exists goods_receipts (
  id uuid primary key default gen_random_uuid(),
  grn_number text not null unique,
  purchase_order_id uuid not null references purchase_orders (id) on delete restrict,
  location_id uuid not null references inventory_locations (id) on delete restrict,
  status text not null default 'draft' check (status in ('draft', 'accepted', 'cancelled')),
  supplier_batch text,
  notes text,
  received_by uuid references profiles (id) on delete set null,
  accepted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists grns_po_idx on goods_receipts (purchase_order_id);

create table if not exists goods_receipt_lines (
  id uuid primary key default gen_random_uuid(),
  goods_receipt_id uuid not null references goods_receipts (id) on delete cascade,
  purchase_order_line_id uuid references purchase_order_lines (id) on delete set null,
  variant_id uuid not null references product_variants (id) on delete restrict,
  received_qty int not null default 0 check (received_qty >= 0),
  damaged_qty int not null default 0 check (damaged_qty >= 0),
  note text,
  created_at timestamptz not null default now()
);

create index if not exists grn_lines_grn_idx on goods_receipt_lines (goods_receipt_id);

-- 6. Stock Transfers (request -> approve -> dispatch [in_transit] -> receive)
create table if not exists stock_transfers (
  id uuid primary key default gen_random_uuid(),
  transfer_number text not null unique,
  from_location_id uuid not null references inventory_locations (id) on delete restrict,
  to_location_id uuid not null references inventory_locations (id) on delete restrict,
  variant_id uuid not null references product_variants (id) on delete restrict,
  quantity int not null check (quantity > 0),
  status text not null default 'requested' check (
    status in ('requested', 'approved', 'in_transit', 'received', 'cancelled')
  ),
  note text,
  requested_by uuid references profiles (id) on delete set null,
  approved_by uuid references profiles (id) on delete set null,
  dispatched_at timestamptz,
  received_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint stock_transfers_distinct_locations check (from_location_id <> to_location_id)
);

create index if not exists stock_transfers_status_idx on stock_transfers (status);

-- 7. Cycle Counts
create table if not exists cycle_counts (
  id uuid primary key default gen_random_uuid(),
  count_number text not null unique,
  location_id uuid not null references inventory_locations (id) on delete restrict,
  status text not null default 'draft' check (
    status in ('draft', 'in_progress', 'pending_approval', 'approved', 'cancelled')
  ),
  notes text,
  created_by uuid references profiles (id) on delete set null,
  approved_by uuid references profiles (id) on delete set null,
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists cycle_count_lines (
  id uuid primary key default gen_random_uuid(),
  cycle_count_id uuid not null references cycle_counts (id) on delete cascade,
  variant_id uuid not null references product_variants (id) on delete restrict,
  expected_qty int not null default 0,
  counted_qty int,
  variance int generated always as (coalesce(counted_qty, expected_qty) - expected_qty) stored,
  note text,
  created_at timestamptz not null default now(),
  unique (cycle_count_id, variant_id)
);

-- 8. Row Level Security
alter table inventory_locations enable row level security;
alter table location_inventory enable row level security;
alter table suppliers enable row level security;
alter table purchase_orders enable row level security;
alter table purchase_order_lines enable row level security;
alter table goods_receipts enable row level security;
alter table goods_receipt_lines enable row level security;
alter table stock_transfers enable row level security;
alter table cycle_counts enable row level security;
alter table cycle_count_lines enable row level security;

do $$
declare
  t text;
begin
  for t in
    select unnest(array[
      'inventory_locations',
      'location_inventory',
      'suppliers',
      'purchase_orders',
      'purchase_order_lines',
      'goods_receipts',
      'goods_receipt_lines',
      'stock_transfers',
      'cycle_counts',
      'cycle_count_lines'
    ])
  loop
    execute format('drop policy if exists "Authenticated users can manage %I" on %I', t, t);
    execute format(
      'create policy "Authenticated users can manage %I" on %I for all using (auth.role() = ''authenticated'') with check (auth.role() = ''authenticated'')',
      t, t
    );
  end loop;
end $$;
