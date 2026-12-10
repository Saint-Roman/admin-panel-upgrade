-- Saint Roman Admin — Phase 20 (Store contact details & social links)
-- Run this in the Supabase SQL Editor after phase19_newsletter.sql.
--
-- The storefront shipped with the template vendor's placeholder contact details hardcoded
-- into every page: support@fashion.com appeared 58 times and "+(0) 123 458 985" 12 times,
-- both in the dark nav bar at eye level on all 30 pages. The four footer social icons were
-- href="#" and went nowhere.
--
-- Rather than hardcode the real values into 30 files (where they would drift the next time
-- anything changes), they move into the settings singleton and render from there. Anything
-- left blank is hidden in the storefront instead of showing an empty slot — so the site is
-- never worse than silent on a detail that hasn't been filled in yet.

alter table settings
  add column if not exists support_email text,
  add column if not exists support_phone text,
  -- Shown on the Contact page and used for the legal "seller details" the Consumer
  -- Protection (E-Commerce) Rules, 2020 expect a storefront to display. Free text so it can
  -- hold a multi-line postal address.
  add column if not exists business_address text,
  add column if not exists business_hours text,
  -- Full URLs (https://instagram.com/…), not handles: the footer links straight to these,
  -- so storing a handle would mean guessing each platform's URL shape in the storefront.
  add column if not exists instagram_url text,
  add column if not exists facebook_url text,
  add column if not exists pinterest_url text,
  add column if not exists twitter_url text;

-- No seed values. Leaving these NULL is what makes the storefront hide the header contact
-- strip and the social row entirely, which is the correct state until the real details are
-- entered in the admin — strictly better than the placeholder addresses that were there.
