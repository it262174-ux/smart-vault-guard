-- ============================================================
-- Step 7b：通知先を Discord から LINE に変える（Discord の送信は削除）
--   LINE Notify は 2025 年 3 月に終了したので、LINE 公式アカウントの Messaging API を使う。
--   トークンと送り先（ユーザー ID）は Vault に入れる。git やこのファイルには書かない。
--     line_channel_token … チャネルアクセストークン（長期）
--     line_to            … 送り先のユーザー ID（U で始まる 33 文字。複数ならカンマ区切り）
--   無料プランは月 200 通まで（送り先の人数 × 回数で数える）。超えると LINE が送信を断る（料金はかからない）。
-- ============================================================

create or replace function private.send_line(p_text text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token text;
  v_to    text;
  v_ids   text[];
begin
  select s.decrypted_secret into v_token from vault.decrypted_secrets s where s.name = 'line_channel_token' limit 1;
  select s.decrypted_secret into v_to    from vault.decrypted_secrets s where s.name = 'line_to' limit 1;
  if v_token is null or v_token !~ '^[A-Za-z0-9+/=._-]{30,}$' or v_to is null then
    return false;
  end if;

  v_ids := regexp_split_to_array(btrim(v_to), '\s*,\s*');
  -- 形のおかしい ID が 1 つでもあれば送らない。人数も 10 人まで（無料の通数をすぐ使い切らないように）
  if cardinality(v_ids) = 0 or cardinality(v_ids) > 10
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
revoke all on function private.send_line(text) from public, anon, authenticated;

-- 監査ログの通知（文面は Step 7 と同じ。送り先を Discord → LINE に）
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

  if new.event_type = 'OFFLINE' and coalesce((new.detail ->> 'armed')::boolean, false) is not true then
    return null;
  end if;

  v_msg := case new.event_type
    when 'THEFT'     then '🚨 **盗難の可能性**：' || v_item || '（' || v_dev || '）'
    when 'RECOVERED' then '✅ 戻りました：' || v_item || '（' || v_dev || '）'
    when 'SPOOF'     then '⚠️ **なりすましの疑い**：写真や画面で顔認証しようとしました（' || v_dev || '）'
    when 'SABOTAGE'  then '⚠️ **カメラの妨害**：' || coalesce(new.detail ->> 'reason', 'レンズが隠された・映像が止まった') || '（' || v_dev || '）'
    when 'OFFLINE'   then '📴 **警備中の端末が応答しません**（' || v_dev || '）'
    when 'GUARD_OFF' then '🔓 警備モードが OFF になりました（' || v_dev || '）'
  end;
  if v_msg is null then
    return null;
  end if;
  v_msg := v_msg || E'\n🕒 ' || to_char(new.created_at at time zone 'Asia/Tokyo', 'YYYY/MM/DD HH24:MI:SS')
                 || E'\n写真・候補は管理画面で確認してください → https://smart-vault-guard.web.app';
  perform private.send_line(v_msg);
  return null;
exception when others then
  raise warning '通知に失敗しました: %', sqlerrm;
  return null;
end;
$$;
revoke all on function private.notify_event() from public, anon, authenticated;

drop trigger audit_logs_notify on public.audit_logs;
create trigger audit_logs_notify
  after insert on public.audit_logs
  for each row
  when (new.event_type in ('THEFT', 'RECOVERED', 'SPOOF', 'SABOTAGE', 'OFFLINE', 'GUARD_OFF'))
  execute function private.notify_event();

-- 運用の状態に LINE も出す（トークンや ID そのものは返さない）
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
    'line', exists (select 1 from vault.decrypted_secrets s where s.name = 'line_channel_token')
        and exists (select 1 from vault.decrypted_secrets s where s.name = 'line_to'),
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
    raise exception 'LINE の通知先が設定されていません（Vault の line_channel_token と line_to）' using errcode = '55000';
  end if;
end;
$$;

-- Discord への送信はもう使わないので消す（Vault の discord_webhook_url は手で消す）
drop function private.notify_discord();
drop function private.send_discord(text);
