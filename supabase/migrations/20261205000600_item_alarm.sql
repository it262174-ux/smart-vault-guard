-- ============================================================
-- ステップ 5c：備品が消えたら「盗難アラーム」
--   1. 監査ログの種類を追加（RECOVERED / GUARD_ON / GUARD_OFF）
--   2. 棚スマホの「警備モード」… ON/OFF はサーバーに記録する
--   3. 証拠写真（snapshots）… 追記のみ。見られるのは管理者・先生だけ
--   4. report_item_status() … 棚スマホが AI の判定を報告する
--   5. get_snapshot() … 管理画面で写真を見る
-- ============================================================

-- ---------- 1. 監査ログの種類 ----------
alter table public.audit_logs drop constraint audit_logs_event_type_check;
alter table public.audit_logs add constraint audit_logs_event_type_check check (event_type in (
  'AUTH_OK', 'AUTH_DENIED', 'SPOOF', 'BORROW', 'RETURN', 'THEFT', 'SABOTAGE', 'OFFLINE',
  'RECOVERED',   -- 消えた備品が定位置に戻った
  'GUARD_ON',    -- 棚スマホの警備モードを ON
  'GUARD_OFF'    -- 棚スマホの警備モードを OFF（犯人が切った可能性もあるので必ず記録）
));

-- ---------- 2. 警備モード ----------
alter table public.devices add column armed boolean not null default false;

