-- ============================================================
-- ステップ 6：顔認証・貸出・返却
--   ・写真は保存しない。顔は「128 個の数字（特徴ベクトル）」だけを保存する
--   ・端末も先生も、顔データ（face_embeddings）は読めない。照合はこの関数の中だけ
--   ・顔認証が通ると「チケット」（90 秒・同じ入口スマホ・1 回だけ）を渡す → それで借りる
--   ・貸出ルールは AWS IAM と同じ考え方：明示的な拒否 → 時間 → 許可 → それ以外は拒否
--   ・返却は「棚に戻すだけ」（棚スマホが見つけたら自動で返却）
-- ============================================================

-- ---------- 1. 監査ログの種類（登録・削除も記録する） ----------
alter table public.audit_logs drop constraint audit_logs_event_type_check;
alter table public.audit_logs add constraint audit_logs_event_type_check check (event_type in (
  'AUTH_OK', 'AUTH_DENIED', 'SPOOF', 'BORROW', 'RETURN', 'THEFT', 'SABOTAGE', 'OFFLINE',
  'RECOVERED', 'GUARD_ON', 'GUARD_OFF',
  'ENROLL',     -- 顔を登録した
  'UNENROLL'    -- 顔と登録者を削除した
));

-- ---------- 2. 認証チケット ----------
create table public.auth_tickets (
  id         uuid primary key default gen_random_uuid(),
  person_id  uuid not null references public.people (id) on delete cascade,
  device_id  uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at    timestamptz
);
alter table public.auth_tickets enable row level security;
revoke all on public.auth_tickets from anon, authenticated;
grant select, insert, update, delete on public.auth_tickets to service_role;

-- ---------- 3. 顔ベクトルの確認と正規化（長さ 1 にそろえる） ----------
-- 長さ 1 にそろえると、距離 d と似ている度合い cos の関係が d² = 2 − 2·cos になる
create or replace function private.face_vector(p real[])
returns extensions.vector(128)
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_norm float8;
begin
  if p is null or coalesce(array_length(p, 1), 0) <> 128 or array_ndims(p) <> 1 then
    raise exception '顔のデータは 128 個の数字にしてください' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(p) x where x is null or x::text in ('NaN', 'Infinity', '-Infinity')) then
    raise exception '顔のデータに正しくない数字があります' using errcode = '22023';
  end if;
  select sqrt(sum((x::float8) * (x::float8))) into v_norm from unnest(p) x;
  if v_norm < 1e-6 then
    raise exception '顔のデータがすべて 0 です' using errcode = '22023';
  end if;
  return (select array_agg((x / v_norm)::real order by i) from unnest(p) with ordinality as t(x, i))::extensions.vector(128);
end;
$$;
revoke all on function private.face_vector(real[]) from public, anon, authenticated;

-- ---------- 4. 貸出ルールの判定（IAM と同じ順番） ----------
create or replace function private.policy_decision(p_role text, p_class_name text)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_pol public.policies;
  v_now time := (now() at time zone 'Asia/Tokyo')::time;
begin
  select * into v_pol from public.policies where role = p_role;
  if not found then
    return jsonb_build_object('decision', 'IMPLICIT_DENY', 'reason', 'NO_POLICY');
  end if;
  -- ① 明示的な拒否がいちばん強い
  if '*' = any (v_pol.deny_items) or p_class_name = any (v_pol.deny_items) then
    return jsonb_build_object('decision', 'EXPLICIT_DENY', 'reason', 'DENY_LIST');
  end if;
  -- ② 借りられる時間か
  if v_now < v_pol.time_start or v_now > v_pol.time_end then
    return jsonb_build_object('decision', 'IMPLICIT_DENY', 'reason', 'TIME');
  end if;
  -- ③ 許可リストにあるか（なければ拒否 = 暗黙の拒否）
  if '*' = any (v_pol.allow_items) or p_class_name = any (v_pol.allow_items) then
    return jsonb_build_object('decision', 'ALLOW', 'reason', 'ALLOW_LIST', 'max_items', v_pol.max_items);
  end if;
  return jsonb_build_object('decision', 'IMPLICIT_DENY', 'reason', 'NOT_ALLOWED');
