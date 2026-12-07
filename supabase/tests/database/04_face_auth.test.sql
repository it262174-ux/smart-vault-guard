-- ============================================================
-- 顔認証・貸出・返却のテスト
-- 顔ベクトルの代わりに「軸」を使う：A さん = 1 番目の軸、B さん = 2 番目の軸
-- ============================================================
begin;
create extension if not exists pgtap with schema extensions;
select plan(31);

-- テスト用：i 番目が a、j 番目が b の 128 個の数字（トランザクションの最後に消える）
create function public.t04_vec(i int, a real, j int default 0, b real default 0)
returns real[] language sql immutable as $$
  select array_agg((case when k = i then a when k = j then b else 0 end)::real order by k)
    from generate_series(1, 128) k
$$;
grant execute on function public.t04_vec(int, real, int, real) to authenticated;
-- テスト中のチケットを置いておく表（これも最後に消える）
create table public.t04_tickets (name text primary key, id uuid);
grant select, insert on public.t04_tickets to authenticated;

-- ---------- 準備（postgres として） ----------
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000004e1', 't04-entrance1@pgtap.invalid'),
  ('00000000-0000-0000-0000-0000000004e2', 't04-entrance2@pgtap.invalid'),
  ('00000000-0000-0000-0000-0000000004a1', 't04-shelf@pgtap.invalid');
insert into public.devices (id, name, kind, armed) values
  ('00000000-0000-0000-0000-0000000004e1', 'テスト入口1', 'ENTRANCE', false),
  ('00000000-0000-0000-0000-0000000004e2', 'テスト入口2', 'ENTRANCE', false),
  ('00000000-0000-0000-0000-0000000004a1', 'テスト棚', 'SHELF', true);
insert into public.items (id, class_name, display_name, device_id) values
  ('00000000-0000-0000-0000-0000000004b1', 't04_ok', 'テスト三脚', '00000000-0000-0000-0000-0000000004a1'),
  ('00000000-0000-0000-0000-0000000004b2', 't04_ok2', 'テスト箱', '00000000-0000-0000-0000-0000000004a1'),
  ('00000000-0000-0000-0000-0000000004b3', 't04_ok3', 'テストケーブル', '00000000-0000-0000-0000-0000000004a1'),
  ('00000000-0000-0000-0000-0000000004b4', 't04_ng', 'テストプロジェクター', '00000000-0000-0000-0000-0000000004a1'),
  ('00000000-0000-0000-0000-0000000004b5', 't04_other', 'テストその他', '00000000-0000-0000-0000-0000000004a1');
-- 時間に左右されないように、学生・先生とも一日中（学生は最大 2 個）
insert into public.policies (role, allow_items, deny_items, time_start, time_end, max_items)
values ('STUDENT', '{t04_ok,t04_ok2,t04_ok3}', '{t04_ng}', '00:00', '23:59:59.999999', 2),
       ('TEACHER', '{*}', '{}', '00:00', '23:59:59.999999', 5)
on conflict (role) do update set allow_items = excluded.allow_items, deny_items = excluded.deny_items,
  time_start = excluded.time_start, time_end = excluded.time_end, max_items = excluded.max_items;

-- ---------- 登録 ----------
set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000004f1","role":"authenticated","app_metadata":{"role":"admin"}}';
select isnt(public.enroll_person('T04A', 'テストA', 'STUDENT', public.t04_vec(1, 3.0), true), null, '管理者は顔を登録できる');
select throws_ok($$select public.enroll_person('T04X', 'X', 'STUDENT', public.t04_vec(3, 1), false)$$,
  '22023', null, '本人の同意がないと登録できない');
select throws_ok($$select public.enroll_person('T04X', 'X', 'STUDENT', array[1, 2, 3]::real[], true)$$,
  '22023', null, '128 個でない顔データは拒否');
