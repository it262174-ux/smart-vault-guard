-- ============================================================
-- Smart Vault Guard: アクセス制御（RLS + 権限）
--
-- ログインアカウントの役割は app_metadata.role に入れる（本人は変更できない）
--   admin   : 管理者（ポリシー変更・人の削除ができる）
--   teacher : 先生（見るだけ）
--   device  : 倉庫の端末（heartbeat を送る・備品一覧を見る）
-- 顔照合・ログ追記はサーバー（Edge Function = service_role）だけが行う。
-- ============================================================

-- ---------- 1. まず全部閉じる（Default Deny） ----------
revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

-- これから作るテーブル・関数も、自動で公開されないようにする
alter default privileges for role postgres in schema public revoke all on tables    from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke execute on functions from public, anon, authenticated;

-- サーバー（Edge Function）用の権限ははっきり付けておく
grant select, insert, update, delete on all tables    in schema public to service_role;
grant usage, select                  on all sequences in schema public to service_role;

-- ---------- 2. 役割を読む関数（API には公開しない private スキーマ） ----------
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated, service_role;

create or replace function private.app_role()
returns text
language sql
stable
set search_path = ''
as $$
  select coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')
$$;
revoke all on function private.app_role() from public;
grant execute on function private.app_role() to authenticated, service_role;

-- ---------- 3. すべてのテーブルで RLS を有効にする ----------
alter table public.people          enable row level security;
alter table public.face_embeddings enable row level security;
alter table public.items           enable row level security;
alter table public.policies        enable row level security;
alter table public.loans           enable row level security;
alter table public.devices         enable row level security;
alter table public.audit_logs      enable row level security;

-- ---------- 4. 必要なものだけ開ける ----------

-- people: 管理者・先生は見られる。変更・削除は管理者だけ。登録はサーバー経由（同意＋顔データ）。
grant select, update, delete on public.people to authenticated;
create policy "people: staff can read" on public.people
  for select to authenticated
  using ((select private.app_role()) in ('admin', 'teacher'));
create policy "people: admin can update" on public.people
  for update to authenticated
  using ((select private.app_role()) = 'admin')
  with check ((select private.app_role()) = 'admin');
create policy "people: admin can delete" on public.people
  for delete to authenticated
  using ((select private.app_role()) = 'admin');

-- face_embeddings: 権限もポリシーも付けない → サーバー以外は誰も読めない・書けない

-- items: 管理者・先生・端末は見られる。変更は管理者だけ。
grant select, insert, update, delete on public.items to authenticated;
create policy "items: staff and devices can read" on public.items
  for select to authenticated
  using ((select private.app_role()) in ('admin', 'teacher', 'device'));
create policy "items: admin can insert" on public.items
  for insert to authenticated
  with check ((select private.app_role()) = 'admin');
create policy "items: admin can update" on public.items
  for update to authenticated
  using ((select private.app_role()) = 'admin')
  with check ((select private.app_role()) = 'admin');
create policy "items: admin can delete" on public.items
  for delete to authenticated
  using ((select private.app_role()) = 'admin');

-- policies: 管理者・先生は見られる。変更は管理者だけ（削除は不可）。
grant select, insert, update on public.policies to authenticated;
create policy "policies: staff can read" on public.policies
  for select to authenticated
  using ((select private.app_role()) in ('admin', 'teacher'));
create policy "policies: admin can insert" on public.policies
  for insert to authenticated
  with check ((select private.app_role()) = 'admin');
create policy "policies: admin can update" on public.policies
  for update to authenticated
  using ((select private.app_role()) = 'admin')
  with check ((select private.app_role()) = 'admin');

-- loans: 管理者・先生は見られる。手動の返却処理は管理者だけ。作成はサーバー経由。
grant select, update on public.loans to authenticated;
create policy "loans: staff can read" on public.loans
  for select to authenticated
  using ((select private.app_role()) in ('admin', 'teacher'));
create policy "loans: admin can update" on public.loans
  for update to authenticated
  using ((select private.app_role()) = 'admin')
  with check ((select private.app_role()) = 'admin');

-- devices: 管理者・先生は全部見られる。端末は自分の行だけ。更新は heartbeat 関数だけ。
grant select on public.devices to authenticated;
create policy "devices: staff can read all, device reads itself" on public.devices
  for select to authenticated
  using (
    (select private.app_role()) in ('admin', 'teacher')
    or id = (select auth.uid())
  );

-- audit_logs: 管理者・先生は見られる。追記はサーバーの関数だけ。変更・削除は誰もできない。
grant select on public.audit_logs to authenticated;
create policy "audit_logs: staff can read" on public.audit_logs
  for select to authenticated
  using ((select private.app_role()) in ('admin', 'teacher'));
