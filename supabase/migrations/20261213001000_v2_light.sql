-- ============================================================
-- v2（かるい版）：顔認証をやめて「自分のスマホで見張る → LINE に通知」にする
--   1. 監査ログの種類を足す
--   2. 警備の PIN（見張りスマホで OFF にするときに必要）と、管理者からの ON / OFF
--   3. LINE 通知（LINE 公式アカウント。友だち追加して 6 桁のコードを送るだけで連携）
--   4. ペアリング（管理者がコードを出す → スマホでコードを入れるだけで見張り用になる）
--   5. アドバンス AI（YOLO）を Colab でボタン 1 つで学習する
-- 顔認証のテーブル・関数は消さない（古い記録とテストを壊さないため。画面からは使わない）
-- 通知は LINE だけ（Discord は 20261207000900 で削除済み）。Vault の line_to（前の設定）の送り先もそのまま届く
-- トークン・パスワードはこのファイルに書かない（Vault と Edge Function の Secrets に入れる）
-- ============================================================

create extension if not exists pgcrypto with schema extensions; -- PIN のハッシュ（bcrypt）・乱数

-- ---------- 1. 監査ログの種類 ----------
alter table public.audit_logs drop constraint audit_logs_event_type_check;
alter table public.audit_logs add constraint audit_logs_event_type_check check (event_type in (
  'AUTH_OK', 'AUTH_DENIED', 'SPOOF', 'BORROW', 'RETURN', 'THEFT', 'SABOTAGE', 'OFFLINE',
  'RECOVERED', 'GUARD_ON', 'GUARD_OFF', 'ENROLL', 'UNENROLL',
  'PIN_FAILED',     -- PIN を 5 回まちがえてロックされた
  'DEVICE_PAIRED',  -- 見張りスマホを追加した
  'LINE_LINKED',    -- LINE を連携した
  'MODEL_TRAINED'   -- アドバンス AI の学習が終わった（成功・失敗）
));

-- 6 桁の数字（暗号的に安全な乱数から作る）
create or replace function private.random_code6()
returns text
language sql
volatile
set search_path = ''
as $$
  select lpad(((('x' || encode(extensions.gen_random_bytes(4), 'hex'))::bit(32)::bigint) % 1000000)::text, 6, '0')
$$;
revoke all on function private.random_code6() from public, anon, authenticated;

