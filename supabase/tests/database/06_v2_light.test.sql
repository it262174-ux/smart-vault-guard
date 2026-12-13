-- ============================================================
-- v2（かるい版）のテスト：PIN・管理者の ON/OFF・LINE 連携・ペアリング・アドバンス AI の学習
-- LINE には実際には送らない（送信待ちの列を確かめる。最後に rollback するので送られない）
-- ============================================================
begin;
create extension if not exists pgtap with schema extensions;
select plan(69);

-- ---------- 準備（postgres として） ----------
do $$ begin
  delete from vault.secrets where name in ('line_channel_token', 'line_to');
exception when insufficient_privilege then
  raise notice 'vault.secrets を消す権限がありません';
end $$;
update private.guard_settings set pin_hash = null;
delete from private.pin_attempts;
delete from private.line_links;
delete from private.line_link_codes;
delete from private.pairing_codes;
-- 管理者の LINE（前の設定の line_to）。通知はここに届く
select vault.create_secret('test-channel-token-0123456789abcdefghijklmnop', 'line_channel_token', 'pgTAP');
select vault.create_secret('Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'line_to', 'pgTAP');

create table public.t06_q as select coalesce(max(id), 0) as base from net.http_request_queue;
create function public.t06_sent(p_like text) returns int language sql as $$
  select count(*)::int from net.http_request_queue
   where id > (select base from public.t06_q) and convert_from(body, 'UTF8') like p_like
$$;
create function public.t06_line_last() returns jsonb language sql as $$
  select convert_from(body, 'UTF8')::jsonb from net.http_request_queue
   where url like 'https://api.line.me/%' order by id desc limit 1
$$;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000006a1', 't06-shelf1@pgtap.invalid'),
  ('00000000-0000-0000-0000-0000000006a2', 't06-shelf2@pgtap.invalid'),
  ('00000000-0000-0000-0000-0000000006a3', 't06-paired@pgtap.invalid');
insert into public.devices (id, name, kind, status, armed, last_seen_at) values
  ('00000000-0000-0000-0000-0000000006a1', 'テスト見張り1', 'SHELF', 'ONLINE', false, now()),
  ('00000000-0000-0000-0000-0000000006a2', 'テスト見張り2', 'SHELF', 'OFFLINE', false, now() - interval '1 hour');
insert into public.items (id, class_name, display_name, device_id) values
  ('00000000-0000-0000-0000-0000000006b1', 't06_pc', '**ノートPC**', '00000000-0000-0000-0000-0000000006a1');

-- ============================================================
-- PIN と警備モード
-- ============================================================
set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006a1","role":"authenticated","app_metadata":{"role":"device"}}';
select is(public.guard_pin_is_set(), false, '最初は PIN なし');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006f2","role":"authenticated","app_metadata":{"role":"teacher"}}';
select throws_ok($$select public.admin_set_guard_pin('2468')$$, '42501', null, '先生は PIN を決められない');
select throws_ok($$select public.admin_set_guard_mode('00000000-0000-0000-0000-0000000006a1', true)$$, '42501', null, '先生は遠くから ON にできない');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006f1","role":"authenticated","app_metadata":{"role":"admin"}}';
select throws_ok($$select public.admin_set_guard_pin('12ab')$$, '22023', null, 'PIN は数字だけ');
select throws_ok($$select public.admin_set_guard_pin('123')$$, '22023', null, 'PIN は 4 桁以上');
select is(public.admin_set_guard_pin('2468'), true, '管理者が PIN を決める');
select is(public.guard_pin_is_set(), true, 'PIN あり（管理者から見て）');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006a1","role":"authenticated","app_metadata":{"role":"device"}}';
select throws_ok($$select public.admin_set_guard_mode('00000000-0000-0000-0000-0000000006a1', true)$$, '42501', null, '端末は管理者用の関数を使えない');
select is(public.set_guard_mode(true), true, '見張りスマホで ON（PIN はいらない）');
select throws_ok($$select public.set_guard_mode(false)$$, '28P01', null, 'PIN があると、古い呼び方では OFF にできない');
select is(public.device_guard_off(null) ->> 'error', 'wrong_pin', 'PIN なしでは OFF にできない');
select is(public.device_guard_off('0000') ->> 'left', '3', 'まちがえると残り回数が減る');
select is(public.device_guard_off('1111') ->> 'left', '2', 'もう一度まちがえる');
select is(public.device_guard_off('2222') ->> 'left', '1', 'あと 1 回');
select is(public.device_guard_off('3333') ->> 'error', 'locked', '5 回まちがえるとロック');
select is(public.device_guard_off('2468') ->> 'error', 'locked', 'ロック中は正しい PIN でも OFF にできない');

reset role;
select is((select armed from public.devices where id = '00000000-0000-0000-0000-0000000006a1'), true, 'ロック中は警備中のまま');
select is((select count(*)::int from public.audit_logs where event_type = 'PIN_FAILED' and device_id = '00000000-0000-0000-0000-0000000006a1'), 1, 'ロックしたことが 1 回だけ記録される');
select is(public.t06_sent('%PIN を 5 回まちがえました%'), 1, 'ロックは通知される');
update private.pin_attempts set locked_until = now() - interval '1 second'; -- 5 分たったことにする

set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006a1","role":"authenticated","app_metadata":{"role":"device"}}';
select is(public.device_guard_off('2468') ->> 'ok', 'true', '5 分後、正しい PIN で OFF');
select is(public.device_guard_off('2468') ->> 'armed', 'false', 'もう OFF（何度呼んでも同じ）');

reset role;
select is((select count(*)::int from public.audit_logs where event_type = 'GUARD_OFF' and device_id = '00000000-0000-0000-0000-0000000006a1' and detail ->> 'by' = 'pin'), 1, 'PIN で OFF にしたことが記録される');
select is((select count(*)::int from private.pin_attempts), 0, '成功したらまちがいの回数は消える');

set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006f1","role":"authenticated","app_metadata":{"role":"admin"}}';
select throws_ok($$select public.admin_set_guard_mode('00000000-0000-0000-0000-0000000006a2', true)$$, '55000', null, 'カメラが止まっている端末は ON にできない');
select is(public.admin_set_guard_mode('00000000-0000-0000-0000-0000000006a1', true), true, '管理者がどこからでも ON');
select is(public.admin_set_guard_mode('00000000-0000-0000-0000-0000000006a1', false), false, '管理者は PIN なしで OFF');
reset role;
select is(public.t06_sent('%OFF になりました（テスト見張り1・管理者が操作）%'), 1, '管理者の OFF は「管理者が操作」と通知');

-- ============================================================
-- LINE
-- ============================================================
select vault.update_secret((select id from vault.secrets where name = 'line_channel_token'), 'short');
select is(private.send_line('x'), false, 'トークンの形がおかしければ送らない');
select vault.update_secret((select id from vault.secrets where name = 'line_channel_token'), 'test-channel-token-0123456789abcdefghijklmnop');
select vault.update_secret((select id from vault.secrets where name = 'line_to'), '');
select is(private.send_line('x'), false, 'だれも連携していなければ送らない');

set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006f2","role":"authenticated","app_metadata":{"role":"teacher"}}';
select throws_ok($$select public.admin_create_line_code()$$, '42501', null, '先生は連携コードを出せない');
select throws_ok($$select public.line_link_with_code('U0123456789abcdef0123456789abcdef', '123456')$$, '42501', null, 'ログインした人は連携関数を直接呼べない');
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006f1","role":"authenticated","app_metadata":{"role":"admin"}}';
select set_config('t06.code', public.admin_create_line_code() ->> 'code', true);
select ok(current_setting('t06.code') ~ '^[0-9]{6}$', '管理者が 6 桁の連携コードを出す');
select set_config('t06.wrong', lpad(((current_setting('t06.code')::int + 1) % 1000000)::text, 6, '0'), true);

set local role service_role;
select is(public.line_link_with_code('Ubad', current_setting('t06.code')), 'bad_request', '形のおかしい ID は断る');
select is(public.line_link_with_code('U0123456789abcdef0123456789abcdef', current_setting('t06.wrong')), 'wrong', 'まちがったコード');
select is(public.line_link_with_code('U0123456789abcdef0123456789abcdef', current_setting('t06.code')), 'linked', '正しいコードで連携');
select is(public.line_link_with_code('U0123456789abcdef0123456789abcdef', current_setting('t06.code')), 'already', 'もう連携している');
select is(public.line_link_with_code('Ufedcba9876543210fedcba9876543210', current_setting('t06.code')), 'expired', 'コードは 1 回だけ使える');

reset role;
select is(public.t06_line_last() -> 'to', '["U0123456789abcdef0123456789abcdef"]'::jsonb, '連携のお知らせは本人だけに送る');
select is(public.t06_sent('%コードが違います%'), 1, 'まちがったコードには「違います」と返す');
select public.append_audit_log('THEFT', null, '00000000-0000-0000-0000-0000000006b1', '00000000-0000-0000-0000-0000000006a1', 'SYSTEM_ALERT', '{}'::jsonb, null);
select ok(public.t06_line_last() -> 'messages' -> 0 ->> 'text' like '🚨 盗難の可能性：ノートPC（テスト見張り1）%', '盗難は LINE へ（** は外す）');
select is(public.t06_sent('%盗難の可能性%'), 1, '盗難は LINE に 1 回だけ');
select is((select headers ->> 'Authorization' from net.http_request_queue where url like 'https://api.line.me/%' order by id desc limit 1),
  'Bearer test-channel-token-0123456789abcdefghijklmnop', 'トークンは Vault から読む');

set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006f2","role":"authenticated","app_metadata":{"role":"teacher"}}';
select ok((public.admin_line_status() ->> 'token')::boolean and public.admin_line_status() -> 'links' -> 0 ->> 'label' = 'LINE …cdef',
  '先生は連携の状態を見られる（ID は最後の 4 文字だけ）');
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006f1","role":"authenticated","app_metadata":{"role":"admin"}}';
select is((public.ops_status() ->> 'line_links')::int, 1, '運用の状態に LINE の人数が出る');
select set_config('t06.code', public.admin_create_line_code() ->> 'code', true);
select set_config('t06.wrong', lpad(((current_setting('t06.code')::int + 1) % 1000000)::text, 6, '0'), true);
set local role service_role;
select public.line_link_with_code('Ufedcba9876543210fedcba9876543210', current_setting('t06.wrong')) from generate_series(1, 10);
select is(public.line_link_with_code('Ufedcba9876543210fedcba9876543210', current_setting('t06.code')), 'expired', '10 回まちがえるとコードは使えなくなる');
select is(public.line_unlink('U0123456789abcdef0123456789abcdef'), true, 'ブロックされたら連携を外す');
reset role;
select vault.update_secret((select id from vault.secrets where name = 'line_to'), 'Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
insert into private.line_links (line_user_id) values ('U0123456789abcdef0123456789abcdef'), ('Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
select is(private.line_recipients(), array['Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'U0123456789abcdef0123456789abcdef'],
  'Vault の line_to と連携した人の両方へ（同じ人は 1 回だけ）');
delete from private.line_links;

-- ============================================================
-- ペアリング
-- ============================================================
set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006f1","role":"authenticated","app_metadata":{"role":"admin"}}';
select throws_ok($$select public.admin_create_pairing_code('  ')$$, '22023', null, '名前は必要');
select set_config('t06.pair', public.admin_create_pairing_code('棚スマホ3') ->> 'code', true);
select set_config('t06.pairwrong', lpad(((current_setting('t06.pair')::int + 1) % 1000000)::text, 6, '0'), true);
select throws_ok($$select public.pair_claim('123456')$$, '42501', null, 'ログインした人はペアリング関数を直接呼べない');

set local role service_role;
select is(public.pair_claim(current_setting('t06.pairwrong')) ->> 'error', 'wrong', 'まちがったペアリングコード');
select is(public.pair_claim(current_setting('t06.pair')) ->> 'name', '棚スマホ3', '正しいコードで端末の名前がわかる');
select is(public.pair_claim(current_setting('t06.pair')) ->> 'error', 'expired', 'ペアリングコードは 1 回だけ');
select lives_ok($$select public.pair_register_device('00000000-0000-0000-0000-0000000006a3', '棚スマホ3')$$, '端末として登録');
reset role;
select is((select kind || '/' || armed::text from public.devices where id = '00000000-0000-0000-0000-0000000006a3'), 'SHELF/false', '見張りスマホ（警備 OFF）として登録される');

-- ============================================================
-- アドバンス AI の学習（Storage と依頼）
-- ============================================================
select is((select count(*)::int from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'svg:%'), 3,
  'Storage のポリシーが 3 つある（読む・上げる・上書き）');
set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006a1","role":"authenticated","app_metadata":{"role":"device"}}';
select ok(private.storage_can_write('datasets', '00000000-0000-0000-0000-0000000006a1/dataset.zip')
      and private.storage_can_read('models', '00000000-0000-0000-0000-0000000006a1/svg-yolo.onnx'),
  '見張りスマホは自分のフォルダにデータを上げ、自分のモデルを読める');
select ok(not private.storage_can_write('datasets', '00000000-0000-0000-0000-0000000006a2/dataset.zip')
      and not private.storage_can_read('models', '00000000-0000-0000-0000-0000000006a2/svg-yolo.onnx')
      and not private.storage_can_read('datasets', 'dataset.zip'),
  'ほかの端末のフォルダは読めない・書けない');
select ok(not private.storage_can_write('models', '00000000-0000-0000-0000-0000000006a1/svg-yolo.onnx')
      and not private.storage_can_write('snapshots', '00000000-0000-0000-0000-0000000006a1/x.jpg'),
  '端末はモデルを書けない（ほかのバケットも）');
select ok(public.create_train_job() > 0 and public.create_train_job() > 0, '学習を依頼する（2 回目は前の依頼を取り消す）');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-000000000611","role":"authenticated","app_metadata":{"role":"trainer"}}';
select ok(private.storage_can_read('datasets', '00000000-0000-0000-0000-0000000006a1/dataset.zip')
      and private.storage_can_write('models', '00000000-0000-0000-0000-0000000006a1/svg-yolo.onnx')
      and not private.storage_can_write('datasets', '00000000-0000-0000-0000-0000000006a1/dataset.zip'),
  '学習用アカウントはデータを読み、モデルを書ける（データは書けない）');
select set_config('t06.job', public.trainer_next_job() ->> 'id', true);
select is(public.trainer_next_job(), null, '依頼は 1 つだけ（取り消した依頼は取らない）');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006a2","role":"authenticated","app_metadata":{"role":"device"}}';
select is((select count(*)::int from public.train_jobs), 0, 'ほかの端末の学習の依頼は見えない');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000006a1","role":"authenticated","app_metadata":{"role":"device"}}';
select is((select string_agg(status, ',' order by id) from public.train_jobs), 'CANCELED,RUNNING', '自分の依頼は見える（実行中になった）');
select throws_ok($$select public.create_train_job()$$, '55000', null, '学習中は新しく依頼できない');
select throws_ok($$select public.trainer_next_job()$$, '42501', null, '端末は依頼を取れない');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-000000000611","role":"authenticated","app_metadata":{"role":"trainer"}}';
select lives_ok(format('select public.trainer_finish_job(%s, true, 0.934, %L)', current_setting('t06.job'), 'ok'), '学習の終わりを知らせる');
select throws_ok(format('select public.trainer_finish_job(%s, true, 0.9, null)', current_setting('t06.job')), 'P0002', null, '終わった学習は 2 回知らせられない');

reset role;
select is(public.t06_sent('%学習が終わりました（mAP50 0.934）%'), 1, '学習が終わったら通知');
select is((select v.ok from public.verify_audit_chain() v), true, 'ハッシュチェーンは壊れていない');

select * from finish();
rollback;
