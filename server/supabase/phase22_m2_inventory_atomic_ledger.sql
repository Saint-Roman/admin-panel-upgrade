-- Saint Roman Admin — Phase 22 (Member 2: Catalogue Specs, Tags, Atomic Inventory Ledger & Multi-Bucket Stock)
-- Idempotent migration: safe to re-run.

-- 1. Products: luxury fashion / lingerie fields & archival/merge tracking
alter table products
  add column if not exists tags text[] not null default '{}',
  add column if not exists image_url text,
  add column if not exists cost_price numeric,
  add column if not exists fabric_composition text,
  add column if not exists care_instructions text,
  add column if not exists fit_notes text,
  add column if not exists country_of_origin text,
  add column if not exists discreet_packaging boolean not null default false,
  add column if not exists archived_at timestamptz,
  add column if not exists merged_into_product_id uuid references products (id) on delete set null;

create index if not exists products_sku_idx on products (sku) where sku is not null;
create index if not exists products_merged_into_idx on products (merged_into_product_id) where merged_into_product_id is not null;

-- 2. Categories: SEO metadata
alter table categories
  add column if not exists seo_title text,
  add column if not exists seo_description text;

-- 3. Tags table (ensure exists cleanly in migrations)
create table if not exists tags (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  slug text not null unique,
  created_at timestamptz not null default now()
);

alter table tags enable row level security;

drop policy if exists "Authenticated users can manage tags" on tags;
create policy "Authenticated users can manage tags"
  on tags for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

-- 4. Product variants: variant-level barcode & multi-bucket inventory columns
alter table product_variants
  add column if not exists barcode text,
  add column if not exists inbound_quantity int not null default 0,
  add column if not exists damaged_quantity int not null default 0,
  add column if not exists quarantined_quantity int not null default 0,
  add column if not exists safety_stock int not null default 0,
  add column if not exists lead_time_days int not null default 7;

create unique index if not exists product_variants_barcode_unique_idx
  on product_variants (barcode)
  where barcode is not null;

-- 5. Inventory adjustments ledger extensions
alter table inventory_adjustments
  add column if not exists bucket text not null default 'on_hand',
  add column if not exists order_id uuid,
  add column if not exists reference_type text,
  add column if not exists reference_id uuid,
  add column if not exists balance_after int;

create index if not exists inventory_adjustments_created_at_idx on inventory_adjustments (created_at desc);
create index if not exists inventory_adjustments_order_id_idx on inventory_adjustments (order_id) where order_id is not null;

-- Drop any existing check constraint on inventory_adjustments.reason and recreate with full ledger reasons
do $$
declare
  c_name text;
begin
  for c_name in
    select conname
    from pg_constraint
    where conrelid = 'inventory_adjustments'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%reason%'
  loop
    execute format('alter table inventory_adjustments drop constraint if exists %I', c_name);
  end loop;
end $$;

alter table inventory_adjustments
  add constraint inventory_adjustments_reason_check
  check (
    reason in (
      'purchase_order',
      'manual_adjustment',
      'cycle_count',
      'return',
      'damage',
      'order_reservation',
      'order_release',
      'order_commit',
      'transfer_out',
      'transfer_in',
      'grn_receipt',
      'return_restock',
      'return_quarantine',
      'return_damage',
      'write_off'
    )
  );

-- 6. Atomic row-locked (FOR UPDATE) inventory RPCs

