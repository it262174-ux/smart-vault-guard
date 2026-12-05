-- ============================================================
-- 棚の枠（set_item_slot）のテスト
-- ============================================================
begin;
create extension if not exists pgtap with schema extensions;
select plan(8);

-- ---------- 準備 ----------
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000d1', 't02-entrance@pgtap.invalid'),
  ('00000000-0000-0000-0000-0000000000d2', 't02-shelf@pgtap.invalid');
insert into public.devices (id, name, kind) values
  ('00000000-0000-0000-0000-0000000000d1', '入口スマホ', 'ENTRANCE'),
  ('00000000-0000-0000-0000-0000000000d2', '棚スマホ', 'SHELF');
insert into public.items (id, class_name, display_name) values
  ('00000000-0000-0000-0000-0000000000b1', 'test_item', 'テスト備品');

-- ---------- 入口スマホは登録できない ----------
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000000d1","role":"authenticated","app_metadata":{"role":"device"}}';
set local role authenticated;
select throws_ok(
  $$select public.set_item_slot('00000000-0000-0000-0000-0000000000b1', '{"x":0.1,"y":0.1,"w":0.3,"h":0.3}')$$,
  '42501', null, '入口スマホは枠を登録できない');

-- ---------- 棚スマホは登録できる ----------
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000000d2","role":"authenticated","app_metadata":{"role":"device"}}';
select lives_ok(
  $$select public.set_item_slot('00000000-0000-0000-0000-0000000000b1', '{"x":0.1,"y":0.2,"w":0.3,"h":0.25}')$$,
  '棚スマホは枠を登録できる');
select is(
  (select device_id from public.items where id = '00000000-0000-0000-0000-0000000000b1'),
  '00000000-0000-0000-0000-0000000000d2'::uuid,
  '枠を登録した棚スマホが記録される');
select is(
  (select (slot ->> 'w')::numeric from public.items where id = '00000000-0000-0000-0000-0000000000b1'),
  0.3::numeric,
  '枠の幅が保存される');
select throws_ok(
  $$select public.set_item_slot('00000000-0000-0000-0000-0000000000b1', '{"x":0.1,"y":0.1,"w":0,"h":0.3}')$$,
  '22023', null, '大きさ 0 の枠は拒否');
select throws_ok(
  $$select public.set_item_slot('00000000-0000-0000-0000-0000000000b1', '{"x":0.9,"y":0.1,"w":0.5,"h":0.3}')$$,
  '22023', null, '画面からはみ出す枠は拒否');
select lives_ok(
  $$select public.set_item_slot('00000000-0000-0000-0000-0000000000b1', null)$$,
  '棚スマホは自分の枠を消せる');

-- ---------- 先生は呼べない ----------
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000000f2","role":"authenticated","app_metadata":{"role":"teacher"}}';
select throws_ok(
  $$select public.set_item_slot('00000000-0000-0000-0000-0000000000b1', '{"x":0.1,"y":0.1,"w":0.3,"h":0.3}')$$,
  '42501', null, '先生は枠を登録できない');

select * from finish();
rollback;