end;
$$;
revoke all on function private.policy_decision(text, text) from public, anon, authenticated;

-- ---------- 5. 顔の登録（管理者だけ・本人の同意が必要） ----------
create or replace function public.enroll_person(
  p_student_no   text,
  p_display_name text,
  p_role         text,
  p_embedding    real[],
  p_consent      boolean,
  p_delete_after date default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_vec   extensions.vector(128);
  v_id    uuid;
  v_dup   record;
  v_no    text := btrim(coalesce(p_student_no, ''));
  v_name  text := btrim(coalesce(p_display_name, ''));
begin
  if private.app_role() <> 'admin' then
    raise exception '顔を登録できるのは管理者だけです' using errcode = '42501';
  end if;
  if p_consent is not true then
    raise exception '本人の同意が必要です' using errcode = '22023';
  end if;
  if v_no !~ '^[A-Za-z0-9_-]{1,32}$' then
    raise exception '学籍番号は英数字 32 文字までです' using errcode = '22023';
  end if;
  if char_length(v_name) not between 1 and 40 then
    raise exception '名前は 1〜40 文字です' using errcode = '22023';
  end if;
  if p_role not in ('STUDENT', 'TEACHER', 'ADMIN') then
    raise exception '役割が正しくありません' using errcode = '22023';
  end if;
  v_vec := private.face_vector(p_embedding);

  -- 同じ顔がほかの人として登録されていないか（なりすまし・二重登録の防止）
  select p.student_no, p.display_name, (f.embedding operator(extensions.<->) v_vec)::float8 as d
    into v_dup
    from public.face_embeddings f
    join public.people p on p.id = f.person_id
   where p.student_no <> v_no
   order by f.embedding operator(extensions.<->) v_vec
   limit 1;
  if found and v_dup.d < 0.9 then
    raise exception '同じ顔が「%」としてすでに登録されています', v_dup.display_name using errcode = '23505';
  end if;

  insert into public.people (student_no, display_name, role, consent_at, is_active, delete_after)
  values (v_no, v_name, p_role, now(), true, p_delete_after)
  on conflict (student_no) do update
     set display_name = excluded.display_name,
         role = excluded.role,
         consent_at = excluded.consent_at,
         is_active = true,
         delete_after = excluded.delete_after
  returning id into v_id;

  insert into public.face_embeddings (person_id, embedding, created_at)
  values (v_id, v_vec, now())
  on conflict (person_id) do update set embedding = excluded.embedding, created_at = excluded.created_at;

  perform public.append_audit_log('ENROLL', v_id, null, null, null, jsonb_build_object('by', auth.uid()), null);
  return v_id;
end;
$$;
revoke all on function public.enroll_person(text, text, text, real[], boolean, date) from public, anon;
grant execute on function public.enroll_person(text, text, text, real[], boolean, date) to authenticated;

-- ---------- 6. 登録の削除（管理者だけ。顔データも消える） ----------
create or replace function public.delete_person(p_person_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.app_role() <> 'admin' then
    raise exception '削除できるのは管理者だけです' using errcode = '42501';
  end if;
  delete from public.people where id = p_person_id; -- face_embeddings・auth_tickets も一緒に消える
  if not found then
    raise exception '登録者が見つかりません' using errcode = 'P0002';
  end if;
  perform public.append_audit_log('UNENROLL', p_person_id, null, null, null, jsonb_build_object('by', auth.uid()), null);
end;
$$;
revoke all on function public.delete_person(uuid) from public, anon;
grant execute on function public.delete_person(uuid) to authenticated;

-- ---------- 7. 入口スマホでの顔認証 ----------
create or replace function public.identify_face(p_embedding real[], p_liveness boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind    text;
  v_vec     extensions.vector(128);
  v_recent  int;
  v_best    record;
  v_second  float8;
  v_ticket  uuid;
  v_items   jsonb;
  v_loans   jsonb;
  -- 長さ 1 のベクトルで：距離 1.05 ≒ cos 0.45（同じ人）、2 位との差 0.08 以上（取り違え防止）
  c_max_distance constant float8 := 1.05;
  c_min_margin   constant float8 := 0.08;
begin
  if private.app_role() <> 'device' then
    raise exception '端末アカウントだけが使えます' using errcode = '42501';
  end if;
  select d.kind into v_kind from public.devices d where d.id = auth.uid();
  if v_kind is distinct from 'ENTRANCE' then
    raise exception '入口スマホだけが顔認証できます' using errcode = '42501';
  end if;

  -- 総当たり攻撃の防止：1 台につき 1 分 20 回まで
  select count(*) into v_recent from public.audit_logs l
   where l.device_id = auth.uid()
     and l.event_type in ('AUTH_OK', 'AUTH_DENIED', 'SPOOF')
     and l.created_at > now() - interval '1 minute';
  if v_recent >= 20 then
    raise exception '試行回数が多すぎます。1 分待ってください' using errcode = '54000';
  end if;

  -- なりすまし（写真・画面）を見破れなかった
  if p_liveness is not true then
    perform public.append_audit_log('SPOOF', null, null, auth.uid(), 'SYSTEM_ALERT', '{}'::jsonb, null);
    return jsonb_build_object('result', 'SPOOF');
  end if;

  v_vec := private.face_vector(p_embedding);

  select p.id, p.display_name, p.role, (f.embedding operator(extensions.<->) v_vec)::float8 as d
    into v_best
    from public.face_embeddings f
    join public.people p on p.id = f.person_id
   where p.is_active
   order by f.embedding operator(extensions.<->) v_vec
   limit 1;

  if found then
    select (f.embedding operator(extensions.<->) v_vec)::float8 into v_second
      from public.face_embeddings f
      join public.people p on p.id = f.person_id
     where p.is_active and p.id <> v_best.id
     order by f.embedding operator(extensions.<->) v_vec
     limit 1;
  end if;

  if v_best.id is null or v_best.d > c_max_distance
     or (v_second is not null and v_second - v_best.d < c_min_margin) then
    perform public.append_audit_log('AUTH_DENIED', null, null, auth.uid(), 'IMPLICIT_DENY',
      jsonb_build_object('distance', round(coalesce(v_best.d, -1)::numeric, 4),
                         'second', round(coalesce(v_second, -1)::numeric, 4)), null);
    return jsonb_build_object('result', 'UNKNOWN');
  end if;

  -- 本人確認 OK → 90 秒だけ使えるチケット
  insert into public.auth_tickets (person_id, device_id, expires_at)
  values (v_best.id, auth.uid(), now() + interval '90 seconds')
  returning id into v_ticket;
  perform public.append_audit_log('AUTH_OK', v_best.id, null, auth.uid(), 'ALLOW',
    jsonb_build_object('distance', round(v_best.d::numeric, 4)), null);

  -- 借りられる備品（ある・だれも借りていない・ルールで許可）
  select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'display_name', i.display_name, 'class_name', i.class_name)
                            order by i.display_name), '[]'::jsonb)
    into v_items
    from public.items i
   where i.status = 'PRESENT'
     and not exists (select 1 from public.loans l where l.item_id = i.id and l.returned_at is null)
     and private.policy_decision(v_best.role, i.class_name) ->> 'decision' = 'ALLOW';

  -- 今この人が借りている物
  select coalesce(jsonb_agg(jsonb_build_object('item', i.display_name, 'borrowed_at', l.borrowed_at)
                            order by l.borrowed_at), '[]'::jsonb)
    into v_loans
    from public.loans l
    join public.items i on i.id = l.item_id
   where l.person_id = v_best.id and l.returned_at is null;

  return jsonb_build_object(
    'result', 'OK',
    'ticket', v_ticket,
    'person', jsonb_build_object('display_name', v_best.display_name, 'role', v_best.role),
    'distance', round(v_best.d::numeric, 4),
    'items', v_items,
    'loans', v_loans);
