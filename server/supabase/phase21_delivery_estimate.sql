-- Saint Roman Admin — Phase 21 (Delivery estimate)
-- Run this in the Supabase SQL Editor after phase20_store_contact.sql.
--
-- The order confirmation page told the customer nothing about when their order would
-- arrive, which is the first question anyone has after paying — and with cash on delivery
-- it is also when they need to have the money ready. Hardcoding "3–5 days" into the page
-- would be a number nobody at Saint Roman had agreed to, so the window lives in settings
-- and the storefront shows it only when it has been filled in.
--
-- Working days, counted from the day the order is placed. Both NULL (the default) means the
-- confirmation page shows no delivery window at all rather than an invented one.

alter table settings
  add column if not exists delivery_estimate_min_days integer,
  add column if not exists delivery_estimate_max_days integer;

alter table settings
  drop constraint if exists settings_delivery_estimate_range_check;

alter table settings
  add constraint settings_delivery_estimate_range_check
  check (
    (delivery_estimate_min_days is null or delivery_estimate_min_days between 0 and 90)
    and (delivery_estimate_max_days is null or delivery_estimate_max_days between 0 and 90)
    and (
      delivery_estimate_min_days is null
      or delivery_estimate_max_days is null
      or delivery_estimate_min_days <= delivery_estimate_max_days
    )
  );

-- No seed values, for the same reason as phase20: an unanswered question is better left
-- unanswered than answered with a guess.
