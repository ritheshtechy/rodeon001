-- RodeOn cloud schema for Supabase. Paste the whole file into Supabase → SQL Editor → Run. It is safe to re-run.
-- One table holds every synced record as JSON (vehicles, journeys with their GPS route, fuel transactions,
-- expenses, commercial trips, documents, file metadata, profile and settings). The app is offline-first:
-- each device keeps a full local copy and syncs changes by server timestamp.

create table if not exists public.records (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  store text not null check (store in ('vehicles','journeys','fuel','expenses','commercial','documents','files','kv')),
  id text not null,
  data jsonb,
  deleted boolean not null default false,
  client_updated_at bigint not null,
  server_updated_at timestamptz not null default clock_timestamp(),
  primary key (user_id, store, id)
);
create index if not exists records_user_server_ts on public.records (user_id, server_updated_at);

create or replace function public.records_touch() returns trigger language plpgsql as $$
begin new.server_updated_at := clock_timestamp(); return new; end $$;
drop trigger if exists records_touch on public.records;
create trigger records_touch before insert or update on public.records for each row execute function public.records_touch();

-- Row-level security: a rider can only ever read or write their own rows.
alter table public.records enable row level security;
drop policy if exists "records: own rows" on public.records;
create policy "records: own rows" on public.records for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Private storage for documents, receipts and payment screenshots. No public URLs.
insert into storage.buckets (id, name, public, file_size_limit)
values ('rodeon-files', 'rodeon-files', false, 20971520)
on conflict (id) do update set public = false;

drop policy if exists "rodeon-files: read own" on storage.objects;
drop policy if exists "rodeon-files: insert own" on storage.objects;
drop policy if exists "rodeon-files: update own" on storage.objects;
drop policy if exists "rodeon-files: delete own" on storage.objects;
create policy "rodeon-files: read own" on storage.objects for select to authenticated
  using (bucket_id = 'rodeon-files' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "rodeon-files: insert own" on storage.objects for insert to authenticated
  with check (bucket_id = 'rodeon-files' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "rodeon-files: update own" on storage.objects for update to authenticated
  using (bucket_id = 'rodeon-files' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "rodeon-files: delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'rodeon-files' and (storage.foldername(name))[1] = auth.uid()::text);

-- PRD 7.3 account deletion: lets a signed-in rider delete their own login (records cascade).
create or replace function public.delete_my_account() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  delete from auth.users where id = auth.uid();
end $$;
revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
