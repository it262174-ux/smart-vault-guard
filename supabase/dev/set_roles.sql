-- ============================================================
-- ローカル開発用：テストアカウントに役割を付ける
-- 使い方：
--   1. Studio → Authentication → Users → Add user で次の2人を作る
--        admin@test.local / entrance@test.local（Auto Confirm にチェック）
--   2. Studio → SQL Editor にこのファイルを貼って Run
-- ※ npx supabase db reset をするとユーザーも消えるので、もう一度 1〜2 をやる
-- ============================================================

update auth.users
   set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role": "admin"}'::jsonb
 where email = 'admin@test.local';

update auth.users
   set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role": "device"}'::jsonb
 where email = 'entrance@test.local';

insert into public.devices (id, name, kind)
select id, '入口スマホ', 'ENTRANCE'
  from auth.users
 where email = 'entrance@test.local'
on conflict (id) do nothing;

select email, raw_app_meta_data ->> 'role' as role
  from auth.users
 order by email;
