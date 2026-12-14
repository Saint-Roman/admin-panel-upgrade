-- Member 3 — Modules 6, 7 & 8 Additive Migration (WhatsApp/Email, Marketing/Coupons/Influencers, Support/CMS)
-- Idempotent migration: safe to re-run. Zero destructive statements.

-- 1. Module 6 — WhatsApp & Email Consent, First-Purchase Tracking, Settings & Email Logs
alter table public.customers
  add column if not exists whatsapp_consent_source text,
  add column if not exists first_purchase_welcome_sent_at timestamptz;

alter table public.whatsapp_message_logs
  add column if not exists campaign_name text,
  add column if not exists retry_count int not null default 0,
  add column if not exists consent_verified boolean not null default false;

create table if not exists public.email_logs (
  id uuid primary key default gen_random_uuid(),
  recipient text not null,
  subject text not null,
  category text not null default 'transactional',
  campaign_name text,
  template_key text,
  status text not null, -- 'sent' | 'failed' | 'skipped'
  provider_message_id text,
  error_message text,
  created_at timestamptz not null default now()
);

create index if not exists email_logs_created_idx on public.email_logs (created_at desc);

create table if not exists public.comms_settings (
  id int primary key default 1,
  welcome_enabled boolean not null default false,
  welcome_template text default 'saint_roman_welcome',
  promo_enabled boolean not null default false,
  abandoned_cart_enabled boolean not null default false,
  abandoned_cart_delay_hours int not null default 24,
  abandoned_cart_retry_limit int not null default 1,
  frequency_cap_hours int not null default 72,
  updated_at timestamptz not null default now(),
  constraint comms_settings_singleton check (id = 1)
);

insert into public.comms_settings (id) values (1) on conflict (id) do nothing;

alter table public.email_logs enable row level security;
drop policy if exists "Staff only access on email_logs" on public.email_logs;
create policy "Staff only access on email_logs"
  on public.email_logs for all
  using (public.is_active_staff())
  with check (public.is_active_staff());

alter table public.comms_settings enable row level security;
drop policy if exists "Staff only access on comms_settings" on public.comms_settings;
create policy "Staff only access on comms_settings"
  on public.comms_settings for all
  using (public.is_active_staff())
  with check (public.is_active_staff());

-- 2. Module 7 — Marketing Campaigns, Coupons & Influencers
alter table public.marketing_campaigns
  add column if not exists campaign_type text default 'general_promotion',
  add column if not exists audience_segment text default 'all',
  add column if not exists description text,
  add column if not exists scheduled_at timestamptz,
  add column if not exists sent_count int not null default 0,
  add column if not exists failed_count int not null default 0;

alter table public.coupons
  add column if not exists description text,
  add column if not exists starts_at timestamptz,
  add column if not exists per_customer_limit int;

alter table public.influencers
  add column if not exists phone text,
  add column if not exists platform text default 'instagram',
  add column if not exists handle text,
  add column if not exists profile_url text,
  add column if not exists commission_type text default 'percentage',
  add column if not exists is_active boolean not null default true;

-- 3. Module 8 — Support Tickets & Blog Posts
alter table public.support_tickets
  add column if not exists category text default 'general',
  add column if not exists assigned_to uuid references public.profiles (id) on delete set null,
  add column if not exists order_id uuid references public.orders (id) on delete set null;

alter table public.blog_posts
  add column if not exists author_name text,
  add column if not exists category text,
  add column if not exists seo_title text,
  add column if not exists seo_description text,
  add column if not exists scheduled_at timestamptz;
