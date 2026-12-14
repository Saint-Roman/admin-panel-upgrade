-- Member 3 — Customer Consents, Merge Audit Trail & WhatsApp Delivery Logs
-- Idempotent migration: safe to re-run.

alter table public.customers
  add column if not exists email_marketing_consent boolean not null default false,
  add column if not exists whatsapp_marketing_consent boolean not null default false,
  add column if not exists sms_marketing_consent boolean not null default false,
  add column if not exists whatsapp_opted_out boolean not null default false,
  add column if not exists consent_updated_at timestamptz;

create table if not exists public.customer_merge_logs (
  id uuid primary key default gen_random_uuid(),
  source_customer_id uuid not null,
  target_customer_id uuid not null references public.customers (id) on delete cascade,
  source_snapshot jsonb not null,
  merged_by text,
  reason text,
  created_at timestamptz not null default now()
);

create table if not exists public.whatsapp_message_logs (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid references public.customers (id) on delete set null,
  phone text not null,
  message_type text not null, -- 'abandoned_cart' | 'transactional' | 'support_reply' | 'bot'
  template_name text,
  status text not null, -- 'sent' | 'failed' | 'suppressed'
  provider_message_id text,
  error_message text,
  suppression_reason text,
  created_at timestamptz not null default now()
);

create index if not exists whatsapp_message_logs_phone_created_idx
  on public.whatsapp_message_logs (phone, created_at desc);

alter table public.customer_merge_logs enable row level security;
drop policy if exists "Staff only access on customer_merge_logs" on public.customer_merge_logs;
create policy "Staff only access on customer_merge_logs"
  on public.customer_merge_logs for all
  using (public.is_active_staff())
  with check (public.is_active_staff());

alter table public.whatsapp_message_logs enable row level security;
drop policy if exists "Staff only access on whatsapp_message_logs" on public.whatsapp_message_logs;
create policy "Staff only access on whatsapp_message_logs"
  on public.whatsapp_message_logs for all
  using (public.is_active_staff())
  with check (public.is_active_staff());
