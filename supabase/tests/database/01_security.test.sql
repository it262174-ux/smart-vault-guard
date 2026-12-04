-- ============================================================
-- セキュリティのテスト（npx supabase test db で実行）
-- 「漏れてはいけないものが本当に漏れないか」を毎回自動で確認する。
-- 最後に rollback するので、データは残らない。
-- ============================================================
begin;
create extension if not exists pgtap with schema extensions;
select plan(18);

-- ---------- 準備（postgres として） ----------
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000d1', 'device1@test.local');
insert into public.devices (id, name, kind) values
  ('00000000-0000-0000-0000-0000000000d1', '入口スマホ', 'ENTRANCE');
insert into public.people (id, student_no, display_name, role, consent_at) values
  ('00000000-0000-0000-0000-0000000000a1', 'T0001', 'テスト太郎', 'STUDENT', now());
insert into public.face_embeddings (person_id, embedding) values
  ('00000000-0000-0000-0000-0000000000a1', array_fill(0.1, array[128])::extensions.vector);

select is(
  (select count(*)::int from pg_tables where schemaname = 'public' and not rowsecurity),
  0,
  'public の全テーブルで RLS が有効'
);

-- ---------- ログインしていない人（anon） ----------
set local role anon;
select throws_ok('select * from public.people', '42501', null, 'anon は people を読めない');
select throws_ok('select * from public.face_embeddings', '42501', null, 'anon は顔データを読めない');
select throws_ok(
  $$select * from public.match_person(array_fill(0.1, array[128])::extensions.vector)$$,
  '42501', null, 'anon は顔照合を呼べない');

-- ---------- 管理者（admin） ----------
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000000f1","role":"authenticated","app_metadata":{"role":"admin"}}';
set local role authenticated;
select is((select count(*)::int from public.people), 1, 'admin は people を読める');
select throws_ok('select * from public.face_embeddings', '42501', null, 'admin でも顔データは読めない');
select throws_ok(
  $$insert into public.audit_logs (event_type, prev_hash, hash) values ('THEFT', 'x', 'y')$$,
  '42501', null, 'admin でもログを直接書けない');
select throws_ok(
  $$select public.append_audit_log('THEFT')$$,
  '42501', null, 'admin でもログ追記関数は呼べない');

-- ---------- 端末（device） ----------
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000000d1","role":"authenticated","app_metadata":{"role":"device"}}';
select is((select count(*)::int from public.people), 0, '端末は people を見られない');
select isnt((select public.device_heartbeat(120, 3.5)), null, '端末は heartbeat を送れる');
select is(
  (select status from public.devices where id = '00000000-0000-0000-0000-0000000000d1'),
  'ONLINE',
  'heartbeat で ONLINE になる');

-- ---------- 先生（teacher）は heartbeat を送れない ----------
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000000f2","role":"authenticated","app_metadata":{"role":"teacher"}}';
select throws_ok($$select public.device_heartbeat(100, 1)$$, '42501', null, '端末以外は heartbeat を送れない');

-- ---------- サーバー（service_role） ----------
reset role;
set local role service_role;
select lives_ok(
  $$select public.append_audit_log('AUTH_OK', p_person_id => '00000000-0000-0000-0000-0000000000a1', p_decision => 'ALLOW')$$,
  'サーバーはログを追記できる (1件目)');
select lives_ok(
  $$select public.append_audit_log('THEFT', p_decision => 'SYSTEM_ALERT', p_detail => '{"item":"projector"}')$$,
  'サーバーはログを追記できる (2件目)');
select is(
  (select display_name from public.match_person(array_fill(0.1, array[128])::extensions.vector)),
  'テスト太郎',
  '顔照合: 同じ特徴ベクトルなら本人と判定');
select is((select ok from public.verify_audit_chain()), true, 'ハッシュチェーンが正しい');
select throws_ok(
  $$update public.audit_logs set detail = '{"item":"tripod"}'$$,
  'P0001', null, 'サーバーでもログは書き換えられない');

-- ---------- 改ざんしたら検証で見つかるか ----------
-- （トリガーを一時的に外して、わざと書き換える）
reset role;
alter table public.audit_logs disable trigger audit_logs_no_update_delete;
update public.audit_logs set detail = '{"item":"tripod"}' where event_type = 'THEFT';
alter table public.audit_logs enable trigger audit_logs_no_update_delete;
select is((select ok from public.verify_audit_chain()), false, '改ざんすると検証で見つかる');

select * from finish();
rollback;
