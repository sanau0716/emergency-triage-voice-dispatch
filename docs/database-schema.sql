-- =============================================================================
-- Emergency Triage & Field Dispatch Voice AI System — Supabase / Postgres DDL
-- Follows PostgreSQL best practices: uuid PKs, timestamptz, CHECK constraints,
-- FK indexes, partial hot-path indexes, Row-Level Security, & atomic claim RPC.
-- =============================================================================

create extension if not exists pgcrypto;

-- Sequence for human-friendly ticket numbers (e.g. EMG-2026-0001)
create sequence if not exists public.ticket_number_seq start with 1 increment by 1;

-- -----------------------------------------------------------------------------
-- 1. TECHNICIANS (On-Call Escalation Roster)
-- -----------------------------------------------------------------------------
create table if not exists public.technicians (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  phone text not null,
  email text,
  telegram_chat_id text,
  role text not null default 'tech'
    check (role in ('tech', 'ops_manager')),
  trades text[] not null default array['plumbing', 'hvac']::text[],
  on_call_priority smallint not null check (on_call_priority > 0),
  is_on_call boolean not null default false,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint technicians_phone_unique unique (phone)
);

-- Fast ordered lookup for Workflow 03 escalation ladder
create index if not exists idx_technicians_on_call_roster
  on public.technicians (on_call_priority asc)
  where is_on_call = true and is_active = true;

