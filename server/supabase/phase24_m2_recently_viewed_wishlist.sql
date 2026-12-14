-- Saint Roman Admin — Phase 24 (Member 2: Recently Viewed Products, Guest Wishlist & Reviews Moderation)
-- Idempotent migration: safe to re-run.

-- 1. Recently Viewed Products
create table if not exists recently_viewed_products (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references products (id) on delete cascade,
  customer_id uuid references customers (id) on delete cascade,
  visitor_id text,
  view_count int not null default 1,
  last_viewed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint recently_viewed_actor_check check (customer_id is not null or visitor_id is not null)
);

create unique index if not exists recently_viewed_customer_product_idx
  on recently_viewed_products (customer_id, product_id)
  where customer_id is not null;

create unique index if not exists recently_viewed_visitor_product_idx
  on recently_viewed_products (visitor_id, product_id)
  where customer_id is null and visitor_id is not null;

create index if not exists recently_viewed_last_viewed_idx on recently_viewed_products (last_viewed_at desc);
create index if not exists recently_viewed_product_idx on recently_viewed_products (product_id);

-- Singleton display & deduplication settings for Recently Viewed
create table if not exists recently_viewed_settings (
  id int primary key default 1,
  enabled boolean not null default true,
  max_items int not null default 6,
  sort_by text not null default 'recently_viewed' check (sort_by in ('recently_viewed', 'most_viewed')),
  only_in_stock boolean not null default false,
  dedup_window_minutes int not null default 30,
  updated_at timestamptz not null default now(),
  constraint recently_viewed_settings_singleton check (id = 1)
);

insert into recently_viewed_settings (id, enabled, max_items, sort_by, only_in_stock, dedup_window_minutes)
values (1, true, 6, 'recently_viewed', false, 30)
on conflict (id) do nothing;

alter table recently_viewed_products enable row level security;
alter table recently_viewed_settings enable row level security;

drop policy if exists "Authenticated users can manage recently_viewed_products" on recently_viewed_products;
create policy "Authenticated users can manage recently_viewed_products"
  on recently_viewed_products for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

drop policy if exists "Authenticated users can manage recently_viewed_settings" on recently_viewed_settings;
create policy "Authenticated users can manage recently_viewed_settings"
  on recently_viewed_settings for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

-- 2. Customer Wishlist (ensure table exists, add guest visitor_id & optional variant_id)
create table if not exists customer_wishlist (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid references customers (id) on delete cascade,
  product_id uuid not null references products (id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table customer_wishlist
  add column if not exists visitor_id text,
  add column if not exists variant_id uuid references product_variants (id) on delete set null;

do $$
begin
  alter table customer_wishlist alter column customer_id drop not null;
exception when others then null;
end $$;

-- Preserve existing (customer_id, product_id) uniqueness for server/routes/customer.js upsert/insert
create unique index if not exists customer_wishlist_customer_product_idx
  on customer_wishlist (customer_id, product_id)
  where customer_id is not null;

create unique index if not exists customer_wishlist_visitor_product_idx
  on customer_wishlist (visitor_id, product_id)
  where customer_id is null and visitor_id is not null;

create index if not exists customer_wishlist_product_idx on customer_wishlist (product_id);
create index if not exists customer_wishlist_created_at_idx on customer_wishlist (created_at desc);

alter table customer_wishlist enable row level security;

drop policy if exists "Authenticated users can manage customer_wishlist" on customer_wishlist;
create policy "Authenticated users can manage customer_wishlist"
  on customer_wishlist for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

-- 3. Product Reviews Moderation columns
alter table product_reviews
  add column if not exists moderation_status text not null default 'approved',
  add column if not exists verified_purchase boolean not null default false,
  add column if not exists moderated_by text,
  add column if not exists moderated_at timestamptz;

do $$
declare
  c_name text;
begin
  for c_name in
    select conname
    from pg_constraint
    where conrelid = 'product_reviews'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%moderation_status%'
  loop
    execute format('alter table product_reviews drop constraint if exists %I', c_name);
  end loop;
end $$;

alter table product_reviews
  add constraint product_reviews_moderation_status_check
  check (moderation_status in ('pending', 'approved', 'rejected'));

-- Backfill moderation_status for existing unpublished rows if still at default
update product_reviews
set moderation_status = 'pending'
where is_published = false and moderation_status = 'approved';
