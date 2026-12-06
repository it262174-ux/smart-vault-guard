-- ============================================================
-- 盗難アラーム（警備モード・報告・証拠写真）のテスト
-- ============================================================
begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

-- ---------- 準備（postgres として） ----------
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000003a1', 't03-shelf1@pgtap.invalid'),
  ('00000000-0000-0000-0000-0000000003a2', 't03-shelf2@pgtap.invalid'),
  ('00000000-0000-0000-0000-0000000003e1', 't03-entrance@pgtap.invalid');
insert into public.devices (id, name, kind) values
  ('00000000-0000-0000-0000-0000000003a1', 'テスト棚1', 'SHELF'),
  ('00000000-0000-0000-0000-0000000003a2', 'テスト棚2', 'SHELF'),
  ('00000000-0000-0000-0000-0000000003e1', 'テスト入口', 'ENTRANCE');
insert into public.items (id, class_name, display_name, device_id) values
  ('00000000-0000-0000-0000-0000000003b1', 't03_a', 'テストA', '00000000-0000-0000-0000-0000000003a1'),
  ('00000000-0000-0000-0000-0000000003b2', 't03_b', 'テストB', '00000000-0000-0000-0000-0000000003a1'),
  ('00000000-0000-0000-0000-0000000003b3', 't03_c', 'テストC', '00000000-0000-0000-0000-0000000003a1');

-- 小さな JPEG の代わり：先頭 3 バイトが JPEG の印（FF D8 FF）のデータを base64 にしたもの

-- ---------- 警備モード ----------
set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000003f1","role":"authenticated","app_metadata":{"role":"teacher"}}';
select throws_ok($$select public.set_guard_mode(true)$$, '42501', null, '先生は警備モードを切り替えられない');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000003e1","role":"authenticated","app_metadata":{"role":"device"}}';
select throws_ok($$select public.set_guard_mode(true)$$, '42501', null, '入口スマホは警備モードを使えない');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000003a1","role":"authenticated","app_metadata":{"role":"device"}}';
select throws_ok(
  $$select public.report_item_status('00000000-0000-0000-0000-0000000003b1', false)$$,
  '55000', null, '警備モード OFF のときは報告できない');
select is(public.set_guard_mode(true), true, '棚スマホは警備モードを ON にできる');
select is((select armed from public.devices where id = '00000000-0000-0000-0000-0000000003a1'), true, 'ON がサーバーに記録される');

-- ---------- 消えた → 盗難アラーム ----------
select is(
  public.report_item_status('00000000-0000-0000-0000-0000000003b1', false, 0.97,
    array[encode('\xffd8ffe0'::bytea || convert_to(repeat('A', 200), 'UTF8'), 'base64'), encode('\xffd8ffe0'::bytea || convert_to(repeat('B', 200), 'UTF8'), 'base64'), encode('\xffd8ffe0'::bytea || convert_to(repeat('C', 200), 'UTF8'), 'base64')]) ->> 'alarm',
  'true', '「ない」が確定するとアラーム');
select is((select status from public.items where id = '00000000-0000-0000-0000-0000000003b1'), 'MISSING', '備品が MISSING になる');
select is(
  public.report_item_status('00000000-0000-0000-0000-0000000003b1', false) ->> 'changed',
  'false', '同じ報告をくり返してもログは増えない');

select throws_ok(
  $$select public.report_item_status('00000000-0000-0000-0000-0000000003b2', false, 0.9, array[encode(convert_to(repeat('x', 200), 'UTF8'), 'base64')])$$,
  '22023', null, 'JPEG 以外の写真は拒否');
select throws_ok(
  $$select public.report_item_status('00000000-0000-0000-0000-0000000003b2', false, 0.9,
      array[encode('\xffd8ffe0'::bytea || convert_to(repeat('A', 200), 'UTF8'), 'base64'), encode('\xffd8ffe0'::bytea || convert_to(repeat('B', 200), 'UTF8'), 'base64'), encode('\xffd8ffe0'::bytea || convert_to(repeat('C', 200), 'UTF8'), 'base64'), encode('\xffd8ffe0'::bytea || convert_to(repeat('D', 200), 'UTF8'), 'base64')])$$,
  '22023', null, '写真は 3 枚まで');
