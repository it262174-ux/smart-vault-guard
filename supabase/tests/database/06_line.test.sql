-- ============================================================
-- LINE 通知のテスト（実際には送らない。送信待ちの列を確かめて、最後に rollback）
-- ============================================================
begin;
create extension if not exists pgtap with schema extensions;
select plan(13);

do $$ begin
  delete from vault.secrets where name in ('line_channel_token', 'line_to');
exception when insufficient_privilege then
  raise notice 'vault.secrets を消す権限がありません';
end $$;
create table public.t06_q as select coalesce(max(id), 0) as base from net.http_request_queue;
create function public.t06_reqs() returns setof net.http_request_queue language sql as $$
  select * from net.http_request_queue where id > (select base from public.t06_q) order by id
$$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000006a1', 't06-shelf@pgtap.invalid');
insert into public.devices (id, name, kind, status, armed, last_seen_at) values
  ('00000000-0000-0000-0000-0000000006a1', 'テスト棚L', 'SHELF', 'ONLINE', true, now());
insert into public.items (id, class_name, display_name) values ('00000000-0000-0000-0000-0000000006b1', 't06_cup', 'カップ');

-- ---------- 設定なし ----------
select is(private.send_line('x'), false, 'LINE の設定がなければ送らない');
select is(to_regprocedure('private.send_discord(text)'), null, 'Discord への送信は削除済み');

-- ---------- 形のおかしい設定は送らない ----------
select vault.create_secret('abcdefghijklmnopqrstuvwxyz0123456789+/=', 'line_channel_token', 'pgTAP');
select vault.create_secret('U123', 'line_to', 'pgTAP');
select is(private.send_line('x'), false, 'ユーザー ID の形がおかしければ送らない');
select vault.update_secret((select id from vault.secrets where name = 'line_to'), 'Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, https://evil.example');
select is(private.send_line('x'), false, '1 つでも変な宛先があれば送らない');
select is((select count(*)::int from public.t06_reqs()), 0, 'ここまで何も送っていない');

-- ---------- 正しい設定（2 人） ----------
select vault.update_secret((select id from vault.secrets where name = 'line_to'), 'U0123456789abcdef0123456789abcdef, Ufedcba9876543210fedcba9876543210');
select public.append_audit_log('THEFT', null, '00000000-0000-0000-0000-0000000006b1', '00000000-0000-0000-0000-0000000006a1',
  'SYSTEM_ALERT', '{}'::jsonb, null);
select is((select count(*)::int from public.t06_reqs()), 1, '盗難で LINE に 1 回送る');
select is((select url from public.t06_reqs() limit 1), 'https://api.line.me/v2/bot/message/multicast', '送り先は LINE の API だけ');
select is((select headers ->> 'Authorization' from public.t06_reqs() limit 1),
  'Bearer abcdefghijklmnopqrstuvwxyz0123456789+/=', 'トークンはヘッダーで送る');
select is((select convert_from(body, 'UTF8')::jsonb -> 'to' from public.t06_reqs() limit 1),
  '["U0123456789abcdef0123456789abcdef", "Ufedcba9876543210fedcba9876543210"]'::jsonb, '2 人に送る');
select ok((select convert_from(body, 'UTF8')::jsonb #>> '{messages,0,text}' from public.t06_reqs() limit 1) like '🚨 盗難の可能性：カップ（テスト棚L）%',
  '文面（LINE では ** を外す）');

-- ---------- 画面から ----------
set local role authenticated;
set local request.jwt.claims to '{"sub":"00000000-0000-0000-0000-0000000006f1","role":"authenticated","app_metadata":{"role":"teacher"}}';
select is(public.ops_status() - 'jobs', '{"line": true, "line_links": 2}'::jsonb, '運用の状態は LINE だけ（トークンや ID は返さず、人数だけ）');
set local request.jwt.claims to '{"sub":"00000000-0000-0000-0000-0000000006f2","role":"authenticated","app_metadata":{"role":"admin"}}';
select lives_ok($$select public.send_test_notification()$$, '管理者はテスト通知を送れる');
reset role;
select is((select url from public.t06_reqs() order by id desc limit 1), 'https://api.line.me/v2/bot/message/multicast', 'テスト通知は LINE へ');

select * from finish();
rollback;
