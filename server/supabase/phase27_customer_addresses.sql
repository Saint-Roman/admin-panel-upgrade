-- Saint Roman Admin — Phase 27: Customer Addresses table
-- Idempotent migration required by server/routes/customer.js (GET/PUT /api/customer/addresses)
-- Previously existed only in live Supabase without a version-controlled migration.

create table if not exists public.customer_addresses (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete cascade,
  type text not null check (type in ('billing', 'shipping')),
  full_name text not null,
  phone text,
  address_line1 text not null,
  address_line2 text,
  city text not null,
  state text not null,
  postal_code text not null,
  country text not null default 'India',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (customer_id, type)
);

create index if not exists customer_addresses_customer_idx
  on public.customer_addresses (customer_id);