select isnt(public.enroll_person('T04B', 'テストB', 'TEACHER', public.t04_vec(2, 1), true), null, '2 人目も登録');
select throws_ok($$select public.enroll_person('T04C', 'なりすまし', 'ADMIN', public.t04_vec(1, 1, 5, 0.05), true)$$,
  '23505', null, '同じ顔を別の人として登録できない');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000004f2","role":"authenticated","app_metadata":{"role":"teacher"}}';
select throws_ok($$select public.enroll_person('T04X', 'X', 'STUDENT', public.t04_vec(3, 1), true)$$,
  '42501', null, '先生は登録できない');
select throws_ok($$select count(*) from public.face_embeddings$$, '42501', null, '先生も顔データは読めない');

-- ---------- 顔認証 ----------
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000004a1","role":"authenticated","app_metadata":{"role":"device"}}';
select throws_ok($$select public.identify_face(public.t04_vec(1, 1), true)$$, '42501', null, '棚スマホは顔認証できない');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000004e1","role":"authenticated","app_metadata":{"role":"device"}}';
select is(public.identify_face(public.t04_vec(1, 1, 7, 0.2), true) -> 'person' ->> 'display_name', 'テストA',
  '似ている顔 → A さんと分かる');
select is(public.identify_face(public.t04_vec(3, 1), true) ->> 'result', 'UNKNOWN', '登録していない顔 → UNKNOWN');
select is(public.identify_face(public.t04_vec(1, 1, 2, 1), true) ->> 'result', 'UNKNOWN',
  'A さんにも B さんにも同じくらい似ている → 取り違えないよう UNKNOWN');
select is(public.identify_face(public.t04_vec(1, 1), false) ->> 'result', 'SPOOF', '生体チェック失敗 → SPOOF');
select throws_ok($$select count(*) from public.auth_tickets$$, '42501', null, '端末はチケット表を読めない');

-- ---------- 借りる ----------
insert into public.t04_tickets select 'a1', (public.identify_face(public.t04_vec(1, 1), true) ->> 'ticket')::uuid;
select is(
  (select jsonb_object_agg(r ->> 'class_name', r ->> 'decision')
     from jsonb_array_elements(public.borrow_items((select id from public.t04_tickets where name = 'a1'),
       array['00000000-0000-0000-0000-0000000004b1', '00000000-0000-0000-0000-0000000004b4',
             '00000000-0000-0000-0000-0000000004b5']::uuid[]) -> 'results') r),
  '{"t04_ok": "ALLOW", "t04_ng": "EXPLICIT_DENY", "t04_other": "IMPLICIT_DENY"}'::jsonb,
  'ルールどおり：三脚 = 許可、プロジェクター = 明示的な拒否、その他 = 暗黙の拒否');
select throws_ok(format($$select public.borrow_items(%L, array['00000000-0000-0000-0000-0000000004b2']::uuid[])$$,
  (select id from public.t04_tickets where name = 'a1')), '42501', null, 'チケットは 1 回だけ');

insert into public.t04_tickets select 'a2', (public.identify_face(public.t04_vec(1, 1), true) ->> 'ticket')::uuid;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000004e2","role":"authenticated","app_metadata":{"role":"device"}}';
select throws_ok(format($$select public.borrow_items(%L, array['00000000-0000-0000-0000-0000000004b2']::uuid[])$$,
  (select id from public.t04_tickets where name = 'a2')), '42501', null, 'ほかの入口スマホではチケットを使えない');

set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000004e1","role":"authenticated","app_metadata":{"role":"device"}}';
select is(
  (select jsonb_object_agg(r ->> 'class_name', r ->> 'reason')
     from jsonb_array_elements(public.borrow_items((select id from public.t04_tickets where name = 'a2'),
       array['00000000-0000-0000-0000-0000000004b2', '00000000-0000-0000-0000-0000000004b3']::uuid[]) -> 'results') r),
  '{"t04_ok2": "ALLOW_LIST", "t04_ok3": "MAX_ITEMS"}'::jsonb, '1 人 2 個まで（3 個目は拒否）');

