-- ============================================================
-- ステップ 5a: 棚スマホの「定位置の枠」
--   items に「どの棚スマホの、画面のどこにあるか」を持たせる。
--   枠の座標は映像の幅・高さを 1 とした割合（0〜1）で保存する。
-- ============================================================

alter table public.items
  add column device_id uuid references public.devices (id) on delete set null,
  add column slot jsonb,
  add constraint items_slot_valid check (
    slot is null or (
      jsonb_typeof(slot) = 'object'
      and (slot ->> 'x')::numeric >= 0
      and (slot ->> 'y')::numeric >= 0
      and (slot ->> 'w')::numeric > 0
      and (slot ->> 'h')::numeric > 0
      and (slot ->> 'x')::numeric + (slot ->> 'w')::numeric <= 1.0001
      and (slot ->> 'y')::numeric + (slot ->> 'h')::numeric <= 1.0001
    )
  );

-- 棚スマホが枠を登録・削除する（棚スマホだけ。サーバー側で値もチェック）
create or replace function public.set_item_slot(p_item_id uuid, p_slot jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text;
  v_x numeric;
  v_y numeric;
  v_w numeric;
  v_h numeric;
begin
  if private.app_role() <> 'device' then
    raise exception '端末アカウントだけが枠を登録できます' using errcode = '42501';
  end if;

  select d.kind into v_kind from public.devices d where d.id = auth.uid();
  if v_kind is distinct from 'SHELF' then
    raise exception '棚スマホだけが枠を登録できます' using errcode = '42501';
  end if;

  -- null なら枠を消す（自分の枠だけ）
  if p_slot is null then
    update public.items
       set slot = null, device_id = null, updated_at = now()
     where id = p_item_id and device_id = auth.uid();
    return;
  end if;

  begin
    v_x := (p_slot ->> 'x')::numeric;
    v_y := (p_slot ->> 'y')::numeric;
    v_w := (p_slot ->> 'w')::numeric;
    v_h := (p_slot ->> 'h')::numeric;
  exception when others then
    raise exception '枠の形式が正しくありません' using errcode = '22023';
  end;

  if v_x is null or v_y is null or v_w is null or v_h is null
     or v_x < 0 or v_y < 0 or v_w < 0.02 or v_h < 0.02
     or v_x + v_w > 1.0001 or v_y + v_h > 1.0001 then
    raise exception '枠の大きさ・位置が範囲外です' using errcode = '22023';
  end if;

  update public.items
     set slot = jsonb_build_object('x', round(v_x, 4), 'y', round(v_y, 4), 'w', round(v_w, 4), 'h', round(v_h, 4)),
         device_id = auth.uid(),
         updated_at = now()
   where id = p_item_id;

  if not found then
    raise exception '備品が見つかりません' using errcode = 'P0002';
  end if;
end;
$$;
revoke all on function public.set_item_slot(uuid, jsonb) from public, anon;
grant execute on function public.set_item_slot(uuid, jsonb) to authenticated;

-- 備品の状態も管理画面にすぐ届くようにする
alter publication supabase_realtime add table public.items;
