-- ============================================================
-- 運用の自動化（LINE 通知・OFFLINE 判定・妨害の記録・保存期間・keep-alive）のテスト
-- LINE には実際には送らない（送る前の「送信待ちの列」を確かめる。最後に rollback するので送られない）
-- ============================================================
begin;
create extension if not exists pgtap with schema extensions;
select plan(30);

-- ---------- 準備 ----------
-- 手元の DB に通知先が入っていても、テストの中だけ消す（rollback で元に戻る）
do $$ begin
  delete from vault.secrets where name in ('line_channel_token', 'line_to');
exception when insufficient_privilege then
  raise notice 'vault.secrets を消す権限がありません（通知先が未設定なら問題なし）';
end $$;
create table public.t05_q as select coalesce(max(id), 0) as base from net.http_request_queue;
create function public.t05_sent() returns int language sql as $$
  select count(*)::int from net.http_request_queue where id > (select base from public.t05_q)
$$;
create function public.t05_last() returns jsonb language sql as $$
  select convert_from(body, 'UTF8')::jsonb from net.http_request_queue order by id desc limit 1
$$;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000005a1', 't05-shelf-armed@pgtap.invalid'),
  ('00000000-0000-0000-0000-0000000005a2', 't05-shelf-off@pgtap.invalid'),
  ('00000000-0000-0000-0000-0000000005e1', 't05-entrance@pgtap.invalid');
-- ローカル DB にある本物の端末はテストの数に入れない（rollback で元に戻る）
update public.devices set status = 'OFFLINE';
insert into public.devices (id, name, kind, status, armed, last_seen_at) values
  ('00000000-0000-0000-0000-0000000005a1', 'テスト棚A', 'SHELF', 'ONLINE', true, now() - interval '5 minutes'),
  ('00000000-0000-0000-0000-0000000005a2', 'テスト棚B', 'SHELF', 'ONLINE', false, now() - interval '5 minutes'),
  ('00000000-0000-0000-0000-0000000005e1', 'テスト入口', 'ENTRANCE', 'ONLINE', false, now());
insert into public.items (id, class_name, display_name) values
  ('00000000-0000-0000-0000-0000000005b1', 't05_box', '@everyone 箱');

-- ---------- LINE ----------
select is(private.send_line('x'), false, '通知先が未設定なら送らない');
select vault.create_secret('abcdefghijklmnopqrstuvwxyz0123456789+/=', 'line_channel_token', 'pgTAP');
select vault.create_secret('U0123456789abcdef0123456789abcdef', 'line_to', 'pgTAP');
select is(private.send_line('テスト'), true, '設定すると送信待ちに入る');
select is(public.t05_sent(), 1, '送信待ちが 1 件');

