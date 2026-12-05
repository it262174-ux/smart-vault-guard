-- ============================================================
-- 棚スマホのアカウントを登録する（ローカル・本番どちらでも使える）
-- 使い方：
--   1. Authentication → Users → Add user で shelf01@device.local を作る
--      （Auto Confirm にチェック。本番では強いパスワードにする）
--   2. SQL Editor にこのファイルを貼って Run
-- ============================================================

update auth.users
   set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role": "device"}'::jsonb
 where email = 'shelf01@device.local';

insert into public.devices (id, name, kind)
select id, '棚スマホ1', 'SHELF'
  from auth.users
 where email = 'shelf01@device.local'
on conflict (id) do nothing;

select u.email, u.raw_app_meta_data ->> 'role' as role, d.name, d.kind
  from auth.users u
  left join public.devices d on d.id = u.id
 order by u.email;