end;
$$;
revoke all on function public.identify_face(real[], boolean) from public, anon;
grant execute on function public.identify_face(real[], boolean) to authenticated;

-- ---------- 8. 借りる（チケットが必要） ----------
create or replace function public.borrow_items(p_ticket uuid, p_item_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_t       public.auth_tickets;
  v_person  public.people;
  v_item    public.items;
  v_dec     jsonb;
  v_open    int;
  v_max     int;
  v_results jsonb := '[]'::jsonb;
  v_count   int := 0;
  v_id      uuid;
begin
  if private.app_role() <> 'device' then
    raise exception '端末アカウントだけが使えます' using errcode = '42501';
  end if;
  if coalesce(array_length(p_item_ids, 1), 0) not between 1 and 10 then
    raise exception '備品を 1〜10 個選んでください' using errcode = '22023';
  end if;

  -- チケット：同じ端末・期限内・未使用（使ったらすぐ無効にする）
  select * into v_t from public.auth_tickets t
   where t.id = p_ticket and t.device_id = auth.uid() and t.used_at is null and t.expires_at > now()
   for update;
  if not found then
    raise exception 'もう一度顔認証をしてください' using errcode = '42501';
  end if;
  update public.auth_tickets set used_at = now() where id = v_t.id;
  select * into v_person from public.people where id = v_t.person_id;

  select count(*) into v_open from public.loans where person_id = v_person.id and returned_at is null;

  foreach v_id in array p_item_ids loop
    select * into v_item from public.items where id = v_id for update;
    if not found then
      v_results := v_results || jsonb_build_object('item_id', v_id, 'decision', 'IMPLICIT_DENY', 'reason', 'NOT_FOUND');
      continue;
    end if;
    v_dec := private.policy_decision(v_person.role, v_item.class_name);
    v_max := coalesce((v_dec ->> 'max_items')::int, 0);
    if v_dec ->> 'decision' = 'ALLOW' then
      if v_item.status <> 'PRESENT'
         or exists (select 1 from public.loans l where l.item_id = v_item.id and l.returned_at is null) then
        v_dec := jsonb_build_object('decision', 'IMPLICIT_DENY', 'reason', 'IN_USE');
      elsif v_open >= v_max then
        v_dec := jsonb_build_object('decision', 'IMPLICIT_DENY', 'reason', 'MAX_ITEMS');
      end if;
    end if;

    if v_dec ->> 'decision' = 'ALLOW' then
      insert into public.loans (person_id, item_id) values (v_person.id, v_item.id);
      v_open := v_open + 1;
      v_count := v_count + 1;
    end if;
    -- 許可も拒否も、1 個ずつ記録する
    perform public.append_audit_log('BORROW', v_person.id, v_item.id, auth.uid(), v_dec ->> 'decision',
      jsonb_build_object('reason', v_dec ->> 'reason'), null);
    v_results := v_results || jsonb_build_object(
      'item_id', v_item.id, 'display_name', v_item.display_name, 'class_name', v_item.class_name,
      'decision', v_dec ->> 'decision', 'reason', v_dec ->> 'reason');
  end loop;

  return jsonb_build_object('borrowed', v_count, 'results', v_results);
end;
$$;
revoke all on function public.borrow_items(uuid, uuid[]) from public, anon;
grant execute on function public.borrow_items(uuid, uuid[]) to authenticated;

-- ---------- 9. 棚に戻ったら自動で返却（ステップ 5c の関数を置きかえ） ----------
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
  v_loan    record;
  v_returned int := 0;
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
    -- 【ステップ 6】貸出中の物が棚に戻った → 返却（入口での手続きはいらない）
    if v_item.status = 'BORROWED' then
      for v_loan in
        update public.loans l set returned_at = now()
         where l.item_id = p_item_id and l.returned_at is null
        returning l.id, l.person_id, l.borrowed_at
      loop
        perform public.append_audit_log('RETURN', v_loan.person_id, p_item_id, auth.uid(), 'ALLOW',
          jsonb_build_object('loan_id', v_loan.id, 'borrowed_at', v_loan.borrowed_at), null);
        v_returned := v_returned + 1;
      end loop;
      if v_returned > 0 then
        update public.items set status = 'PRESENT', updated_at = now() where id = p_item_id;
        return jsonb_build_object('status', 'PRESENT', 'alarm', false, 'changed', true, 'returned', v_returned);
      end if;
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
