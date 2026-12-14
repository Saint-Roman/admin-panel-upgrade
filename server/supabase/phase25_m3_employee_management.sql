-- Member 3 — Team/Department Management, Employee Directory, Custom Permissions & Login/Session Monitoring
-- Idempotent migration: safe to re-run. Does NOT drop or overwrite any existing data.

-- 1. Teams / Departments table
create table if not exists public.teams (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  description text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 2. Extend existing `profiles` table additively for full Employee Directory
alter table public.profiles
  add column if not exists employee_id text,
  add column if not exists username text,
  add column if not exists personal_email text,
  add column if not exists phone text,
  add column if not exists address text,
  add column if not exists team_id uuid references public.teams (id) on delete set null,
  add column if not exists designation text,
  add column if not exists date_of_joining date,
  add column if not exists employment_status text not null default 'active',
  add column if not exists custom_permissions jsonb default null,
  add column if not exists must_change_password boolean not null default false,
  add column if not exists last_login_at timestamptz,
  add column if not exists last_activity_at timestamptz,
  add column if not exists updated_at timestamptz not null default now();

create unique index if not exists profiles_employee_id_lower_uniq_idx
  on public.profiles (lower(employee_id))
  where employee_id is not null;

create unique index if not exists profiles_username_lower_uniq_idx
  on public.profiles (lower(username))
  where username is not null;

create index if not exists profiles_team_id_idx
  on public.profiles (team_id);

-- 3. Employee Login History & Active Session Monitoring (1-Hour Sliding Inactivity Policy)
create table if not exists public.employee_sessions (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid references public.profiles (id) on delete set null,
  employee_id text,
  employee_name text,
  actor_email text,
  team_id uuid references public.teams (id) on delete set null,
  status text not null default 'active', -- 'active' | 'logged_out' | 'expired' | 'revoked' | 'failed'
  login_at timestamptz not null default now(),
  last_activity_at timestamptz not null default now(),
  logout_at timestamptz,
  expires_at timestamptz not null default (now() + interval '60 minutes'),
  duration_seconds int,
  ip_address text,
  user_agent text,
  failure_reason text
);

create index if not exists employee_sessions_profile_login_idx
  on public.employee_sessions (profile_id, login_at desc);

create index if not exists employee_sessions_status_expires_idx
  on public.employee_sessions (status, expires_at desc);

create index if not exists employee_sessions_team_login_idx
  on public.employee_sessions (team_id, login_at desc);

-- 4. Lock down RLS to active staff only
alter table public.teams enable row level security;
drop policy if exists "Staff only access on teams" on public.teams;
create policy "Staff only access on teams"
  on public.teams for all
  using (public.is_active_staff())
  with check (public.is_active_staff());

alter table public.employee_sessions enable row level security;
drop policy if exists "Staff only access on employee_sessions" on public.employee_sessions;
create policy "Staff only access on employee_sessions"
  on public.employee_sessions for all
  using (public.is_active_staff())
  with check (public.is_active_staff());
