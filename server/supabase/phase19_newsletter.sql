-- Saint Roman Admin — Phase 19 (Newsletter subscribers)
-- Run this in the Supabase SQL Editor after phase18_product_media_reviews.sql.
--
-- The footer "Join the Saint Roman Club" form existed on all 30 storefront pages with
-- action="#" and no JavaScript handler, so every address anyone ever typed into it was
-- discarded by the browser. This gives it somewhere to land.
--
-- Deliberately a plain table rather than a Mailchimp/Brevo integration: the list is the
-- store's own asset, it is exportable as CSV from the admin, and it does not need a
-- third-party key to start collecting. Piping it into an ESP later is a read of this table.

create table if not exists newsletter_subscribers (
  id uuid primary key default gen_random_uuid(),
  -- Stored lower-cased and trimmed by the API so "A@B.com" and "a@b.com " cannot both
  -- subscribe; the unique index below is what actually enforces it.
  email text not null,
  -- Which page the signup came from, so the admin can tell a footer signup on a product
  -- page from one on the journal. Free text, set server-side from the request body.
  source text,
  -- Unsubscribes are a state change, not a delete: a deleted row would let the same address
  -- re-subscribe silently and lose the fact that they had opted out once already.
  is_subscribed boolean not null default true,
  unsubscribed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Plain unique constraint on email, not on lower(email): PostgREST's on_conflict (used by the
-- upsert in server/routes/public.js) can only target a constraint on the column itself, not an
-- expression index. Case-insensitivity is enforced one step earlier instead — the API lowercases
-- and trims before writing, so the column only ever holds normalised addresses.
alter table newsletter_subscribers
  drop constraint if exists newsletter_subscribers_email_key;
alter table newsletter_subscribers
  add constraint newsletter_subscribers_email_key unique (email);

create index if not exists newsletter_subscribers_created_idx
  on newsletter_subscribers (created_at desc);

alter table newsletter_subscribers enable row level security;

-- Same policy shape as every other admin-managed table here: the service-role key used by
-- server/ bypasses RLS, and authenticated admin sessions can read/manage the list.
drop policy if exists "Authenticated users can manage newsletter subscribers" on newsletter_subscribers;
create policy "Authenticated users can manage newsletter subscribers"
  on newsletter_subscribers for all
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');
