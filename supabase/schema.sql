-- =====================================================================
-- Velvet: banco de dados com regras de acesso (Supabase / Postgres)
-- Cole tudo no SQL Editor do Supabase e clique em "Run".
-- Pode rodar de novo sem problema: ele recria funções e regras.
-- =====================================================================

-- ---------- perfis: quem é quem (só o servidor muda o papel) ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'client' check (role in ('master','pro','client')),
  salon_id text,
  created_at timestamptz not null default now()
);
alter table public.profiles enable row level security;

-- toda conta nova nasce como cliente
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles(id, role) values (new.id, 'client') on conflict (id) do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- funções de apoio às regras ----------
create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from public.profiles where id = auth.uid()
$$;
create or replace function public.my_salon() returns text
language sql stable security definer set search_path = public as $$
  select salon_id from public.profiles where id = auth.uid()
$$;
create or replace function public.is_master() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select role = 'master' from public.profiles where id = auth.uid()), false)
$$;
create or replace function public.is_staff(sid text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_master() or coalesce((select role = 'pro' and salon_id = sid from public.profiles where id = auth.uid()), false)
$$;

drop policy if exists "perfil: ver o próprio" on public.profiles;
create policy "perfil: ver o próprio" on public.profiles for select
  using (id = auth.uid() or public.is_master());

-- ---------- documentos do app ----------
-- col: accounts, privs, salons, clients, appts, posts, msgs, sales,
--      comments, payments, charges, leads
create table if not exists public.docs (
  col text not null,
  id text not null,
  salon_id text,
  owner uuid default auth.uid(),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (col, id),
  constraint col_ok check (col in ('accounts','privs','salons','clients','appts','posts','msgs','sales','comments','payments','charges','leads')),
  constraint size_ok check (pg_column_size(data) < 200000)
);
create index if not exists docs_salon on public.docs(col, salon_id);
create index if not exists docs_owner on public.docs(owner);
alter table public.docs enable row level security;
alter table public.docs replica identity full;

-- quem cria é o dono, e isso não muda; o servidor protege campos sensíveis
create or replace function public.docs_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  svc boolean := coalesce(auth.role(), '') = 'service_role';
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' then
    new.owner := old.owner;
    new.salon_id := old.salon_id;
  end if;
  if svc or public.is_master() or current_setting('velvet.trusted', true) = '1' then
    return new;
  end if;
  -- ninguém além do master muda plano, preço, vencimento ou marca de teste
  if new.col = 'salons' then
    if tg_op = 'INSERT' then
      raise exception 'só o master cria lojas';
    end if;
    new.data := new.data
      || jsonb_build_object('plan', old.data->'plan', 'price', old.data->'price',
                            'dueDate', old.data->'dueDate', 'trialEnds', old.data->'trialEnds',
                            'test', old.data->'test', 'slug', old.data->'slug');
    new.data := jsonb_strip_nulls(new.data);
  end if;
  -- conta: ninguém troca o próprio papel, loja ou marca de teste
  if new.col = 'accounts' then
    new.data := new.data || jsonb_build_object(
      'role', coalesce(public.my_role(), 'client'),
      'salonId', public.my_salon(),
      'test', case when tg_op = 'UPDATE' then old.data->'test' else null end);
    new.data := jsonb_strip_nulls(new.data);
  end if;
  -- publicação de cliente passa pela aprovação do espaço; curtidas só pela função
  if new.col = 'posts' and not public.is_staff(new.salon_id) then
    if tg_op = 'INSERT' then
      new.data := new.data || jsonb_build_object('likes', '[]'::jsonb, 'status',
        case when coalesce((select (data->>'approve')::boolean from public.docs where col = 'salons' and id = new.salon_id), true)
             then 'pendente' else 'ok' end);
    else
      new.data := new.data || jsonb_build_object('likes', coalesce(old.data->'likes', '[]'::jsonb), 'status', old.data->'status');
    end if;
  end if;
  -- agendamento feito pela cliente entra pendente; ela só pode cancelar
  if new.col = 'appts' and not public.is_staff(new.salon_id) then
    if tg_op = 'INSERT' then
      new.data := new.data || jsonb_build_object('status', 'pendente', 'depPaid', false);
    else
      new.data := old.data || jsonb_build_object('status',
        case when new.data->>'status' = 'cancelado' then 'cancelado' else old.data->>'status' end);
    end if;
  end if;
  -- ficha da cliente: ela não mexe na ficha técnica nem nas anotações do espaço
  if new.col = 'clients' and not public.is_staff(new.salon_id) and tg_op = 'UPDATE' then
    new.data := old.data || jsonb_build_object('name', new.data->'name', 'phone', new.data->'phone',
      'email', new.data->'email', 'birthday', new.data->'birthday',
      'accId', case when coalesce(old.data->>'accId', '') = '' and new.data->>'accId' = auth.uid()::text
                    then new.data->'accId' else old.data->'accId' end);
    new.data := jsonb_strip_nulls(new.data);
  end if;
  -- interessadas entram sempre como "novo"
  if new.col = 'leads' then
    new.owner := null;
    new.data := jsonb_build_object(
      'name', left(new.data->>'name', 120), 'salon', left(new.data->>'salon', 120),
      'phone', left(new.data->>'phone', 40), 'email', left(new.data->>'email', 160),
      'city', left(new.data->>'city', 120), 'cat', left(new.data->>'cat', 60),
      'status', 'novo', 'at', (extract(epoch from now()) * 1000)::bigint,
      'consentAt', case when new.data ? 'consentAt' then (extract(epoch from now()) * 1000)::bigint end);
    new.data := jsonb_strip_nulls(new.data);
  end if;
  return new;
end $$;
drop trigger if exists docs_guard on public.docs;
create trigger docs_guard before insert or update on public.docs
  for each row execute function public.docs_guard();

-- ---------- regras de leitura ----------
drop policy if exists "ler" on public.docs;
create policy "ler" on public.docs for select using (
  public.is_master()
  or col = 'salons'
  or (col = 'accounts' and auth.uid() is not null)
  or (col = 'privs' and owner = auth.uid())
  or (col in ('clients','appts') and (public.is_staff(salon_id) or owner = auth.uid()))
  or (col = 'clients' and data->>'accId' = auth.uid()::text)
  or (col = 'appts' and auth.uid() is not null)
  or (col = 'posts' and (data->>'status' = 'ok' or public.is_staff(salon_id) or owner = auth.uid()))
  or col = 'comments'
  or (col in ('msgs','sales','payments','charges') and public.is_staff(salon_id))
);

-- ---------- regras de criação ----------
drop policy if exists "criar" on public.docs;
create policy "criar" on public.docs for insert with check (
  public.is_master()
  or (col = 'leads')
  or (col in ('accounts','privs') and auth.uid() is not null and id = auth.uid()::text and owner = auth.uid())
  or (col in ('appts','posts','comments') and auth.uid() is not null and owner = auth.uid())
  or (col in ('clients','appts','posts','comments','msgs','sales') and public.is_staff(salon_id))
);

-- ---------- regras de alteração ----------
drop policy if exists "alterar" on public.docs;
create policy "alterar" on public.docs for update using (
  public.is_master()
  or (col in ('accounts','privs') and owner = auth.uid())
  or (col in ('salons','clients','appts','posts','comments','msgs','sales') and public.is_staff(salon_id))
  or (col in ('clients','appts','posts','comments') and owner = auth.uid())
  or (col = 'clients' and data->>'accId' = auth.uid()::text)
);

-- ---------- regras de exclusão ----------
drop policy if exists "excluir" on public.docs;
create policy "excluir" on public.docs for delete using (
  public.is_master()
  or (col in ('clients','appts','posts','comments','msgs','sales') and public.is_staff(salon_id))
  or (col in ('posts','comments') and owner = auth.uid())
);

-- ---------- curtir sem poder editar a publicação dos outros ----------
create or replace function public.toggle_like(post_id text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  uid text := auth.uid()::text;
  cur jsonb;
begin
  if uid is null then raise exception 'entre na sua conta'; end if;
  select data->'likes' into cur from public.docs where col = 'posts' and id = post_id and (data->>'status' = 'ok');
  if not found then raise exception 'publicação não encontrada'; end if;
  cur := coalesce(cur, '[]'::jsonb);
  if cur ? uid then
    cur := (select coalesce(jsonb_agg(x), '[]'::jsonb) from jsonb_array_elements_text(cur) x where x <> uid);
  else
    cur := cur || to_jsonb(uid);
  end if;
  perform set_config('velvet.trusted', '1', true);
  update public.docs set data = jsonb_set(data, '{likes}', cur) where col = 'posts' and id = post_id;
  perform set_config('velvet.trusted', '', true);
  return cur;
end $$;
revoke all on function public.toggle_like(text) from public, anon;
grant execute on function public.toggle_like(text) to authenticated;

-- ---------- cliente entra num espaço: liga a ficha que já existe ou cria uma ----------
create or replace function public.join_salon(sid text, nm text, ph text, em text, bd text) returns text
language plpgsql security definer set search_path = public as $$
declare
  uid text := auth.uid()::text;
  cid text;
  d text := regexp_replace(coalesce(ph, ''), '\D', '', 'g');
begin
  if uid is null then raise exception 'entre na sua conta'; end if;
  if not exists (select 1 from public.docs where col = 'salons' and id = sid) then raise exception 'espaço não encontrado'; end if;
  select id into cid from public.docs where col = 'clients' and salon_id = sid and data->>'accId' = uid limit 1;
  if cid is not null then return cid; end if;
  if length(d) >= 10 then
    select id into cid from public.docs
      where col = 'clients' and salon_id = sid and coalesce(data->>'accId', '') = ''
        and regexp_replace(coalesce(data->>'phone', ''), '\D', '', 'g') = d limit 1;
  end if;
  if cid is not null then
    update public.docs set data = data || jsonb_build_object('accId', uid, 'email', em) where col = 'clients' and id = cid;
    return cid;
  end if;
  cid := substr(md5(random()::text || clock_timestamp()::text), 1, 12);
  insert into public.docs(col, id, salon_id, owner, data) values ('clients', cid, sid, auth.uid(),
    jsonb_strip_nulls(jsonb_build_object('salonId', sid, 'name', left(nm, 120), 'phone', left(ph, 40), 'email', left(em, 160),
      'birthday', left(bd, 10), 'accId', uid, 'createdAt', (extract(epoch from now()) * 1000)::bigint)));
  return cid;
end $$;
revoke all on function public.join_salon(text,text,text,text,text) from public, anon;
grant execute on function public.join_salon(text,text,text,text,text) to authenticated;

-- ---------- permissões básicas ----------
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.docs to authenticated;
grant insert on public.docs to anon;
grant select on public.docs to anon;
grant select on public.profiles to authenticated;

-- ---------- tempo real ----------
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when others then null; end $$;

-- ---------- fotos ----------
insert into storage.buckets (id, name, public) values ('media', 'media', true)
  on conflict (id) do nothing;
drop policy if exists "media: enviar" on storage.objects;
create policy "media: enviar" on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "media: apagar" on storage.objects;
create policy "media: apagar" on storage.objects for delete to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
