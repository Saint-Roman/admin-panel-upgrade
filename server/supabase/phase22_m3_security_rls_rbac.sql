-- Member 3 — Security, RLS Lockdown, RBAC Roles & Persistent Admin Notifications
-- Idempotent migration: safe to re-run.

do $$ begin
  alter type admin_role add value if not exists 'super_admin';
  alter type admin_role add value if not exists 'catalogue';
  alter type admin_role add value if not exists 'analyst';
exception when duplicate_object then null;
end $$;

alter table profiles
  add column if not exists is_active boolean not null default true;

create or replace function public.is_active_staff()
returns boolean
language sql
stable
security definer
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and coalesce(p.is_active, true) = true
  );
$$;

-- Lock down overly permissive RLS policies across admin tables so storefront customers
-- holding SUPABASE_ANON_KEY cannot access admin tables directly via PostgREST.
do $$
declare
  tbl text;
  pol record;
  admin_tables text[] := array[
    'settings', 'categories', 'products', 'product_variants', 'product_images',
    'inventory_adjustments', 'orders', 'order_items', 'blog_posts', 'faqs',
    'customers', 'returns', 'coupons', 'support_tickets', 'audit_logs',
    'banners', 'influencers', 'marketing_campaigns', 'shipping_rates',
    'customer_segments', 'media_assets', 'testimonials',
    'wa_conversations', 'wa_messages', 'product_reviews', 'newsletter_subscribers'
  ];
begin
  foreach tbl in array admin_tables loop
    if to_regclass('public.' || tbl) is not null then
      execute format('alter table public.%I enable row level security;', tbl);
      for pol in
        select policyname
        from pg_policies
        where schemaname = 'public' and tablename = tbl
      loop
        execute format('drop policy if exists %I on public.%I;', pol.policyname, tbl);
      end loop;

      execute format(
        'create policy %I on public.%I for all using (public.is_active_staff()) with check (public.is_active_staff());',
        'Staff only access on ' || tbl,
        tbl
      );
    end if;
  end loop;
end $$;

-- Case-insensitive unique indexes for email deduplication
create unique index if not exists customers_email_lower_uniq_idx
  on public.customers (lower(email))
  where email is not null;

create unique index if not exists newsletter_subscribers_email_lower_uniq_idx
  on public.newsletter_subscribers (lower(email));

-- Persistent Admin Notifications table (D1 §3.4)
create table if not exists public.admin_notifications (
  id uuid primary key default gen_random_uuid(),
  dedup_key text unique,
  category text not null,
  severity text not null default 'info',
  title text not null,
  message text not null,
  entity_type text,
  entity_id text,
  link_path text,
  target_roles text[] not null default array['admin', 'super_admin', 'manager'],
  is_read boolean not null default false,
  is_resolved boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists admin_notifications_unread_idx
  on public.admin_notifications (is_read, created_at desc);

alter table public.admin_notifications enable row level security;
drop policy if exists "Staff only access on admin_notifications" on public.admin_notifications;
create policy "Staff only access on admin_notifications"
  on public.admin_notifications for all
  using (public.is_active_staff())
  with check (public.is_active_staff());