create or replace function reserve_variant_stock(
  p_variant_id uuid,
  p_qty int,
  p_order_id uuid default null,
  p_actor_id uuid default null
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_row product_variants%rowtype;
  v_available int;
  v_new_reserved int;
begin
  if p_qty is null or p_qty <= 0 then
    raise exception 'INVALID_QUANTITY: quantity must be positive' using errcode = 'P0001';
  end if;

  select * into v_row
  from product_variants
  where id = p_variant_id
  for update;

  if not found then
    raise exception 'VARIANT_NOT_FOUND: variant % not found', p_variant_id using errcode = 'P0001';
  end if;

  v_available := v_row.stock_quantity - v_row.reserved_quantity - v_row.damaged_quantity - v_row.quarantined_quantity;
  if v_available < p_qty then
    raise exception 'INSUFFICIENT_STOCK: only % unit(s) available to sell', greatest(0, v_available) using errcode = 'P0001';
  end if;

  v_new_reserved := v_row.reserved_quantity + p_qty;

  update product_variants
  set reserved_quantity = v_new_reserved,
      updated_at = now()
  where id = p_variant_id;

  insert into inventory_adjustments (
    variant_id, change_quantity, reason, bucket, order_id, reference_type, reference_id, balance_after, note, created_by
  ) values (
    p_variant_id,
    -p_qty,
    'order_reservation',
    'reserved',
    p_order_id,
    case when p_order_id is not null then 'order' else null end,
    p_order_id,
    v_row.stock_quantity - v_new_reserved - v_row.damaged_quantity - v_row.quarantined_quantity,
    case when p_order_id is not null then 'Reserved for order ' || p_order_id::text else 'Stock reserved' end,
    p_actor_id
  );

  return jsonb_build_object(
    'variant_id', p_variant_id,
    'stock_quantity', v_row.stock_quantity,
    'reserved_quantity', v_new_reserved,
    'damaged_quantity', v_row.damaged_quantity,
    'quarantined_quantity', v_row.quarantined_quantity,
    'inbound_quantity', v_row.inbound_quantity,
    'available', v_row.stock_quantity - v_new_reserved - v_row.damaged_quantity - v_row.quarantined_quantity
  );
end;
$$;

create or replace function release_variant_stock(
  p_variant_id uuid,
  p_qty int,
  p_order_id uuid default null,
  p_reason text default 'order_release',
  p_actor_id uuid default null
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_row product_variants%rowtype;
  v_release int;
  v_new_reserved int;
  v_reason text;
begin
  if p_qty is null or p_qty <= 0 then
    raise exception 'INVALID_QUANTITY: quantity must be positive' using errcode = 'P0001';
  end if;

  select * into v_row
  from product_variants
  where id = p_variant_id
  for update;

  if not found then
    raise exception 'VARIANT_NOT_FOUND: variant % not found', p_variant_id using errcode = 'P0001';
  end if;

  v_release := least(v_row.reserved_quantity, p_qty);
  v_new_reserved := v_row.reserved_quantity - v_release;
  v_reason := coalesce(nullif(p_reason, ''), 'order_release');

  update product_variants
  set reserved_quantity = v_new_reserved,
      updated_at = now()
  where id = p_variant_id;

  if v_release > 0 then
    insert into inventory_adjustments (
      variant_id, change_quantity, reason, bucket, order_id, reference_type, reference_id, balance_after, note, created_by
    ) values (
      p_variant_id,
      v_release,
      v_reason,
      'reserved',
      p_order_id,
      case when p_order_id is not null then 'order' else null end,
      p_order_id,
      v_row.stock_quantity - v_new_reserved - v_row.damaged_quantity - v_row.quarantined_quantity,
      case when p_order_id is not null then 'Released reservation for order ' || p_order_id::text else 'Reservation released' end,
      p_actor_id
    );
  end if;

  return jsonb_build_object(
    'variant_id', p_variant_id,
    'stock_quantity', v_row.stock_quantity,
    'reserved_quantity', v_new_reserved,
    'damaged_quantity', v_row.damaged_quantity,
    'quarantined_quantity', v_row.quarantined_quantity,
    'inbound_quantity', v_row.inbound_quantity,
    'available', v_row.stock_quantity - v_new_reserved - v_row.damaged_quantity - v_row.quarantined_quantity
  );
end;
$$;

create or replace function commit_variant_stock(
  p_variant_id uuid,
  p_qty int,
  p_order_id uuid default null,
  p_actor_id uuid default null
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_row product_variants%rowtype;
  v_new_stock int;
  v_new_reserved int;
  v_from_reserved int;
begin
  if p_qty is null or p_qty <= 0 then
    raise exception 'INVALID_QUANTITY: quantity must be positive' using errcode = 'P0001';
  end if;

  select * into v_row
  from product_variants
  where id = p_variant_id
  for update;

  if not found then
    raise exception 'VARIANT_NOT_FOUND: variant % not found', p_variant_id using errcode = 'P0001';
  end if;

  if v_row.stock_quantity < p_qty then
    raise exception 'INSUFFICIENT_STOCK: cannot commit % unit(s); only % on hand', p_qty, v_row.stock_quantity using errcode = 'P0001';
  end if;

  v_from_reserved := least(v_row.reserved_quantity, p_qty);
  v_new_reserved := v_row.reserved_quantity - v_from_reserved;
  v_new_stock := v_row.stock_quantity - p_qty;

  update product_variants
  set stock_quantity = v_new_stock,
      reserved_quantity = v_new_reserved,
      updated_at = now()
  where id = p_variant_id;

  insert into inventory_adjustments (
    variant_id, change_quantity, reason, bucket, order_id, reference_type, reference_id, balance_after, note, created_by
  ) values (
    p_variant_id,
    -p_qty,
    'order_commit',
    'on_hand',
    p_order_id,
    case when p_order_id is not null then 'order' else null end,
    p_order_id,
    v_new_stock,
    case when p_order_id is not null then 'Committed shipment for order ' || p_order_id::text else 'Stock committed' end,
    p_actor_id
  );

  return jsonb_build_object(
    'variant_id', p_variant_id,
    'stock_quantity', v_new_stock,
    'reserved_quantity', v_new_reserved,
    'damaged_quantity', v_row.damaged_quantity,
    'quarantined_quantity', v_row.quarantined_quantity,
    'inbound_quantity', v_row.inbound_quantity,
    'available', greatest(0, v_new_stock - v_new_reserved - v_row.damaged_quantity - v_row.quarantined_quantity)
  );
end;
$$;

create or replace function adjust_variant_stock(
  p_variant_id uuid,
  p_delta int,
  p_reason text default 'manual_adjustment',
  p_note text default null,
  p_actor_id uuid default null,
  p_allow_negative boolean default false
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_row product_variants%rowtype;
  v_new_stock int;
  v_new_available int;
  v_reason text;
begin
  if p_delta is null or p_delta = 0 then
    raise exception 'INVALID_DELTA: delta must be non-zero' using errcode = 'P0001';
  end if;

  select * into v_row
  from product_variants
  where id = p_variant_id
  for update;

  if not found then
    raise exception 'VARIANT_NOT_FOUND: variant % not found', p_variant_id using errcode = 'P0001';
  end if;

  v_new_stock := v_row.stock_quantity + p_delta;
  v_new_available := v_new_stock - v_row.reserved_quantity - v_row.damaged_quantity - v_row.quarantined_quantity;

  if not coalesce(p_allow_negative, false) and (v_new_stock < 0 or v_new_available < 0) then
    raise exception 'NEGATIVE_STOCK_NOT_ALLOWED: adjustment would leave negative stock (on_hand: %, available: %)', v_new_stock, v_new_available using errcode = 'P0001';
  end if;

  v_reason := coalesce(nullif(p_reason, ''), 'manual_adjustment');

  update product_variants
  set stock_quantity = v_new_stock,
      updated_at = now()
  where id = p_variant_id;

  insert into inventory_adjustments (
    variant_id, change_quantity, reason, bucket, balance_after, note, created_by
  ) values (
    p_variant_id,
    p_delta,
    v_reason,
    'on_hand',
    v_new_stock,
    p_note,
    p_actor_id
  );

  return jsonb_build_object(
    'variant_id', p_variant_id,
    'stock_quantity', v_new_stock,
    'reserved_quantity', v_row.reserved_quantity,
    'damaged_quantity', v_row.damaged_quantity,
    'quarantined_quantity', v_row.quarantined_quantity,
    'inbound_quantity', v_row.inbound_quantity,
    'available', greatest(0, v_new_available)
  );
end;
$$;

create or replace function record_return_disposition(
  p_variant_id uuid,
  p_qty int,
  p_disposition text,
  p_reference_id uuid default null,
  p_note text default null,
  p_actor_id uuid default null
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_row product_variants%rowtype;
  v_new_stock int;
  v_new_damaged int;
  v_new_quarantined int;
  v_reason text;
  v_bucket text;
begin
  if p_qty is null or p_qty <= 0 then
    raise exception 'INVALID_QUANTITY: quantity must be positive' using errcode = 'P0001';
  end if;

  select * into v_row
  from product_variants
  where id = p_variant_id
  for update;

  if not found then
    raise exception 'VARIANT_NOT_FOUND: variant % not found', p_variant_id using errcode = 'P0001';
  end if;

  v_new_stock := v_row.stock_quantity + p_qty;
  v_new_damaged := v_row.damaged_quantity;
  v_new_quarantined := v_row.quarantined_quantity;

  if p_disposition = 'restock' then
    v_reason := 'return_restock';
    v_bucket := 'on_hand';
  elsif p_disposition = 'quarantine' then
    v_new_quarantined := v_row.quarantined_quantity + p_qty;
    v_reason := 'return_quarantine';
    v_bucket := 'quarantined';
  elsif p_disposition in ('damage', 'write_off') then
    v_new_damaged := v_row.damaged_quantity + p_qty;
    v_reason := case when p_disposition = 'write_off' then 'write_off' else 'return_damage' end;
    v_bucket := 'damaged';
  else
    raise exception 'INVALID_DISPOSITION: disposition must be restock, quarantine, damage, or write_off' using errcode = 'P0001';
  end if;

  update product_variants
  set stock_quantity = v_new_stock,
      damaged_quantity = v_new_damaged,
      quarantined_quantity = v_new_quarantined,
      updated_at = now()
  where id = p_variant_id;

  insert into inventory_adjustments (
    variant_id, change_quantity, reason, bucket, reference_type, reference_id, balance_after, note, created_by
  ) values (
    p_variant_id,
    p_qty,
    v_reason,
    v_bucket,
    case when p_reference_id is not null then 'return' else null end,
    p_reference_id,
    v_new_stock,
    coalesce(p_note, 'Return disposition: ' || p_disposition),
    p_actor_id
  );

  return jsonb_build_object(
    'variant_id', p_variant_id,
    'stock_quantity', v_new_stock,
    'reserved_quantity', v_row.reserved_quantity,
    'damaged_quantity', v_new_damaged,
    'quarantined_quantity', v_new_quarantined,
    'inbound_quantity', v_row.inbound_quantity,
    'available', greatest(0, v_new_stock - v_row.reserved_quantity - v_new_damaged - v_new_quarantined)
  );
end;
$$;