create or replace function public.set_guard_mode(p_armed boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind  text;
  v_armed boolean;
begin
  if private.app_role() <> 'device' then
    raise exception '端末アカウントだけが警備モードを切り替えられます' using errcode = '42501';
  end if;
  select d.kind, d.armed into v_kind, v_armed from public.devices d where d.id = auth.uid() for update;
  if v_kind is distinct from 'SHELF' then
    raise exception '棚スマホだけが警備モードを使えます' using errcode = '42501';
  end if;
  if p_armed is null then
    raise exception 'ON か OFF を指定してください' using errcode = '22023';
  end if;
  if v_armed = p_armed then
    return p_armed; -- 変化なし（ログも増やさない）
  end if;

  update public.devices set armed = p_armed where id = auth.uid();
  perform public.append_audit_log(
    case when p_armed then 'GUARD_ON' else 'GUARD_OFF' end,
    null, null, auth.uid(), null, '{}'::jsonb, null);
  return p_armed;
end;
$$;
revoke all on function public.set_guard_mode(boolean) from public, anon;
grant execute on function public.set_guard_mode(boolean) to authenticated;

-- ---------- 3. 証拠写真 ----------
-- 端末や備品が消えても証拠は残すので、外部キーは付けない（audit_logs と同じ考え方）
create table public.snapshots (
  id        uuid primary key default gen_random_uuid(),
  taken_at  timestamptz not null default now(),
  device_id uuid not null,
  item_id   uuid,
  label     text not null check (label in ('BEFORE', 'AT', 'AFTER')),
  image     bytea not null check (octet_length(image) between 100 and 409600), -- 400KB まで
  sha256    text not null
);
create index snapshots_device_time_idx on public.snapshots (device_id, taken_at);

alter table public.snapshots enable row level security;
-- 画面からは直接読めない（get_snapshot 関数だけを通す）
revoke all on public.snapshots from anon, authenticated;
grant select, insert, delete on public.snapshots to service_role; -- delete は保存期間の整理用

-- 写真は書き換え禁止（すり替え防止）
create trigger snapshots_no_update
  before update on public.snapshots
  for each row execute function private.audit_logs_immutable();

-- ---------- 4. 棚スマホからの報告 ----------
-- p_present = false が 4 秒続いたときに呼ばれる想定。p_snapshots は base64 の JPEG（直前・瞬間・確定時の順）
create or replace function public.report_item_status(
  p_item_id    uuid,
  p_present    boolean,
  p_confidence real   default null,
  p_snapshots  text[] default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev     public.devices;
  v_item    public.items;
  v_conf    real := case when p_confidence is null then null else greatest(0, least(1, p_confidence)) end;
  v_labels  text[] := array['BEFORE', 'AT', 'AFTER'];
  v_n       int := coalesce(array_length(p_snapshots, 1), 0);
  v_recent  int;
  v_img     bytea;
  v_imgs    bytea[] := '{}';
  v_id      uuid;
  v_hash    text;
  v_ids     uuid[] := '{}';
  v_hashes  text[] := '{}';
  v_skipped boolean := false;
begin
  -- だれが報告しているか
  if private.app_role() <> 'device' then
    raise exception '端末アカウントだけが報告できます' using errcode = '42501';
  end if;
  select * into v_dev from public.devices where id = auth.uid();
  if v_dev.kind is distinct from 'SHELF' then
    raise exception '棚スマホだけが報告できます' using errcode = '42501';
  end if;
  if not v_dev.armed then
    raise exception '警備モードが OFF です' using errcode = '55000';
  end if;
  if p_present is null then
    raise exception 'ある・ないを指定してください' using errcode = '22023';
  end if;

  -- 同じ備品への報告は 1 件ずつ処理する
  select * into v_item from public.items where id = p_item_id for update;
  if not found then
    raise exception '備品が見つかりません' using errcode = 'P0002';
  end if;
  if v_item.device_id is distinct from auth.uid() then
    raise exception 'この備品の枠を持つ棚スマホだけが報告できます' using errcode = '42501';
  end if;

  -- ===== 「ある」：戻ってきた =====
  if p_present then
    if v_item.status = 'PRESENT' then
      return jsonb_build_object('status', 'PRESENT', 'alarm', false, 'changed', false);
    end if;
    update public.items set status = 'PRESENT', updated_at = now() where id = p_item_id;
    perform public.append_audit_log('RECOVERED', null, p_item_id, auth.uid(), null,
      jsonb_build_object('from', v_item.status, 'confidence', v_conf), null);
    return jsonb_build_object('status', 'PRESENT', 'alarm', false, 'changed', true);
  end if;

  -- ===== 「ない」 =====
  if v_item.status <> 'PRESENT' then
    -- もう MISSING / BORROWED など。同じ報告でログを増やさない
    return jsonb_build_object('status', v_item.status, 'alarm', false, 'changed', false);
  end if;

  -- 貸出中（入口で手続き済み）なら正常
  if exists (select 1 from public.loans l where l.item_id = p_item_id and l.returned_at is null) then
    update public.items set status = 'BORROWED', updated_at = now() where id = p_item_id;
    return jsonb_build_object('status', 'BORROWED', 'alarm', false, 'changed', true);
  end if;

  -- 写真を確かめる（3 枚まで・JPEG・400KB まで）
  if v_n > 3 then
    raise exception '写真は 3 枚までです' using errcode = '22023';
  end if;
  for i in 1 .. v_n loop
    begin
      v_img := decode(p_snapshots[i], 'base64');
    exception when others then
      raise exception '写真の形式が正しくありません' using errcode = '22023';
    end;
    if v_img is null or octet_length(v_img) < 100 or octet_length(v_img) > 409600
       or substring(v_img from 1 for 3) <> '\xffd8ff'::bytea then
      raise exception '写真は 400KB 以下の JPEG にしてください' using errcode = '22023';
    end if;
    v_imgs := array_append(v_imgs, v_img);
  end loop;

  -- 写真の保存しすぎを防ぐ（1 台につき 1 時間 60 枚まで。超えたらログだけ残す）
  select count(*) into v_recent from public.snapshots s
   where s.device_id = auth.uid() and s.taken_at > now() - interval '1 hour';
  if v_recent + v_n > 60 then
    v_skipped := v_n > 0;
  else
    for i in 1 .. v_n loop
      v_hash := encode(sha256(v_imgs[i]), 'hex');
      insert into public.snapshots (device_id, item_id, label, image, sha256)
      values (auth.uid(), p_item_id, v_labels[i], v_imgs[i], v_hash)
      returning id into v_id;
      v_ids := array_append(v_ids, v_id);
      v_hashes := array_append(v_hashes, v_hash);
    end loop;
  end if;

  update public.items set status = 'MISSING', updated_at = now() where id = p_item_id;
  -- 写真の SHA-256 もハッシュチェーンに入れる → 写真をすり替えても検証で分かる
  perform public.append_audit_log('THEFT', null, p_item_id, auth.uid(), 'SYSTEM_ALERT',
    jsonb_build_object(
      'confidence', v_conf,
      'snapshots', to_jsonb(v_ids),
      'sha256', to_jsonb(v_hashes),
      'snapshots_skipped', v_skipped),
    case when cardinality(v_ids) > 0 then 'snapshots/' || v_ids[least(2, cardinality(v_ids))]::text end);

  return jsonb_build_object('status', 'MISSING', 'alarm', true, 'changed', true, 'snapshots', to_jsonb(v_ids));
end;
$$;
revoke all on function public.report_item_status(uuid, boolean, real, text[]) from public, anon;
grant execute on function public.report_item_status(uuid, boolean, real, text[]) to authenticated;

-- ---------- 5. 写真を見る（管理者・先生だけ） ----------
create or replace function public.get_snapshot(p_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_img bytea;
begin
  if private.app_role() not in ('admin', 'teacher') then
    raise exception '写真を見られるのは管理者と先生だけです' using errcode = '42501';
  end if;
  select s.image into v_img from public.snapshots s where s.id = p_id;
  if not found then
    raise exception '写真が見つかりません' using errcode = 'P0002';
  end if;
  return 'data:image/jpeg;base64,' || replace(encode(v_img, 'base64'), E'\n', '');
end;
$$;
revoke all on function public.get_snapshot(uuid) from public, anon;
grant execute on function public.get_snapshot(uuid) to authenticated;