create or replace function private.sha256_hex(p text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(extensions.digest(p, 'sha256'), 'hex')
$$;
revoke all on function private.sha256_hex(text) from public, anon, authenticated;

-- ============================================================
-- 2. 警備の PIN
-- ============================================================
-- PIN は 1 つだけ（管理者が決める）。保存するのは bcrypt のハッシュだけ
create table private.guard_settings (
  id         boolean primary key default true check (id),
  pin_hash   text,
  updated_at timestamptz not null default now()
);
insert into private.guard_settings (id) values (true) on conflict do nothing;

-- まちがえた回数（端末ごと）。5 回で 5 分ロック
create table private.pin_attempts (
  device_id    uuid primary key references public.devices (id) on delete cascade,
  fails        int not null default 0,
  locked_until timestamptz
);

-- PIN が決まっているか（PIN そのものは返さない）
create or replace function public.guard_pin_is_set()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.app_role() in ('admin', 'teacher', 'device')
     and exists (select 1 from private.guard_settings g where g.pin_hash is not null)
$$;
revoke all on function public.guard_pin_is_set() from public, anon;
grant execute on function public.guard_pin_is_set() to authenticated;

-- 管理者が PIN を決める（4〜8 桁の数字）。null を渡すと PIN をなくす
create or replace function public.admin_set_guard_pin(p_pin text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.app_role() <> 'admin' then
    raise exception 'PIN は管理者だけが決められます' using errcode = '42501';
  end if;
  if p_pin is not null and p_pin !~ '^[0-9]{4,8}$' then
    raise exception 'PIN は 4〜8 桁の数字にしてください' using errcode = '22023';
  end if;
  update private.guard_settings
     set pin_hash = case when p_pin is null then null else extensions.crypt(p_pin, extensions.gen_salt('bf', 8)) end,
         updated_at = now()
   where id;
  delete from private.pin_attempts; -- まちがえた回数もリセット
  return p_pin is not null;
end;
$$;
revoke all on function public.admin_set_guard_pin(text) from public, anon;
grant execute on function public.admin_set_guard_pin(text) to authenticated;

-- 端末からの ON / OFF：ON はそのまま。PIN が決まっているときの OFF は device_guard_off だけ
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
  if not p_armed and exists (select 1 from private.guard_settings g where g.pin_hash is not null) then
    raise exception 'OFF にするには PIN が必要です' using errcode = '28P01';
  end if;

  update public.devices set armed = p_armed where id = auth.uid();
  perform public.append_audit_log(
    case when p_armed then 'GUARD_ON' else 'GUARD_OFF' end,
    null, null, auth.uid(), null, '{}'::jsonb, null);
  return p_armed;
end;
$$;

-- 端末で OFF にする（PIN つき）。まちがいの回数を残すため、エラーにせず結果を jsonb で返す
create or replace function public.device_guard_off(p_pin text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind  text;
  v_armed boolean;
  v_hash  text;
  v_att   private.pin_attempts;
  v_fails int;
begin
  if private.app_role() <> 'device' then
    raise exception '端末アカウントだけが使えます' using errcode = '42501';
  end if;
  select d.kind, d.armed into v_kind, v_armed from public.devices d where d.id = auth.uid() for update;
  if v_kind is distinct from 'SHELF' then
    raise exception '棚スマホだけが警備モードを使えます' using errcode = '42501';
  end if;

  select g.pin_hash into v_hash from private.guard_settings g where g.id;
  if v_hash is not null then
    select * into v_att from private.pin_attempts a where a.device_id = auth.uid() for update;
    if v_att.locked_until is not null and v_att.locked_until > now() then
      return jsonb_build_object('ok', false, 'error', 'locked',
        'retry_after', ceil(extract(epoch from v_att.locked_until - now()))::int);
    end if;
    if p_pin is null or extensions.crypt(p_pin, v_hash) <> v_hash then
      v_fails := case when v_att.locked_until is not null then 1 else coalesce(v_att.fails, 0) + 1 end;
      if v_fails >= 5 then
        insert into private.pin_attempts (device_id, fails, locked_until)
        values (auth.uid(), 0, now() + interval '5 minutes')
        on conflict (device_id) do update set fails = 0, locked_until = excluded.locked_until;
        -- ロックしたときだけ記録・通知（1 回ごとには通知しない）
        perform public.append_audit_log('PIN_FAILED', null, null, auth.uid(), 'EXPLICIT_DENY',
          jsonb_build_object('fails', 5, 'locked_minutes', 5), null);
        return jsonb_build_object('ok', false, 'error', 'locked', 'retry_after', 300);
      end if;
      insert into private.pin_attempts (device_id, fails, locked_until)
      values (auth.uid(), v_fails, null)
      on conflict (device_id) do update set fails = excluded.fails, locked_until = null;
      return jsonb_build_object('ok', false, 'error', 'wrong_pin', 'left', 5 - v_fails);
    end if;
    delete from private.pin_attempts a where a.device_id = auth.uid();
  end if;

  if v_armed then
    update public.devices set armed = false where id = auth.uid();
    perform public.append_audit_log('GUARD_OFF', null, null, auth.uid(), null,
      jsonb_build_object('by', case when v_hash is null then 'device' else 'pin' end), null);
  end if;
  return jsonb_build_object('ok', true, 'armed', false, 'pin_set', v_hash is not null);
end;
$$;
revoke all on function public.device_guard_off(text) from public, anon;
grant execute on function public.device_guard_off(text) to authenticated;

-- 管理者が、どこからでも ON / OFF（PIN はいらない）
create or replace function public.admin_set_guard_mode(p_device_id uuid, p_armed boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev public.devices;
begin
  if private.app_role() <> 'admin' then
    raise exception '管理者だけが切り替えられます' using errcode = '42501';
  end if;
  if p_armed is null then
    raise exception 'ON か OFF を指定してください' using errcode = '22023';
  end if;
  select * into v_dev from public.devices d where d.id = p_device_id for update;
  if not found or v_dev.kind <> 'SHELF' then
    raise exception '見張りスマホが見つかりません' using errcode = 'P0002';
  end if;
  if v_dev.armed = p_armed then
    return p_armed;
  end if;
  -- ON にできるのは、いまカメラが動いている端末だけ（止まっている端末を ON にしても見張れない）
  if p_armed and (v_dev.status <> 'ONLINE' or v_dev.last_seen_at is null or v_dev.last_seen_at < now() - interval '1 minute') then
    raise exception '見張りスマホのカメラが動いていません（スマホで「監視スタート」を押してください）' using errcode = '55000';
  end if;

  update public.devices set armed = p_armed where id = p_device_id;
  perform public.append_audit_log(
    case when p_armed then 'GUARD_ON' else 'GUARD_OFF' end,
    null, null, p_device_id, null, jsonb_build_object('by', 'admin'), null);
  return p_armed;
end;
$$;
revoke all on function public.admin_set_guard_mode(uuid, boolean) from public, anon;
grant execute on function public.admin_set_guard_mode(uuid, boolean) to authenticated;

-- ============================================================
-- 3. LINE 通知
--   Vault：line_channel_token（チャネルアクセストークン）
--   送り先：6 桁のコードで連携した人（line_links）＋ Vault の line_to（前の設定・任意）。合わせて 10 人まで
--   無料プランは月 200 通まで（人数 × 回数）。超えると LINE が断る（料金はかからない）
-- ============================================================
create table private.line_links (
  id           bigint generated always as identity primary key,
  line_user_id text not null unique check (line_user_id ~ '^U[0-9a-f]{32}$'),
  linked_at    timestamptz not null default now()
);

-- 連携用のコード（同時に 1 つだけ・10 分・まちがいは合計 10 回まで）。保存はハッシュだけ
create table private.line_link_codes (
  id         boolean primary key default true check (id),
  code_hash  text not null,
  expires_at timestamptz not null,
  tries      int not null default 0
);

-- Vault の line_to（カンマ区切り）。形のおかしい ID が 1 つでもあれば null（そのときは送らない）
create or replace function private.line_vault_ids()
returns text[]
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_to  text;
  v_ids text[];
begin
  select s.decrypted_secret into v_to from vault.decrypted_secrets s where s.name = 'line_to' limit 1;
  if v_to is null or btrim(v_to) = '' then
    return '{}';
  end if;
  v_ids := regexp_split_to_array(btrim(v_to), '\s*,\s*');
  if exists (select 1 from unnest(v_ids) u where u !~ '^U[0-9a-f]{32}$') then
    return null;
  end if;
  return v_ids;
end;
$$;
revoke all on function private.line_vault_ids() from public, anon, authenticated;

-- 送り先の全員（line_to → 連携した順。重なりは 1 回だけ。10 人まで）。line_to がおかしければ null
create or replace function private.line_recipients()
returns text[]
language sql
stable
security definer
set search_path = ''
as $$
  select case when private.line_vault_ids() is null then null else coalesce((
    select (array_agg(y.id order by y.o, y.ord))[1:10]
      from (select distinct on (x.id) x.id, x.o, x.ord
              from (select v.u as id, 0 as o, v.ord from unnest(private.line_vault_ids()) with ordinality v(u, ord)
                    union all
                    select l.line_user_id, 1, l.id from private.line_links l) x
             order by x.id, x.o, x.ord) y), '{}') end
$$;
revoke all on function private.line_recipients() from public, anon, authenticated;

-- LINE に送る。p_to が null なら送り先の全員へ（前の send_line(text) はこれに置きかえる）
drop function if exists private.send_line(text);
create or replace function private.send_line(p_text text, p_to text[] default null)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token text;
  v_ids   text[];
begin
  select s.decrypted_secret into v_token from vault.decrypted_secrets s where s.name = 'line_channel_token' limit 1;
  if v_token is null or v_token !~ '^[A-Za-z0-9+/=._-]{30,}$' then
    return false;
  end if;
  v_ids := coalesce(p_to, private.line_recipients());
  if coalesce(cardinality(v_ids), 0) = 0 or cardinality(v_ids) > 10
     or exists (select 1 from unnest(v_ids) u where u !~ '^U[0-9a-f]{32}$') then
    return false;
  end if;
  perform net.http_post(
    url := 'https://api.line.me/v2/bot/message/multicast',
    body := jsonb_build_object(
      'to', to_jsonb(v_ids),
      -- LINE は太字（**）を使えないので外す
      'messages', jsonb_build_array(jsonb_build_object('type', 'text', 'text', left(replace(p_text, '**', ''), 4900)))),
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_token),
    timeout_milliseconds := 5000);
  return true;
end;
$$;
revoke all on function private.send_line(text, text[]) from public, anon, authenticated;

-- 管理者：連携用のコードを出す
create or replace function public.admin_create_line_code()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code text := private.random_code6();
  v_exp  timestamptz := now() + interval '10 minutes';
begin
  if private.app_role() <> 'admin' then
    raise exception '管理者だけが使えます' using errcode = '42501';
  end if;
  if coalesce(cardinality(private.line_recipients()), 0) >= 10 then
    raise exception 'LINE の連携は 10 人までです（先にだれかの連携を外してください）' using errcode = '54000';
  end if;
  insert into private.line_link_codes (id, code_hash, expires_at, tries)
  values (true, private.sha256_hex(v_code), v_exp, 0)
  on conflict (id) do update set code_hash = excluded.code_hash, expires_at = excluded.expires_at, tries = 0;
  return jsonb_build_object('code', v_code, 'expires_at', v_exp);
end;
$$;
revoke all on function public.admin_create_line_code() from public, anon;
grant execute on function public.admin_create_line_code() to authenticated;

-- LINE から届いたコードで連携する（Edge Function line-webhook だけが呼ぶ。service_role 専用）
create or replace function public.line_link_with_code(p_line_user_id text, p_code text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row private.line_link_codes;
  v_n   int;
begin
  if p_line_user_id is null or p_line_user_id !~ '^U[0-9a-f]{32}$' or p_code is null or p_code !~ '^[0-9]{6}$' then
    return 'bad_request';
  end if;
  if exists (select 1 from private.line_links l where l.line_user_id = p_line_user_id) then
    return 'already';
  end if;
  select * into v_row from private.line_link_codes c where c.id for update;
  if not found or v_row.expires_at < now() then
    return 'expired';
  end if;
  if v_row.code_hash <> private.sha256_hex(p_code) then
    -- まちがいは合計 10 回まで（当てずっぽうで連携されないように）
    if v_row.tries + 1 >= 10 then
      delete from private.line_link_codes c where c.id;
    else
      update private.line_link_codes c set tries = c.tries + 1 where c.id;
    end if;
    perform private.send_line('コードが違います。管理画面に出ている 6 桁の数字を送ってください。', array[p_line_user_id]);
    return 'wrong';
  end if;
  if coalesce(cardinality(private.line_recipients()), 0) >= 10 then
    return 'full';
  end if;

  insert into private.line_links (line_user_id) values (p_line_user_id);
  delete from private.line_link_codes c where c.id;
  select count(*) into v_n from private.line_links;
  perform public.append_audit_log('LINE_LINKED', null, null, null, null, jsonb_build_object('count', v_n), null);
  perform private.send_line('✅ Smart Vault Guard と連携しました。盗難やカメラの妨害があると、ここに通知が届きます。', array[p_line_user_id]);
  return 'linked';
end;
$$;
revoke all on function public.line_link_with_code(text, text) from public, anon, authenticated;
grant execute on function public.line_link_with_code(text, text) to service_role;

-- ブロックされたら連携を外す（Edge Function だけが呼ぶ）
create or replace function public.line_unlink(p_line_user_id text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from private.line_links l where l.line_user_id = p_line_user_id;
  return found;
end;
$$;
revoke all on function public.line_unlink(text) from public, anon, authenticated;
grant execute on function public.line_unlink(text) to service_role;

-- 管理画面：LINE の状態（ユーザー ID は最後の 4 文字だけ見せる）
create or replace function public.admin_line_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if private.app_role() not in ('admin', 'teacher') then
    raise exception '管理者と先生だけが見られます' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'token', exists (select 1 from vault.decrypted_secrets s where s.name = 'line_channel_token'),
    'max', 10,
    'vault_to', coalesce(cardinality(private.line_vault_ids()), 0), -- Vault の line_to で送っている人数
    'links', coalesce((select jsonb_agg(jsonb_build_object(
                'id', l.id, 'label', 'LINE …' || right(l.line_user_id, 4), 'linked_at', l.linked_at) order by l.id)
              from private.line_links l), '[]'::jsonb));
end;
$$;
revoke all on function public.admin_line_status() from public, anon;
grant execute on function public.admin_line_status() to authenticated;

create or replace function public.admin_line_unlink(p_id bigint)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.app_role() <> 'admin' then
    raise exception '管理者だけが使えます' using errcode = '42501';
  end if;
  delete from private.line_links l where l.id = p_id;
  return found;
end;
$$;
revoke all on function public.admin_line_unlink(bigint) from public, anon;
grant execute on function public.admin_line_unlink(bigint) to authenticated;

-- 監査ログ → LINE へ
create or replace function private.notify_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item text;
  v_dev  text;
  v_msg  text;
begin
  select i.display_name into v_item from public.items i where i.id = new.item_id;
  select d.name into v_dev from public.devices d where d.id = new.device_id;
  v_item := coalesce(v_item, '備品');
  v_dev := coalesce(v_dev, '端末');

  -- 端末が落ちた通知は「警備中だった棚スマホ」のときだけ
  if new.event_type = 'OFFLINE' and coalesce((new.detail ->> 'armed')::boolean, false) is not true then
    return null;
  end if;

  v_msg := case new.event_type
    when 'THEFT'      then '🚨 **盗難の可能性**：' || v_item || '（' || v_dev || '）'
    when 'RECOVERED'  then '✅ 戻りました：' || v_item || '（' || v_dev || '）'
    when 'SABOTAGE'   then '⚠️ **カメラの妨害**：' || coalesce(new.detail ->> 'reason', 'レンズが隠された・映像が止まった') || '（' || v_dev || '）'
    when 'OFFLINE'    then '📴 **警備中の端末が応答しません**（' || v_dev || '）'
    when 'GUARD_OFF'  then '🔓 警備モードが OFF になりました（' || v_dev
                           || case new.detail ->> 'by' when 'admin' then '・管理者が操作' when 'pin' then '・PIN で解除' else '' end || '）'
    when 'PIN_FAILED' then '🔐 **PIN を 5 回まちがえました**。だれかが警備を止めようとしています（' || v_dev || '）'
    when 'MODEL_TRAINED' then
      case when coalesce((new.detail ->> 'ok')::boolean, false)
           then '🧠 アドバンス AI の学習が終わりました（mAP50 ' || coalesce(new.detail ->> 'map50', '—') || '）。見張りスマホで「新しいモデルを読み込む」を押してください（' || v_dev || '）'
           else '⚠️ アドバンス AI の学習に失敗しました：' || coalesce(new.detail ->> 'message', '不明なエラー') || '（' || v_dev || '）' end
  end;
  if v_msg is null then
    return null;
  end if;
  v_msg := v_msg || E'\n🕒 ' || to_char(new.created_at at time zone 'Asia/Tokyo', 'YYYY/MM/DD HH24:MI:SS');
  if new.event_type in ('THEFT', 'SABOTAGE', 'OFFLINE', 'PIN_FAILED') then
    v_msg := v_msg || E'\n写真・記録は管理画面で確認してください → https://smart-vault-guard.web.app';
  end if;
  perform private.send_line(v_msg);
  return null;
exception when others then
  -- 通知に失敗しても、監査ログの記録は止めない
  raise warning '通知に失敗しました: %', sqlerrm;
  return null;
end;
$$;
revoke all on function private.notify_event() from public, anon, authenticated;

drop trigger audit_logs_notify on public.audit_logs;
create trigger audit_logs_notify
  after insert on public.audit_logs
  for each row
  when (new.event_type in ('THEFT', 'RECOVERED', 'SABOTAGE', 'OFFLINE', 'GUARD_OFF', 'PIN_FAILED', 'MODEL_TRAINED'))
  execute function private.notify_event();

-- 運用の状態に LINE を足す
create or replace function public.ops_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_jobs jsonb;
begin
  if private.app_role() not in ('admin', 'teacher') then
    raise exception '管理者と先生だけが見られます' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'name', j.jobname, 'schedule', j.schedule, 'active', j.active,
           'last_status', r.status, 'last_run', r.end_time) order by j.jobname), '[]'::jsonb)
    into v_jobs
    from cron.job j
    left join lateral (
      select d.status, d.end_time from cron.job_run_details d
       where d.jobid = j.jobid order by d.start_time desc limit 1
    ) r on true
   where j.jobname like 'svg-%';
  return jsonb_build_object(
    -- トークンや ID そのものは返さない（届く人がいるかどうかと、人数だけ）
    'line', exists (select 1 from vault.decrypted_secrets s where s.name = 'line_channel_token')
            and coalesce(cardinality(private.line_recipients()), 0) > 0,
    'line_links', coalesce(cardinality(private.line_recipients()), 0),
    'jobs', v_jobs);
end;
$$;

create or replace function public.send_test_notification()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.app_role() <> 'admin' then
    raise exception 'テスト通知は管理者だけが送れます' using errcode = '42501';
  end if;
  if not private.send_line('🔔 テスト通知です（Smart Vault Guard の管理画面から送信）') then
    raise exception '通知先がありません（「通知（LINE）」で LINE を連携してください）' using errcode = '55000';
  end if;
end;
$$;

-- ============================================================
-- 4. ペアリング（見張りスマホを追加する）
--   管理者がコードを出す → スマホのログイン画面でコードを入れる
--   → Edge Function「accounts」が端末アカウントを作る（ブラウザに秘密の鍵は出さない）
-- ============================================================
create table private.pairing_codes (
  id          boolean primary key default true check (id),
  code_hash   text not null,
  device_name text not null,
  expires_at  timestamptz not null,
  tries       int not null default 0
);

create or replace function public.admin_create_pairing_code(p_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_code text := private.random_code6();
  v_exp  timestamptz := now() + interval '10 minutes';
begin
  if private.app_role() <> 'admin' then
    raise exception '管理者だけが使えます' using errcode = '42501';
  end if;
  if char_length(v_name) not between 1 and 40 or v_name ~ '[[:cntrl:]<>]' then
    raise exception '端末の名前は 1〜40 文字にしてください（< > は使えません）' using errcode = '22023';
  end if;
  insert into private.pairing_codes (id, code_hash, device_name, expires_at, tries)
  values (true, private.sha256_hex(v_code), v_name, v_exp, 0)
  on conflict (id) do update
    set code_hash = excluded.code_hash, device_name = excluded.device_name, expires_at = excluded.expires_at, tries = 0;
  return jsonb_build_object('code', v_code, 'expires_at', v_exp, 'name', v_name);
end;
$$;
revoke all on function public.admin_create_pairing_code(text) from public, anon;
grant execute on function public.admin_create_pairing_code(text) to authenticated;

-- コードを使う（Edge Function だけ）。正しければコードを消して、端末の名前を返す
create or replace function public.pair_claim(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row private.pairing_codes;
begin
  if p_code is null or p_code !~ '^[0-9]{6}$' then
    return jsonb_build_object('ok', false, 'error', 'wrong');
  end if;
  select * into v_row from private.pairing_codes c where c.id for update;
  if not found or v_row.expires_at < now() then
    return jsonb_build_object('ok', false, 'error', 'expired');
  end if;
  if v_row.code_hash <> private.sha256_hex(p_code) then
    if v_row.tries + 1 >= 10 then
      delete from private.pairing_codes c where c.id;
    else
      update private.pairing_codes c set tries = c.tries + 1 where c.id;
    end if;
    return jsonb_build_object('ok', false, 'error', 'wrong');
  end if;
  delete from private.pairing_codes c where c.id;
  return jsonb_build_object('ok', true, 'name', v_row.device_name);
end;
$$;
revoke all on function public.pair_claim(text) from public, anon, authenticated;
grant execute on function public.pair_claim(text) to service_role;

-- 作ったアカウントを「見張りスマホ」として登録する（Edge Function だけ）
create or replace function public.pair_register_device(p_user_id uuid, p_name text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.devices (id, name, kind, status, armed)
  values (p_user_id, left(btrim(p_name), 40), 'SHELF', 'OFFLINE', false);
  perform public.append_audit_log('DEVICE_PAIRED', null, null, p_user_id, null,
    jsonb_build_object('name', left(btrim(p_name), 40)), null);
end;
$$;
revoke all on function public.pair_register_device(uuid, text) from public, anon, authenticated;
grant execute on function public.pair_register_device(uuid, text) to service_role;

-- ============================================================
-- 5. アドバンス AI（YOLO）をボタン 1 つで学習する
--   スマホ：データ ZIP を Storage（datasets）に上げて「学習の依頼」を出す
--   Colab ：学習用アカウント（role = trainer）で依頼を取り、学習して models に上げる
--   スマホ：models から新しいモデルを読む
-- ============================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  ('datasets', 'datasets', false, 52428800, array['application/zip', 'application/x-zip-compressed']),
  ('models', 'models', false, 52428800, array['application/octet-stream', 'application/json'])
on conflict (id) do nothing;

-- だれが読める・書けるか（ポリシーの中身。関数にしておくとテストしやすい）
-- 見張りスマホの自分のフォルダ（<端末 ID>/…）か
create or replace function private.storage_own_folder(p_name text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(private.app_role() = 'device' and (storage.foldername(p_name))[1] = auth.uid()::text, false)
$$;
create or replace function private.storage_can_read(p_bucket text, p_name text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select case p_bucket
    when 'datasets' then private.app_role() = 'trainer' or private.storage_own_folder(p_name)
    when 'models'   then private.app_role() in ('trainer', 'admin') or private.storage_own_folder(p_name)
    else false end
$$;
create or replace function private.storage_can_write(p_bucket text, p_name text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select case p_bucket
    when 'datasets' then private.storage_own_folder(p_name)   -- データ：見張りスマホが自分のフォルダに
    when 'models'   then private.app_role() = 'trainer'       -- モデル：学習用アカウントだけ
    else false end
$$;
revoke all on function private.storage_own_folder(text) from public, anon;
revoke all on function private.storage_can_read(text, text) from public, anon;
revoke all on function private.storage_can_write(text, text) from public, anon;
grant execute on function private.storage_own_folder(text) to authenticated;
grant execute on function private.storage_can_read(text, text) to authenticated;
grant execute on function private.storage_can_write(text, text) to authenticated;

create policy "svg: read datasets and models" on storage.objects
  for select to authenticated
  using (bucket_id in ('datasets', 'models') and private.storage_can_read(bucket_id, name));
create policy "svg: upload datasets and models" on storage.objects
  for insert to authenticated
  with check (bucket_id in ('datasets', 'models') and private.storage_can_write(bucket_id, name));
-- 上書き（upsert）には update も必要
create policy "svg: overwrite datasets and models" on storage.objects
  for update to authenticated
  using (bucket_id in ('datasets', 'models') and private.storage_can_write(bucket_id, name))
  with check (bucket_id in ('datasets', 'models') and private.storage_can_write(bucket_id, name));

create table public.train_jobs (
  id           bigint generated always as identity primary key,
  device_id    uuid not null references public.devices (id) on delete cascade,
  dataset_path text not null,
  status       text not null default 'QUEUED' check (status in ('QUEUED', 'RUNNING', 'DONE', 'FAILED', 'CANCELED')),
  map50        real,
  message      text,
  created_at   timestamptz not null default now(),
  started_at   timestamptz,
  finished_at  timestamptz
);
create index train_jobs_status_idx on public.train_jobs (status, id);
alter table public.train_jobs enable row level security;
revoke all on public.train_jobs from anon, authenticated;
grant select on public.train_jobs to authenticated;
create policy "train_jobs: staff, trainer and own device can read" on public.train_jobs
  for select to authenticated
  using ((select private.app_role()) in ('admin', 'teacher', 'trainer')
         or ((select private.app_role()) = 'device' and device_id = (select auth.uid())));

-- スマホ：学習を依頼する（データは <端末 ID>/dataset.zip に上げてから呼ぶ）
create or replace function public.create_train_job()
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id bigint;
begin
  if private.app_role() <> 'device'
     or not exists (select 1 from public.devices d where d.id = auth.uid() and d.kind = 'SHELF') then
    raise exception '見張りスマホだけが学習を依頼できます' using errcode = '42501';
  end if;
  if exists (select 1 from public.train_jobs j where j.device_id = auth.uid() and j.status = 'RUNNING'
              and j.started_at > now() - interval '1 hour') then
    raise exception 'いま学習中です。終わるまで待ってください' using errcode = '55000';
  end if;
  if (select count(*) from public.train_jobs j where j.device_id = auth.uid() and j.created_at > now() - interval '1 day') >= 10 then
    raise exception '学習の依頼は 1 日 10 回までです' using errcode = '54000';
  end if;
  update public.train_jobs j set status = 'CANCELED', finished_at = now()
   where j.device_id = auth.uid() and j.status = 'QUEUED';
  insert into public.train_jobs (device_id, dataset_path)
  values (auth.uid(), auth.uid()::text || '/dataset.zip')
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.create_train_job() from public, anon;
grant execute on function public.create_train_job() to authenticated;

-- Colab：次の依頼を 1 つ取る（無ければ null）
create or replace function public.trainer_next_job()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.train_jobs;
begin
  if private.app_role() <> 'trainer' then
    raise exception '学習用アカウントだけが使えます' using errcode = '42501';
  end if;
  -- 1 時間たっても終わらない学習は失敗あつかい（Colab が途中で止まったとき）
  update public.train_jobs j set status = 'FAILED', finished_at = now(), message = '時間切れ（Colab が止まった可能性）'
   where j.status = 'RUNNING' and j.started_at < now() - interval '1 hour';
  select * into v_job from public.train_jobs j
   where j.status = 'QUEUED' order by j.id limit 1 for update skip locked;
  if not found then
    return null;
  end if;
  update public.train_jobs j set status = 'RUNNING', started_at = now() where j.id = v_job.id;
  return jsonb_build_object(
    'id', v_job.id,
    'device_id', v_job.device_id,
    'dataset_path', v_job.dataset_path,
    'model_prefix', v_job.device_id::text || '/svg-yolo');
end;
$$;
revoke all on function public.trainer_next_job() from public, anon;
grant execute on function public.trainer_next_job() to authenticated;

-- Colab：終わったことを知らせる（成功なら mAP50 も）
create or replace function public.trainer_finish_job(p_id bigint, p_ok boolean, p_map50 real default null, p_message text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.train_jobs;
  v_map real := case when p_map50 is null then null else greatest(0, least(1, p_map50)) end;
begin
  if private.app_role() <> 'trainer' then
    raise exception '学習用アカウントだけが使えます' using errcode = '42501';
  end if;
  select * into v_job from public.train_jobs j where j.id = p_id for update;
  if not found or v_job.status <> 'RUNNING' then
    raise exception 'その学習は実行中ではありません' using errcode = 'P0002';
  end if;
  update public.train_jobs j
     set status = case when p_ok then 'DONE' else 'FAILED' end,
         finished_at = now(),
         map50 = v_map,
         message = left(p_message, 200)
   where j.id = p_id;
  perform public.append_audit_log('MODEL_TRAINED', null, null, v_job.device_id,
    case when p_ok then 'ALLOW' else 'SYSTEM_ALERT' end,
    jsonb_build_object('job', p_id, 'ok', coalesce(p_ok, false), 'map50', round(v_map::numeric, 3),
                       'message', left(regexp_replace(coalesce(p_message, ''), '[[:cntrl:]]', ' ', 'g'), 120)), null);
end;
$$;
revoke all on function public.trainer_finish_job(bigint, boolean, real, text) from public, anon;
grant execute on function public.trainer_finish_job(bigint, boolean, real, text) to authenticated;
