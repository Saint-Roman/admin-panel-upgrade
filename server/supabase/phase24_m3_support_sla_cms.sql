-- Member 3 — Support Ticket Messages/SLA & CMS Enhancements (FAQs category, Testimonials approval)
-- Idempotent migration: safe to re-run.

alter table public.support_tickets
  add column if not exists sla_due_at timestamptz;

create table if not exists public.support_ticket_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.support_tickets (id) on delete cascade,
  sender_type text not null, -- 'agent' | 'customer' | 'system'
  sender_name text,
  channel text not null default 'internal', -- 'email' | 'whatsapp' | 'internal'
  body text not null,
  delivery_status text default 'sent', -- 'sent' | 'skipped' | 'failed'
  created_at timestamptz not null default now()
);

create index if not exists support_ticket_messages_ticket_idx
  on public.support_ticket_messages (ticket_id, created_at asc);

alter table public.support_ticket_messages enable row level security;
drop policy if exists "Staff only access on support_ticket_messages" on public.support_ticket_messages;
create policy "Staff only access on support_ticket_messages"
  on public.support_ticket_messages for all
  using (public.is_active_staff())
  with check (public.is_active_staff());

-- FAQ category grouping (D1 §1.3)
alter table public.faqs
  add column if not exists category text default 'General';

-- Testimonials approval workflow (D1 §1.4)
alter table public.testimonials
  add column if not exists approval_status text not null default 'approved';
