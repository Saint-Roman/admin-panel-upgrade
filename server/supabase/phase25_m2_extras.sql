-- Phase 25 (Member 2): Reorder overrides, Back-in-stock alerts, Scheduled publishing,
-- Review moderation extras, and Media alt text.

-- 1. Variant reorder quantity overrides (with required reason)
alter table product_variants
  add column if not exists reorder_override_qty integer,
  add column if not exists reorder_override_reason text,
  add column if not exists reorder_override_at timestamptz,
  add column if not exists reorder_override_by text;

-- 2. Back-in-stock alert subscriptions per variant
create table if not exists back_in_stock_alerts (
  id uuid primary key default gen_random_uuid(),
  variant_id uuid not null references product_variants(id) on delete cascade,
  product_id uuid references products(id) on delete cascade,
  email text not null,
  size text,
  color text,
  status text not null default 'pending',
  created_at timestamptz not null default now(),
  notified_at timestamptz
);

create unique index if not exists idx_bis_variant_email_pending
  on back_in_stock_alerts (variant_id, lower(email))
  where status = 'pending';

create index if not exists idx_bis_status_variant
  on back_in_stock_alerts (status, variant_id);

-- 3. Scheduled publishing on products
alter table products
  add column if not exists publish_at timestamptz,
  add column if not exists unpublish_at timestamptz;

-- 4. Review moderation extras (reported/rejection_reason/fit feedback)
alter table product_reviews
  add column if not exists rejection_reason text,
  add column if not exists fit_feedback text;

alter table product_reviews
  drop constraint if exists product_reviews_moderation_status_check;

alter table product_reviews
  add constraint product_reviews_moderation_status_check
  check (moderation_status in ('pending', 'approved', 'rejected', 'reported'));

-- 5. Media asset alt text
alter table media_assets
  add column if not exists alt_text text;