select is((select status from public.items where id = '00000000-0000-0000-0000-0000000003b2'), 'PRESENT', '拒否された報告では状態が変わらない');

-- ---------- 戻ってきた ----------
select is(
  public.report_item_status('00000000-0000-0000-0000-0000000003b1', true, 0.95) ->> 'status',
  'PRESENT', '戻ると PRESENT');

-- ---------- 他の棚スマホ ----------
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000003a2","role":"authenticated","app_metadata":{"role":"device"}}';
select is(public.set_guard_mode(true), true, '棚スマホ2 も ON');
select throws_ok(
  $$select public.report_item_status('00000000-0000-0000-0000-0000000003b1', false)$$,
  '42501', null, '枠を持っていない棚スマホは報告できない');

-- ---------- 写真を見る ----------
select throws_ok($$select count(*) from public.snapshots$$, '42501', null, '端末は写真テーブルを直接読めない');
select throws_ok(
  $$select public.get_snapshot((select (detail -> 'snapshots' ->> 0)::uuid from public.audit_logs where event_type = 'THEFT' order by seq desc limit 1))$$,
  '42501', null, '端末は写真を見られない');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000003f1","role":"authenticated","app_metadata":{"role":"teacher"}}';
select is(
  left(public.get_snapshot((select (detail -> 'snapshots' ->> 1)::uuid from public.audit_logs
                            where event_type = 'THEFT' and item_id = '00000000-0000-0000-0000-0000000003b1')), 23),
  'data:image/jpeg;base64,', '先生は証拠写真を見られる');

-- ---------- サーバー側の確認（postgres に戻る） ----------
reset role;
select is(
  (select count(*)::int from public.snapshots where item_id = '00000000-0000-0000-0000-0000000003b1'),
  3, '写真 3 枚が保存される');
select is(
  (select l.detail -> 'sha256' ->> 1 from public.audit_logs l
    where l.event_type = 'THEFT' and l.item_id = '00000000-0000-0000-0000-0000000003b1'),
  (select encode(sha256(s.image), 'hex') from public.snapshots s
    where s.item_id = '00000000-0000-0000-0000-0000000003b1' and s.label = 'AT'),
  '写真の SHA-256 がハッシュチェーンに入る');
select is(
  (select array_agg(event_type order by seq)::text from public.audit_logs
    where device_id = '00000000-0000-0000-0000-0000000003a1'),
  '{GUARD_ON,THEFT,RECOVERED}', 'ログの順番：ON → 盗難 → 戻った');
select throws_ok($$update public.snapshots set label = 'AFTER'$$, 'P0001', null, '写真は書き換えられない');

-- 貸出中の備品と、写真の保存しすぎ
insert into public.loans (item_id) values ('00000000-0000-0000-0000-0000000003b2');
insert into public.snapshots (device_id, item_id, label, image, sha256)
select '00000000-0000-0000-0000-0000000003a1', null, 'AT', '\xffd8ffe0'::bytea || convert_to(repeat('E', 200), 'UTF8'), 'x'
  from generate_series(1, 60);

set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000003a1","role":"authenticated","app_metadata":{"role":"device"}}';
select is(
  public.report_item_status('00000000-0000-0000-0000-0000000003b2', false) ->> 'status',
  'BORROWED', '貸出中の備品が消えても盗難にしない');
select is(
  public.report_item_status('00000000-0000-0000-0000-0000000003b3', false, 0.9, array[encode('\xffd8ffe0'::bytea || convert_to(repeat('F', 200), 'UTF8'), 'base64')]) ->> 'alarm',
  'true', '写真が多すぎてもアラームは出る');

reset role;
select is(
  (select (detail ->> 'snapshots_skipped') from public.audit_logs
    where event_type = 'THEFT' and item_id = '00000000-0000-0000-0000-0000000003b3'),
  'true', '1 時間 60 枚を超えた写真は保存しない（ログには残す）');
select is((select ok from public.verify_audit_chain()), true, 'ハッシュチェーンは壊れていない');

select * from finish();
rollback;
