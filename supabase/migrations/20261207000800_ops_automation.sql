-- ============================================================
-- ステップ 7：運用の自動化
--   1. Discord 通知（pg_net で DB から直接送る。写真は送らない）
--      通知先の URL は Supabase Vault に入れる（このファイルや git には書かない）
--   2. カメラ妨害（SABOTAGE）を記録する
--   3. 1 分ごと：返事のない端末を OFFLINE にする（pg_cron）
--   4. 毎日 3:00：古い写真・削除予定日を過ぎた顔データを消す（pg_cron）
--   5. keep-alive 用の ping（GitHub Actions から呼ぶ）
--   6. 管理画面に「運用の状態」を出す
-- ============================================================

create extension if not exists pg_net with schema extensions; -- 「net」スキーマができる
create extension if not exists pg_cron;                        -- 「cron」スキーマができる

-- ---------- 1. Discord に送る ----------
-- 通知先が設定されていなければ何もしない（false）。送るのは非同期なので、DB の処理は待たない
create or replace function private.send_discord(p_text text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
begin
  select s.decrypted_secret into v_url
    from vault.decrypted_secrets s
   where s.name = 'discord_webhook_url'
   limit 1;
  -- Discord の webhook 以外には送らない（設定ミスや悪用で別のサーバーに送らないように）
  if v_url is null or v_url !~ '^https://(discord\.com|discordapp\.com)/api/webhooks/[0-9]+/[A-Za-z0-9_-]+$' then
    return false;
  end if;
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object(
      'username', 'Smart Vault Guard',
      'content', left(p_text, 1900),
      -- 備品名などに「@everyone」と書かれても、だれにもメンションしない
      'allowed_mentions', jsonb_build_object('parse', '[]'::jsonb)),
    headers := '{"Content-Type": "application/json"}'::jsonb,
    timeout_milliseconds := 5000);
  return true;
end;
$$;
revoke all on function private.send_discord(text) from public, anon, authenticated;

-- 監査ログに大事な出来事が入ったら Discord へ
create or replace function private.notify_discord()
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

  -- 端末が落ちた通知は「警備中だった棚スマホ」のときだけ（カメラを止めるたびに鳴らないように）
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
  perform private.send_discord(v_msg);
  return null;
exception when others then
  -- 通知に失敗しても、監査ログの記録は止めない
  raise warning 'Discord 通知に失敗しました: %', sqlerrm;
  return null;
end;
$$;
revoke all on function private.notify_discord() from public, anon, authenticated;

create trigger audit_logs_notify
  after insert on public.audit_logs
  for each row
  when (new.event_type in ('THEFT', 'RECOVERED', 'SPOOF', 'SABOTAGE', 'OFFLINE', 'GUARD_OFF'))
  execute function private.notify_discord();

