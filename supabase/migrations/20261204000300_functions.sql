-- ============================================================
-- Smart Vault Guard: 関数
--   1. 監査ログ（追記のみ・ハッシュチェーン）
--   2. 端末の heartbeat（時刻はサーバーが決める）
--   3. 顔照合（サーバー専用）
-- ============================================================

-- ---------- 1. 監査ログ ----------

-- 変更・削除を必ず止めるトリガー（service_role でも止まる）
create or replace function private.audit_logs_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'audit_logs は追記のみです（変更・削除はできません）'
    using errcode = 'P0001';
end;
$$;
revoke all on function private.audit_logs_immutable() from public;

create trigger audit_logs_no_update_delete
  before update or delete on public.audit_logs
  for each row execute function private.audit_logs_immutable();

create trigger audit_logs_no_truncate
  before truncate on public.audit_logs
  for each statement execute function private.audit_logs_immutable();

-- 1行分のハッシュを計算する（追記と検証で同じ計算を使う）
create or replace function private.audit_hash(
  p_prev          text,
  p_seq           bigint,
  p_created_at    timestamptz,
  p_event_type    text,
  p_person_id     uuid,
  p_item_id       uuid,
  p_device_id     uuid,
  p_decision      text,
  p_detail        jsonb,
  p_snapshot_path text
)
returns text
language sql
stable
set search_path = ''
as $$
  select encode(
    sha256(convert_to(concat_ws('|',
      p_prev,
      p_seq::text,
      to_char(p_created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      p_event_type,
      coalesce(p_person_id::text, ''),
      coalesce(p_item_id::text, ''),
      coalesce(p_device_id::text, ''),
      coalesce(p_decision, ''),
      coalesce(p_detail, '{}'::jsonb)::text,
      coalesce(p_snapshot_path, '')
    ), 'UTF8')),
    'hex')
$$;
revoke all on function private.audit_hash(text, bigint, timestamptz, text, uuid, uuid, uuid, text, jsonb, text) from public;
grant execute on function private.audit_hash(text, bigint, timestamptz, text, uuid, uuid, uuid, text, jsonb, text)
  to authenticated, service_role;

-- ログを1件追記する（サーバー専用）
create or replace function public.append_audit_log(
  p_event_type    text,
  p_person_id     uuid  default null,
  p_item_id       uuid  default null,
  p_device_id     uuid  default null,
  p_decision      text  default null,
  p_detail        jsonb default '{}'::jsonb,
  p_snapshot_path text  default null
)
returns public.audit_logs
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_prev   text;
  v_seq    bigint;
  v_now    timestamptz := clock_timestamp();
  v_detail jsonb := coalesce(p_detail, '{}'::jsonb);
  v_row    public.audit_logs;
begin
  -- 同時に2件来ても1件ずつ処理する（チェーンが分かれないように）
  perform pg_advisory_xact_lock(hashtext('public.audit_logs'));

  select l.hash into v_prev
    from public.audit_logs l
   order by l.seq desc
   limit 1;
  v_prev := coalesce(v_prev, repeat('0', 64));
  v_seq  := nextval(pg_get_serial_sequence('public.audit_logs', 'seq'));

  insert into public.audit_logs
    (seq, created_at, event_type, person_id, item_id, device_id, decision, detail, snapshot_path, prev_hash, hash)
  values
    (v_seq, v_now, p_event_type, p_person_id, p_item_id, p_device_id, p_decision, v_detail, p_snapshot_path, v_prev,
     private.audit_hash(v_prev, v_seq, v_now, p_event_type, p_person_id, p_item_id, p_device_id, p_decision, v_detail, p_snapshot_path))
  returning * into v_row;

  return v_row;
end;
$$;
revoke all on function public.append_audit_log(text, uuid, uuid, uuid, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.append_audit_log(text, uuid, uuid, uuid, text, jsonb, text) to service_role;

-- チェーン全体を検証する（管理画面の「改ざん検証」ボタン用）
create or replace function public.verify_audit_chain()
returns table (ok boolean, checked bigint, broken_seq bigint)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  r       record;
  v_prev  text := repeat('0', 64);
  v_count bigint := 0;
begin
  for r in select * from public.audit_logs order by seq loop
    v_count := v_count + 1;
    if r.prev_hash <> v_prev
       or r.hash <> private.audit_hash(r.prev_hash, r.seq, r.created_at, r.event_type, r.person_id,
                                       r.item_id, r.device_id, r.decision, r.detail, r.snapshot_path) then
      return query select false, v_count, r.seq;
      return;
    end if;
    v_prev := r.hash;
  end loop;
  return query select true, v_count, null::bigint;
end;
$$;
revoke all on function public.verify_audit_chain() from public, anon;
grant execute on function public.verify_audit_chain() to authenticated, service_role;

-- ---------- 2. 端末の heartbeat ----------
-- 時刻はサーバーが決めるので、端末が「未来の時刻」を送ってごまかすことはできない。
create or replace function public.device_heartbeat(
  p_brightness real,
  p_frame_diff real,
  p_sabotage   boolean default false
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
begin
  if private.app_role() <> 'device' then
    raise exception '端末アカウントだけが heartbeat を送れます' using errcode = '42501';
  end if;

  update public.devices
     set last_seen_at = v_now,
         status       = case when p_sabotage then 'SABOTAGE' else 'ONLINE' end,
         brightness   = p_brightness,
         frame_diff   = p_frame_diff
   where id = auth.uid();

  if not found then
    raise exception 'この端末は登録されていません' using errcode = 'P0002';
  end if;

  return v_now;
end;
$$;
revoke all on function public.device_heartbeat(real, real, boolean) from public, anon;
grant execute on function public.device_heartbeat(real, real, boolean) to authenticated;

-- ---------- 3. 顔照合（サーバー専用） ----------
-- 一番近い1人だけを返す。距離が p_max_distance 以上なら「該当なし」（0行）。
create or replace function public.match_person(
  p_embedding    extensions.vector,
  p_max_distance float8 default 0.5
)
returns table (person_id uuid, display_name text, role text, distance float8)
language sql
stable
security invoker
set search_path = ''
as $$
  select p.id,
         p.display_name,
         p.role,
         (f.embedding operator(extensions.<->) p_embedding)::float8 as distance
    from public.face_embeddings f
    join public.people p on p.id = f.person_id
   where p.is_active
     and (f.embedding operator(extensions.<->) p_embedding) < p_max_distance
   order by f.embedding operator(extensions.<->) p_embedding
   limit 1
$$;
revoke all on function public.match_person(extensions.vector, float8) from public, anon, authenticated;
grant execute on function public.match_person(extensions.vector, float8) to service_role;
