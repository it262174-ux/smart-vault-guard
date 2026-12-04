-- ローカル開発用のサンプルデータ（npx supabase db reset のたびに入る）

insert into public.items (class_name, display_name, risk_tier) values
  ('projector', 'プロジェクター', 'HIGH_VALUE'),
  ('tripod',    '三脚',           'NORMAL'),
  ('cable_box', 'ケーブル箱',     'NORMAL');

-- 明示的な拒否（deny_items）が最優先。'*' はすべての備品。
insert into public.policies (role, allow_items, deny_items, time_start, time_end, max_items) values
  ('STUDENT', array['tripod', 'cable_box'], array['projector'], '08:30', '18:00', 2),
  ('TEACHER', array['*'],                   array[]::text[],    '07:00', '21:00', 5),
  ('ADMIN',   array['*'],                   array[]::text[],    '00:00', '23:59', 10);