-- ---------- 2. heartbeat：カメラ妨害になった瞬間を記録する ----------
-- 引数を 1 つ増やすので、古い形は消してから作り直す（同じ名前が 2 つあると呼び分けられないため）
drop function public.device_heartbeat(real, real, boolean);
create function public.device_heartbeat(
  p_brightness real,
  p_frame_diff real,
  p_sabotage   boolean default false,
  p_reason     text    default null
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now  timestamptz := clock_timestamp();
  v_prev text;
begin
  if private.app_role() <> 'device' then
    raise exception '端末アカウントだけが heartbeat を送れます' using errcode = '42501';
  end if;

  select d.status into v_prev from public.devices d where d.id = auth.uid() for update;
  if not found then
    raise exception 'この端末は登録されていません' using errcode = 'P0002';
  end if;

  update public.devices
     set last_seen_at = v_now,
         status       = case when p_sabotage then 'SABOTAGE' else 'ONLINE' end,
         brightness   = p_brightness,
         frame_diff   = p_frame_diff
   where id = auth.uid();

  -- 正常 → 妨害 に変わったときだけ記録（毎回の heartbeat では記録しない）
  -- 手をかざして「妨害・正常」を何度もくり返しても、記録と通知は 1 分に 1 回まで
  if p_sabotage and v_prev is distinct from 'SABOTAGE'
     and not exists (select 1 from public.audit_logs a
                      where a.event_type = 'SABOTAGE' and a.device_id = auth.uid()
                        and a.created_at > now() - interval '1 minute') then
    perform public.append_audit_log('SABOTAGE', null, null, auth.uid(), 'SYSTEM_ALERT',
      jsonb_build_object(
        -- Discord に出る文なので、アプリが送る決まった文だけを通す（リンクなどを書き込ませない）
        'reason', case when p_reason in ('カメラが切断されました', 'レンズが隠されたか、真っ暗です',
                                         '強い光でカメラが見えません', '映像が止まっています')
                       then p_reason else 'カメラの異常' end,
        'brightness', p_brightness, 'frame_diff', p_frame_diff), null);
  end if;
  return v_now;
end;
$$;
revoke all on function public.device_heartbeat(real, real, boolean, text) from public, anon;
grant execute on function public.device_heartbeat(real, real, boolean, text) to authenticated;

-- ---------- 3. 返事のない端末を OFFLINE に（1 分ごと） ----------
create or replace function private.check_offline()
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev record;
  v_n   int := 0;
begin
  for v_dev in
    update public.devices d
       set status = 'OFFLINE'
     where d.status <> 'OFFLINE'
       and (d.last_seen_at is null or d.last_seen_at < now() - interval '60 seconds')
    returning d.id, d.last_seen_at, (d.kind = 'SHELF' and d.armed) as armed
  loop
    perform public.append_audit_log('OFFLINE', null, null, v_dev.id, 'SYSTEM_ALERT',
      jsonb_build_object('last_seen_at', v_dev.last_seen_at, 'armed', v_dev.armed), null);
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;
revoke all on function private.check_offline() from public, anon, authenticated;

-- ---------- 4. 保存期間（毎日 3:00） ----------
--   証拠写真は 30 日、削除予定日（卒業日など）を過ぎた登録者と顔データは削除、古いチケットも削除
--   監査ログは消さない（追記のみ・ハッシュチェーン）
create or replace function private.run_retention()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_snap    int;
  v_tickets int;
  v_people  int := 0;
  v_p       record;
begin
  delete from public.snapshots s where s.taken_at < now() - interval '30 days';
  get diagnostics v_snap = row_count;

  for v_p in
    delete from public.people p
     where p.delete_after is not null and p.delete_after < (now() at time zone 'Asia/Tokyo')::date
    returning p.id
  loop
    perform public.append_audit_log('UNENROLL', v_p.id, null, null, null, jsonb_build_object('reason', 'retention'), null);
    v_people := v_people + 1;
  end loop;

  delete from public.auth_tickets t where t.expires_at < now() - interval '1 day';
  get diagnostics v_tickets = row_count;

  return jsonb_build_object('snapshots', v_snap, 'people', v_people, 'tickets', v_tickets);
end;
$$;
revoke all on function private.run_retention() from public, anon, authenticated;

-- ---------- 5. 定期ジョブ（同じ名前なら上書きされる） ----------
select cron.schedule('svg-offline-check', '* * * * *', 'select private.check_offline()');
select cron.schedule('svg-retention', '0 18 * * *', 'select private.run_retention()'); -- UTC 18:00 = 日本 3:00

-- ---------- 6. keep-alive 用（だれでも呼べる・データは何も返さない） ----------
create or replace function public.ping()
returns text
language sql
stable
set search_path = ''
as $$ select 'ok'::text $$;
revoke all on function public.ping() from public;
grant execute on function public.ping() to anon, authenticated;

-- ---------- 7. 運用の状態（管理者・先生） ----------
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
    -- URL そのものは返さない（設定されているかどうかだけ）
    'discord', exists (select 1 from vault.decrypted_secrets s where s.name = 'discord_webhook_url'),
    'jobs', v_jobs);
end;
$$;
revoke all on function public.ops_status() from public, anon;
grant execute on function public.ops_status() to authenticated;

-- 管理者がボタンでテスト通知を送る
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
  if not private.send_discord('🔔 テスト通知です（Smart Vault Guard の管理画面から送信）') then
    raise exception 'Discord の通知先が設定されていません（Vault の discord_webhook_url）' using errcode = '55000';
  end if;
end;
$$;
revoke all on function public.send_test_notification() from public, anon;
grant execute on function public.send_test_notification() to authenticated;