-- -----------------------------------------------------------------------------
-- 2. TICKETS (Canonical Dispatch Record; call_id is the idempotency key)
-- -----------------------------------------------------------------------------
create table if not exists public.tickets (
  id uuid primary key default gen_random_uuid(),
  ticket_number text unique,
  call_id text not null unique,
  status text not null default 'pending_intake'
    check (status in (
      'pending_intake',
      'life_safety_aborted',
      'out_of_area',
      'new',
      'escalating',
      'claimed',
      'ops_escalated',
      'scheduled',
      'completed',
      'cancelled'
    )),
  urgency_tier text not null default 'P3'
    check (urgency_tier in ('LIFE_SAFETY', 'P1', 'P2', 'P3', 'REJECTED')),
  priority_score smallint not null default 0,
  classification_reasons jsonb not null default '[]'::jsonb,
  trade_category text not null default 'unknown',
  caller_name text,
  caller_phone text not null,
  caller_email text,
  service_address text,
  service_zip text,
  property_type text not null default 'unknown'
    check (property_type in ('residential', 'commercial', 'multi_family', 'unknown')),
  issue_summary text,
  severity_flags jsonb not null default '{}'::jsonb,
  is_after_hours boolean not null default false,
  emergency_fee_amount numeric(8, 2),
  emergency_fee_approved boolean not null default false,
  life_safety_hard_stop boolean not null default false,
  recording_url text,
  transcript text,
  whisper_summary text,
  assigned_tech_id uuid references public.technicians(id) on delete set null,
  escalation_step smallint not null default 0,
  claimed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- FK index (Postgres does not auto-index foreign keys)
create index if not exists idx_tickets_assigned_tech_id
  on public.tickets (assigned_tech_id)
  where assigned_tech_id is not null;

-- Partial index for active Dispatch Board queries sorted by urgency & recency
create index if not exists idx_tickets_active_board
  on public.tickets (urgency_tier, created_at desc)
  where status not in ('completed', 'cancelled');

-- -----------------------------------------------------------------------------
-- 3. TICKET_PHOTOS (Caller Photos Uploaded Mid-Call or Post-Call)
-- -----------------------------------------------------------------------------
create table if not exists public.ticket_photos (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets(id) on delete cascade,
  call_id text not null,
  storage_path text not null,
  public_url text not null,
  mime_type text not null
    check (mime_type in ('image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif')),
  file_size_bytes integer not null check (file_size_bytes > 0 and file_size_bytes <= 15728640),
  uploaded_at timestamptz not null default now()
);

create index if not exists idx_ticket_photos_ticket_id
  on public.ticket_photos (ticket_id);

create index if not exists idx_ticket_photos_call_id
  on public.ticket_photos (call_id);

-- -----------------------------------------------------------------------------
-- 4. ESCALATION_LOGS (Full Audit Trail for Escalation & Suppressed Alerts)
-- -----------------------------------------------------------------------------
create table if not exists public.escalation_logs (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets(id) on delete cascade,
  technician_id uuid references public.technicians(id) on delete set null,
  step_number smallint not null default 0,
  action text not null
    check (action in (
      'alert_sent',
      'timeout',
      'claimed',
      'claim_rejected_already_taken',
      'ops_fallback_sent',
      'suppressed_non_p1',
      'suppressed_life_safety'
    )),
  channel text not null default 'telegram',
  provider_message_id text,
  notes text,
  created_at timestamptz not null default now()
);

create index if not exists idx_escalation_logs_ticket_timeline
  on public.escalation_logs (ticket_id, created_at asc);

create index if not exists idx_escalation_logs_technician_id
  on public.escalation_logs (technician_id)
  where technician_id is not null;

-- -----------------------------------------------------------------------------
-- 5. TRIGGERS (Auto ticket_number & updated_at)
-- -----------------------------------------------------------------------------
create or replace function public.fn_set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create or replace function public.fn_assign_ticket_number()
returns trigger
language plpgsql
as $$
begin
  if new.ticket_number is null or new.ticket_number = '' then
    new.ticket_number := 'EMG-' || to_char(now(), 'YYYY') || '-' ||
      lpad(nextval('public.ticket_number_seq')::text, 4, '0');
  end if;
  return new;
end;
$$;

drop trigger if exists trg_technicians_updated_at on public.technicians;
create trigger trg_technicians_updated_at
  before update on public.technicians
  for each row execute function public.fn_set_updated_at();

drop trigger if exists trg_tickets_updated_at on public.tickets;
create trigger trg_tickets_updated_at
  before update on public.tickets
  for each row execute function public.fn_set_updated_at();

drop trigger if exists trg_tickets_number on public.tickets;
create trigger trg_tickets_number
  before insert on public.tickets
  for each row execute function public.fn_assign_ticket_number();

-- -----------------------------------------------------------------------------
-- 6. ATOMIC CLAIM FUNCTION (Prevents Double-Claim Race Conditions)
-- -----------------------------------------------------------------------------
create or replace function public.claim_ticket(
  p_ticket_id uuid,
  p_tech_id uuid
)
returns table (
  claimed boolean,
  ticket_status text,
  assigned_tech_id uuid,
  message text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_updated_id uuid;
  v_current_status text;
  v_current_tech uuid;
  v_step smallint;
begin
  update public.tickets t
     set status = 'claimed',
         assigned_tech_id = p_tech_id,
         claimed_at = now()
   where t.id = p_ticket_id
     and t.status in ('new', 'escalating', 'ops_escalated')
     and t.assigned_tech_id is null
     and t.life_safety_hard_stop = false
  returning t.id, t.escalation_step into v_updated_id, v_step;

  if v_updated_id is not null then
    insert into public.escalation_logs (ticket_id, technician_id, step_number, action, channel, notes)
    values (p_ticket_id, p_tech_id, coalesce(v_step, 1), 'claimed', 'web', 'Ticket claimed atomically');

    return query select true, 'claimed'::text, p_tech_id, 'Ticket claimed successfully'::text;
    return;
  end if;

  select t.status, t.assigned_tech_id, t.escalation_step
    into v_current_status, v_current_tech, v_step
    from public.tickets t
   where t.id = p_ticket_id;

  if v_current_status is null then
    return query select false, 'not_found'::text, null::uuid, 'Ticket not found'::text;
    return;
  end if;

  insert into public.escalation_logs (ticket_id, technician_id, step_number, action, channel, notes)
  values (
    p_ticket_id,
    p_tech_id,
    coalesce(v_step, 0),
    'claim_rejected_already_taken',
    'web',
    'Claim rejected; current status=' || v_current_status
  );

  return query select false, v_current_status, v_current_tech,
    'Ticket cannot be claimed (current status: ' || v_current_status || ')'::text;
end;
$$;

-- Restrict SECURITY DEFINER RPC to backend service_role only (never callable by anon)
revoke all on function public.claim_ticket(uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_ticket(uuid, uuid) to service_role;

-- -----------------------------------------------------------------------------
-- 7. ROW-LEVEL SECURITY (RLS)
-- -----------------------------------------------------------------------------
alter table public.technicians enable row level security;
alter table public.tickets enable row level security;
alter table public.ticket_photos enable row level security;
alter table public.escalation_logs enable row level security;

-- Authenticated dispatch staff can read operational tables; mutations flow via
-- backend service_role (Express/n8n) or authenticated RPC.
drop policy if exists technicians_authenticated_read on public.technicians;
create policy technicians_authenticated_read on public.technicians
  for select to authenticated
  using (true);

drop policy if exists tickets_authenticated_read on public.tickets;
create policy tickets_authenticated_read on public.tickets
  for select to authenticated
  using (true);

drop policy if exists ticket_photos_authenticated_read on public.ticket_photos;
create policy ticket_photos_authenticated_read on public.ticket_photos
  for select to authenticated
  using (true);

drop policy if exists escalation_logs_authenticated_read on public.escalation_logs;
create policy escalation_logs_authenticated_read on public.escalation_logs
  for select to authenticated
  using (true);

-- Explicit service_role policies (service_role bypasses RLS in Supabase, but
-- declaring policies documents intent clearly for audits).
drop policy if exists technicians_service_all on public.technicians;
create policy technicians_service_all on public.technicians
  for all to service_role using (true) with check (true);

drop policy if exists tickets_service_all on public.tickets;
create policy tickets_service_all on public.tickets
  for all to service_role using (true) with check (true);

drop policy if exists ticket_photos_service_all on public.ticket_photos;
create policy ticket_photos_service_all on public.ticket_photos
  for all to service_role using (true) with check (true);

drop policy if exists escalation_logs_service_all on public.escalation_logs;
create policy escalation_logs_service_all on public.escalation_logs
  for all to service_role using (true) with check (true);

-- -----------------------------------------------------------------------------
-- 8. SEED ON-CALL ROSTER (Idempotent — safe to re-run)
-- -----------------------------------------------------------------------------
insert into public.technicians (name, phone, email, telegram_chat_id, role, trades, on_call_priority, is_on_call, is_active)
values
  ('Devon Brooks', '+639171001001', 'devon.brooks@example.com', '100000001', 'tech', array['plumbing', 'hvac'], 1, true, true),
  ('Elena Morales', '+639171001002', 'elena.morales@example.com', '100000002', 'tech', array['plumbing', 'hvac'], 2, true, true),
  ('Sarah Chen (Ops)', '+639171009999', 'sarah.chen@example.com', '100000099', 'ops_manager', array['plumbing', 'hvac'], 99, true, true)
on conflict (phone) do nothing;