-- ---------- 返事のない端末 → OFFLINE ----------
select is(private.check_offline(), 2, '5 分返事のない棚スマホ 2 台が OFFLINE');
select is((select status from public.devices where id = '00000000-0000-0000-0000-0000000005e1'), 'ONLINE', '返事のある入口スマホはそのまま');
select is(public.t05_sent(), 2, 'LINE に行くのは「警備中」の棚スマホだけ');
select ok(public.t05_last() #>> '{messages,0,text}' like '%応答しません%テスト棚A%', '通知の文面');
select is(private.check_offline(), 0, '2 回目は何もしない（同じ通知をくり返さない）');

-- ---------- 盗難の通知 ----------
select public.append_audit_log('THEFT', null, '00000000-0000-0000-0000-0000000005b1', '00000000-0000-0000-0000-0000000005a1',
  'SYSTEM_ALERT', '{}'::jsonb, null);
select ok(public.t05_last() #>> '{messages,0,text}' like '🚨 盗難の可能性：@everyone 箱%', '盗難は LINE へ（** は外す）');
select is((select url from net.http_request_queue order by id desc limit 1), 'https://api.line.me/v2/bot/message/multicast', '送り先は LINE の API だけ');
select public.append_audit_log('AUTH_OK', null, null, '00000000-0000-0000-0000-0000000005e1', 'ALLOW', '{}'::jsonb, null);
select is(public.t05_sent(), 3, 'ふつうの本人確認は通知しない');

-- ---------- カメラの妨害 ----------
set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000005e1","role":"authenticated","app_metadata":{"role":"device"}}';
select isnt(public.device_heartbeat(5, 0, true, 'レンズが隠されたか、真っ暗です'), null, '妨害の heartbeat');
select isnt(public.device_heartbeat(5, 0, true, 'レンズが隠されたか、真っ暗です'), null, 'もう一度（記録は増えないはず）');
select isnt(public.device_heartbeat(120, 1.2), null, '引数 2 つの古い呼び方も使える（正常にもどる）');
select isnt(public.device_heartbeat(5, 0, true, 'https://example.com を見て'), null, 'すぐまた妨害（1 分以内なので記録しない）');
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000005f2","role":"authenticated","app_metadata":{"role":"teacher"}}';
select throws_ok($$select public.device_heartbeat(1, 1)$$, '42501', null, '先生は heartbeat を送れない');
select is((public.ops_status() ->> 'line')::boolean, true, '先生は運用の状態を見られる（トークンは返さない）');
select throws_ok($$select public.send_test_notification()$$, '42501', null, '先生はテスト通知を送れない');
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000005f1","role":"authenticated","app_metadata":{"role":"admin"}}';
select lives_ok($$select public.send_test_notification()$$, '管理者はテスト通知を送れる');

reset role;
select is(
  (select count(*)::int from public.audit_logs where event_type = 'SABOTAGE' and device_id = '00000000-0000-0000-0000-0000000005e1'),
  1, '妨害は「なった瞬間」だけ・1 分に 1 回まで記録');
select ok(public.t05_sent() = 5 and (select count(*) from net.http_request_queue where convert_from(body, 'UTF8') like '%カメラの妨害%レンズが隠されたか、真っ暗です%') = 1,
  '妨害とテスト通知が LINE へ');
-- 決まっていない文のテストは、別の端末で（1 分に 1 回の制限にかからないように）
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000005e2', 't05-entrance2@pgtap.invalid');
insert into public.devices (id, name, kind, status, last_seen_at) values
  ('00000000-0000-0000-0000-0000000005e2', 'テスト入口2', 'ENTRANCE', 'ONLINE', now());
set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000005e2","role":"authenticated","app_metadata":{"role":"device"}}';
select isnt(public.device_heartbeat(5, 0, true, '<https://example.com> 見て'), null, '決まっていない文の妨害');
reset role;
select is((select detail ->> 'reason' from public.audit_logs where event_type = 'SABOTAGE' and device_id = '00000000-0000-0000-0000-0000000005e2'),
  'カメラの異常', 'LINE に出る理由はアプリの決まった文だけ（それ以外は「カメラの異常」）');

-- ---------- 保存期間 ----------
insert into public.people (id, student_no, display_name, role, consent_at, delete_after) values
  ('00000000-0000-0000-0000-0000000005c1', 'T05OLD', '卒業した人', 'STUDENT', now() - interval '3 years', current_date - 1),
  ('00000000-0000-0000-0000-0000000005c2', 'T05NOW', '在学中の人', 'STUDENT', now(), current_date + 365);
insert into public.snapshots (device_id, item_id, label, image, sha256, taken_at) values
  ('00000000-0000-0000-0000-0000000005a1', null, 'AT', '\xffd8ff'::bytea || convert_to(repeat('o', 200), 'UTF8'), 'old', now() - interval '31 days'),
  ('00000000-0000-0000-0000-0000000005a1', null, 'AT', '\xffd8ff'::bytea || convert_to(repeat('n', 200), 'UTF8'), 'new', now());
insert into public.auth_tickets (person_id, device_id, created_at, expires_at) values
  ('00000000-0000-0000-0000-0000000005c2', '00000000-0000-0000-0000-0000000005e1', now() - interval '2 days', now() - interval '2 days');
select private.run_retention();
select is((select count(*)::int from public.snapshots where sha256 in ('old', 'new')), 1, '30 日より古い写真だけ消える');
select is((select array_agg(student_no order by student_no)::text from public.people where student_no like 'T05%'), '{T05NOW}', '削除予定日を過ぎた人は消え、在学中の人は残る');
select is((select count(*)::int from public.audit_logs where event_type = 'UNENROLL' and person_id = '00000000-0000-0000-0000-0000000005c1' and detail ->> 'reason' = 'retention'), 1, '消したことは監査ログに残る');
select is((select count(*)::int from public.auth_tickets where person_id = '00000000-0000-0000-0000-0000000005c2'), 0, '古いチケットも消える');

-- ---------- 定期ジョブ・keep-alive ----------
select is((select count(*)::int from cron.job where jobname in ('svg-offline-check', 'svg-retention')), 2, '定期ジョブが 2 つ登録されている');
set local role anon;
select is(public.ping(), 'ok', 'keep-alive の ping はログインなしで呼べる（データは返さない）');

reset role;
select is((select v.ok from public.verify_audit_chain() v), true, 'ハッシュチェーンは壊れていない');

select * from finish();
rollback;
