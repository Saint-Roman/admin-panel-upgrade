-- Saint Roman Admin — Phase 24 (Member 1: Returns QC Inspection, Disposition & Refund/Exchange Linkage)
-- Idempotent migration: safe to re-run via server/scripts/migrate.js.

-- 1. Add `received` to return_status enum for strict state machine:
--    requested -> approved -> received (or picked_up) -> inspecting -> refunded | exchanged | rejected
alter type return_status add value if not exists 'received';

-- 2. Extend returns table with item-level QC, hygiene seal, inventory disposition, exchange & approval fields.
alter table returns
  add column if not exists qc_status text not null default 'pending', -- pending | passed | failed
  add column if not exists qc_notes text,
  add column if not exists hygiene_seal_intact boolean,
  add column if not exists disposition text, -- restock | quarantine | damaged
  add column if not exists exchange_variant_id uuid references product_variants (id) on delete set null,
  add column if not exists exchange_order_id uuid,
  add column if not exists refund_id uuid references refunds (id) on delete set null,
  add column if not exists approval_status text not null default 'not_required', -- not_required | pending | approved | rejected
  add column if not exists approved_by text,
  add column if not exists approved_at timestamptz,
  add column if not exists restocked_at timestamptz;

-- Avoid PostgREST ambiguous embed between returns.order_id and returns.exchange_order_id
alter table returns drop constraint if exists returns_exchange_order_id_fkey;

create index if not exists returns_qc_status_idx on returns (qc_status);
create index if not exists returns_disposition_idx on returns (disposition);
