-- =====================================================================
-- TuniFlow · base de données réelle (Supabase)
-- À coller une seule fois dans Supabase → SQL Editor → New query → Run
-- =====================================================================

-- ---------- Tables ----------
create table if not exists public.companies (
  id text primary key,
  owner uuid unique references auth.users(id) on delete set null,
  type text not null default 'Chargeur',
  status text not null default 'En attente' check (status in ('En attente','Vérifié','Refusé')),
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'client' check (role in ('client','carrier','admin')),
  company_id text references public.companies(id) on delete set null,
  name text,
  email text,
  created_at timestamptz not null default now()
);

create sequence if not exists public.req_seq start with 1001;

create table if not exists public.requests (
  id bigint primary key,
  client_co text not null references public.companies(id),
  status text not null default 'Ouverte',
  data jsonb not null,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.quotes (
  id text primary key,
  req_id bigint not null references public.requests(id) on delete cascade,
  carrier_co text not null references public.companies(id),
  client_co text not null references public.companies(id),
  status text not null default 'Envoyée',
  data jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.shipments (
  id bigint primary key references public.requests(id),
  client_co text not null references public.companies(id),
  carrier_co text not null references public.companies(id),
  status text not null default 'BOOKED',
  data jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.notifications (
  id text primary key,
  to_role text not null check (to_role in ('client','carrier','admin')),
  to_co text references public.companies(id) on delete cascade,
  read boolean not null default false,
  data jsonb not null,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);

create table if not exists public.chat_messages (
  id text primary key,
  ship_id bigint not null references public.shipments(id) on delete cascade,
  data jsonb not null,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);

create table if not exists public.contacts (
  id bigint generated always as identity primary key,
  data jsonb not null,
  created_at timestamptz not null default now()
);

create index if not exists quotes_req_idx on public.quotes(req_id);
create index if not exists ship_client_idx on public.shipments(client_co);
create index if not exists ship_carrier_idx on public.shipments(carrier_co);
create index if not exists notif_co_idx on public.notifications(to_co);
create index if not exists chat_ship_idx on public.chat_messages(ship_id);

-- ---------- Fonctions d'aide (lisent le profil de l'utilisateur connecté) ----------
create or replace function public.my_co() returns text
language sql stable security definer set search_path = public as
$$ select company_id from public.profiles where id = auth.uid() $$;

create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as
$$ select role from public.profiles where id = auth.uid() $$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as
$$ select coalesce((select role = 'admin' from public.profiles where id = auth.uid()), false) $$;

create or replace function public.co_verified(c text) returns boolean
language sql stable security definer set search_path = public as
$$ select coalesce((select status = 'Vérifié' from public.companies where id = c), false) $$;

create or replace function public.ship_party(s bigint) returns boolean
language sql stable security definer set search_path = public as
$$ select exists(select 1 from public.shipments where id = s and (client_co = public.my_co() or carrier_co = public.my_co())) $$;

-- Réserve des numéros de demande (REQ-1001, REQ-1002…), uniquement pour un client vérifié
create or replace function public.alloc_req_ids(n int default 5) returns setof bigint
language plpgsql volatile security definer set search_path = public as
$$ begin
  if not (public.my_role() = 'client' and public.co_verified(public.my_co())) and not public.is_admin() then
    raise exception 'Compte non autorisé à publier des demandes';
  end if;
  return query select nextval('public.req_seq') from generate_series(1, least(greatest(n,1),20));
end $$;

-- ---------- Création automatique du compte à l'inscription ----------
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as
$$
declare
  m jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
  r text := case when m->>'role' = 'carrier' then 'carrier' else 'client' end;
  cid text := 'u' || replace(new.id::text, '-', '');
  t text := coalesce(nullif(m->>'type',''), case when r = 'carrier' then 'Transporteur' else 'Chargeur' end);
begin
  insert into public.companies(id, owner, type, status, data)
  values (cid, new.id, t, 'En attente',
    jsonb_build_object(
      'id', cid, 'name', left(coalesce(nullif(m->>'company',''), 'Entreprise'), 80), 'type', t,
      'city', left(coalesce(m->>'city',''), 80), 'country', left(coalesce(m->>'country','TN'), 2),
      'region', left(coalesce(m->>'region',''), 80), 'zip', left(coalesce(m->>'zip',''), 20),
      'phone', left(coalesce(m->>'phone',''), 40), 'contact', left(coalesce(m->>'contact',''), 80),
      'email', new.email, 'volume', left(coalesce(m->>'volume',''), 80), 'lanes', left(coalesce(m->>'lanes',''), 160),
      'status', 'En attente', 'at', now(),
      'rating', 0, 'onTime', 0, 'inc', 0, 'deliveries', 0, 'fleet', 0,
      'routes', case when r = 'carrier' then '["FR","IT"]'::jsonb else '[]'::jsonb end, 'certs', '[]'::jsonb))
  on conflict (id) do nothing;
  insert into public.profiles(id, role, company_id, name, email)
  values (new.id, r, cid, left(coalesce(nullif(m->>'contact',''), split_part(new.email,'@',1)), 80), new.email)
  on conflict (id) do nothing;
  insert into public.notifications(id, to_role, to_co, data, created_by)
  values ('n' || replace(gen_random_uuid()::text,'-',''), 'admin', null,
    jsonb_build_object('title','Nouvelle demande d’accès','text', coalesce(m->>'company','Une entreprise') || ' (' || t || ') attend une validation.','go','comptes','at', now()), new.id);
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
for each row execute function public.handle_new_user();

-- ---------- Garde-fous (ce que l'appli ne peut pas contourner) ----------
-- Entreprise : seul un administrateur change le statut (validation)
create or replace function public.guard_company() returns trigger
language plpgsql security definer set search_path = public as
$$ begin
  if not public.is_admin() then
    new.status := old.status; new.owner := old.owner; new.type := old.type; new.id := old.id;
    new.data := new.data || jsonb_build_object('rating', old.data->'rating', 'onTime', old.data->'onTime',
      'inc', old.data->'inc', 'deliveries', old.data->'deliveries', 'type', old.type);
  end if;
  new.data := jsonb_set(new.data, '{status}', to_jsonb(new.status));
  return new;
end $$;
drop trigger if exists guard_company on public.companies;
create trigger guard_company before update on public.companies for each row execute function public.guard_company();

-- Demande : le client propriétaire ne change pas, colonnes alignées sur les données
create or replace function public.guard_request() returns trigger
language plpgsql security definer set search_path = public as
$$ begin
  if tg_op = 'UPDATE' then new.client_co := old.client_co; new.id := old.id; end if;
  new.status := coalesce(new.data->>'status', new.status);
  new.data := new.data || jsonb_build_object('id', new.id, 'client', new.client_co);
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists guard_request on public.requests;
create trigger guard_request before insert or update on public.requests for each row execute function public.guard_request();

-- Offre : le client ne peut changer que le statut (retenue / non retenue)
create or replace function public.guard_quote() returns trigger
language plpgsql security definer set search_path = public as
$$ begin
  if tg_op = 'INSERT' then
    new.client_co := (select client_co from public.requests where id = new.req_id);
  else
    new.req_id := old.req_id; new.carrier_co := old.carrier_co; new.client_co := old.client_co; new.id := old.id;
    if not public.is_admin() and public.my_co() is distinct from old.carrier_co then
      new.data := old.data || jsonb_build_object('st', new.data->'st');
    end if;
  end if;
  new.status := coalesce(new.data->>'st', new.status);
  new.data := new.data || jsonb_build_object('id', new.id, 'req', new.req_id, 'carrier', new.carrier_co);
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists guard_quote on public.quotes;
create trigger guard_quote before insert or update on public.quotes for each row execute function public.guard_quote();

-- Expédition : client et transporteur figés après création
create or replace function public.guard_shipment() returns trigger
language plpgsql security definer set search_path = public as
$$ begin
  if tg_op = 'UPDATE' then new.client_co := old.client_co; new.carrier_co := old.carrier_co; new.id := old.id; end if;
  new.status := coalesce(new.data->>'status', new.status);
  new.data := new.data || jsonb_build_object('id', new.id, 'client', new.client_co, 'carrier', new.carrier_co);
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists guard_shipment on public.shipments;
create trigger guard_shipment before insert or update on public.shipments for each row execute function public.guard_shipment();

-- Notification : le destinataire ne peut que la marquer comme lue
create or replace function public.guard_notification() returns trigger
language plpgsql security definer set search_path = public as
$$ begin
  if tg_op = 'UPDATE' then
    new.id := old.id; new.to_role := old.to_role; new.to_co := old.to_co; new.created_by := old.created_by;
    new.data := old.data || jsonb_build_object('read', new.read);
  else
    new.created_by := auth.uid();
  end if;
  return new;
end $$;
drop trigger if exists guard_notification on public.notifications;
create trigger guard_notification before insert or update on public.notifications for each row execute function public.guard_notification();

-- ---------- Sécurité ligne par ligne (RLS) ----------
alter table public.companies enable row level security;
alter table public.profiles enable row level security;
alter table public.requests enable row level security;
alter table public.quotes enable row level security;
alter table public.shipments enable row level security;
alter table public.notifications enable row level security;
alter table public.chat_messages enable row level security;
alter table public.contacts enable row level security;

drop policy if exists co_select on public.companies;
create policy co_select on public.companies for select to authenticated
  using (status = 'Vérifié' or owner = auth.uid() or public.is_admin());
drop policy if exists co_select_anon on public.companies;
create policy co_select_anon on public.companies for select to anon
  using (status = 'Vérifié' and type = 'Transporteur');
drop policy if exists co_update on public.companies;
create policy co_update on public.companies for update to authenticated
  using (owner = auth.uid() or public.is_admin()) with check (owner = auth.uid() or public.is_admin());

drop policy if exists pr_select on public.profiles;
create policy pr_select on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_admin());

drop policy if exists rq_select on public.requests;
create policy rq_select on public.requests for select to authenticated
  using (client_co = public.my_co() or public.is_admin()
    or (status = 'Ouverte' and public.my_role() = 'carrier' and public.co_verified(public.my_co()))
    or exists(select 1 from public.quotes q where q.req_id = requests.id and q.carrier_co = public.my_co()));
drop policy if exists rq_insert on public.requests;
create policy rq_insert on public.requests for insert to authenticated
  with check ((client_co = public.my_co() and public.my_role() = 'client' and public.co_verified(public.my_co())) or public.is_admin());
drop policy if exists rq_update on public.requests;
create policy rq_update on public.requests for update to authenticated
  using (client_co = public.my_co() or public.is_admin()) with check (client_co = public.my_co() or public.is_admin());

drop policy if exists qt_select on public.quotes;
create policy qt_select on public.quotes for select to authenticated
  using (carrier_co = public.my_co() or client_co = public.my_co() or public.is_admin());
drop policy if exists qt_insert on public.quotes;
create policy qt_insert on public.quotes for insert to authenticated
  with check (carrier_co = public.my_co() and public.my_role() = 'carrier' and public.co_verified(public.my_co())
    and exists(select 1 from public.requests r where r.id = req_id and r.status = 'Ouverte'));
drop policy if exists qt_update on public.quotes;
create policy qt_update on public.quotes for update to authenticated
  using (carrier_co = public.my_co() or client_co = public.my_co() or public.is_admin())
  with check (carrier_co = public.my_co() or client_co = public.my_co() or public.is_admin());

drop policy if exists sh_select on public.shipments;
create policy sh_select on public.shipments for select to authenticated
  using (client_co = public.my_co() or carrier_co = public.my_co() or public.is_admin());
drop policy if exists sh_insert on public.shipments;
create policy sh_insert on public.shipments for insert to authenticated
  with check (client_co = public.my_co()
    and exists(select 1 from public.requests r where r.id = shipments.id and r.client_co = public.my_co())
    and exists(select 1 from public.quotes q where q.req_id = shipments.id and q.carrier_co = shipments.carrier_co and q.status = 'Retenue'));
drop policy if exists sh_update on public.shipments;
create policy sh_update on public.shipments for update to authenticated
  using (client_co = public.my_co() or carrier_co = public.my_co() or public.is_admin())
  with check (client_co = public.my_co() or carrier_co = public.my_co() or public.is_admin());

drop policy if exists nt_select on public.notifications;
create policy nt_select on public.notifications for select to authenticated
  using ((to_co is not null and to_co = public.my_co())
    or (to_co is null and to_role = public.my_role() and (to_role = 'admin' or public.co_verified(public.my_co())))
    or (to_role = 'admin' and public.is_admin()));
drop policy if exists nt_insert on public.notifications;
create policy nt_insert on public.notifications for insert to authenticated with check (true);
drop policy if exists nt_update on public.notifications;
create policy nt_update on public.notifications for update to authenticated
  using ((to_co is not null and to_co = public.my_co()) or (to_role = 'admin' and public.is_admin()))
  with check (true);

drop policy if exists ch_select on public.chat_messages;
create policy ch_select on public.chat_messages for select to authenticated
  using (public.ship_party(ship_id) or public.is_admin());
drop policy if exists ch_insert on public.chat_messages;
create policy ch_insert on public.chat_messages for insert to authenticated
  with check (public.ship_party(ship_id));

drop policy if exists ct_insert on public.contacts;
create policy ct_insert on public.contacts for insert to anon, authenticated with check (true);
drop policy if exists ct_select on public.contacts;
create policy ct_select on public.contacts for select to authenticated using (public.is_admin());

-- ---------- Droits d'accès par l'API ----------
grant usage on schema public to anon, authenticated;
grant select on public.companies to anon;
grant insert on public.contacts to anon;
grant select, insert, update on public.companies, public.requests, public.quotes, public.shipments, public.notifications to authenticated;
grant select on public.profiles to authenticated;
grant select, insert on public.chat_messages, public.contacts to authenticated;
grant usage on sequence public.req_seq to authenticated;
grant execute on function public.alloc_req_ids(int) to authenticated;
grant execute on function public.my_co(), public.my_role(), public.is_admin(), public.co_verified(text), public.ship_party(bigint) to authenticated;

-- ---------- Temps réel ----------
do $$ begin
  begin alter publication supabase_realtime add table public.requests; exception when others then null; end;
  begin alter publication supabase_realtime add table public.quotes; exception when others then null; end;
  begin alter publication supabase_realtime add table public.shipments; exception when others then null; end;
  begin alter publication supabase_realtime add table public.notifications; exception when others then null; end;
  begin alter publication supabase_realtime add table public.companies; exception when others then null; end;
  begin alter publication supabase_realtime add table public.chat_messages; exception when others then null; end;
end $$;

select 'TuniFlow : base prête ✅' as resultat;