insert into public.t04_tickets select 'b1', (public.identify_face(public.t04_vec(2, 1), true) ->> 'ticket')::uuid;
select is(
  public.borrow_items((select id from public.t04_tickets where name = 'b1'), array['00000000-0000-0000-0000-0000000004b1']::uuid[])
    -> 'results' -> 0 ->> 'reason',
  'IN_USE', 'ほかの人が借りている物は借りられない');

-- ---------- 返却は棚に戻すだけ ----------
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000004a1","role":"authenticated","app_metadata":{"role":"device"}}';
select is(public.report_item_status('00000000-0000-0000-0000-0000000004b1', false) ->> 'status', 'BORROWED',
  '借りた物が棚から消えても盗難ではない');
select is((public.report_item_status('00000000-0000-0000-0000-0000000004b1', true) ->> 'returned')::int, 1,
  '棚に戻ると自動で返却');

reset role;
select is((select returned_at is not null from public.loans where item_id = '00000000-0000-0000-0000-0000000004b1'),
  true, '貸出記録に返却時刻が入る');
select is((select status from public.items where id = '00000000-0000-0000-0000-0000000004b1'), 'PRESENT', '状態は PRESENT');
select is(
  (select array_agg(event_type order by seq)::text from public.audit_logs
    where item_id = '00000000-0000-0000-0000-0000000004b1'),
  '{BORROW,BORROW,RETURN}', 'ログ：借りた（A）→ 借りられない（B）→ 返した');
select is((select count(*)::int from public.audit_logs where event_type = 'AUTH_OK'), 4, '顔認証の成功もすべて記録');

-- ---------- 期限切れのチケット・回数制限 ----------
with t as (
  insert into public.auth_tickets (person_id, device_id, expires_at)
  select id, '00000000-0000-0000-0000-0000000004e1', now() - interval '1 second' from public.people where student_no = 'T04A'
  returning id
)
insert into public.t04_tickets select 'old', id from t;
set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000004e1","role":"authenticated","app_metadata":{"role":"device"}}';
select throws_ok(format($$select public.borrow_items(%L, array['00000000-0000-0000-0000-0000000004b2']::uuid[])$$,
  (select id from public.t04_tickets where name = 'old')), '42501', null, '期限切れのチケットは使えない');

reset role;
select public.append_audit_log('AUTH_DENIED', null, null, '00000000-0000-0000-0000-0000000004e1', 'IMPLICIT_DENY', '{}'::jsonb, null)
  from generate_series(1, 20);
set local role authenticated;
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000004e1","role":"authenticated","app_metadata":{"role":"device"}}';
select throws_ok($$select public.identify_face(public.t04_vec(1, 1), true)$$, '54000', null, '1 分 20 回を超えると止める');

-- ---------- 削除 ----------
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000004f2","role":"authenticated","app_metadata":{"role":"teacher"}}';
select throws_ok(format($$select public.delete_person(%L)$$, (select id from public.people where student_no = 'T04A')),
  '42501', null, '先生は削除できない');
set local request.jwt.claims to
  '{"sub":"00000000-0000-0000-0000-0000000004f1","role":"authenticated","app_metadata":{"role":"admin"}}';
select lives_ok(format($$select public.delete_person(%L)$$, (select id from public.people where student_no = 'T04A')),
  '管理者は削除できる');

reset role;
select is((select count(*)::int from public.face_embeddings f join public.people p on p.id = f.person_id
            where p.student_no = 'T04A'), 0, '顔データも消える');
select is((select count(*)::int from public.loans where item_id = '00000000-0000-0000-0000-0000000004b1' and person_id is null),
  1, '貸出の記録は残る（だれかは分からなくなる）');
select is((select ok from public.verify_audit_chain()), true, 'ハッシュチェーンは壊れていない');

select * from finish();
rollback;
