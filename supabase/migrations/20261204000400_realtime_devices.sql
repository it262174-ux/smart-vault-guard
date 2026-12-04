-- 端末の状態が変わったら、管理画面にすぐ届くようにする（Supabase Realtime）
-- Realtime でも RLS が効くので、見られるのは今までと同じ範囲だけ。
alter publication supabase_realtime add table public.devices;
