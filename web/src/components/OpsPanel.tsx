import { useCallback, useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'

// 運用の状態：Discord 通知の設定と、DB の定期ジョブ（pg_cron）が動いているか
type Job = {
  name: string
  schedule: string
  active: boolean
  last_status: string | null
  last_run: string | null
}
type Ops = { discord: boolean; jobs: Job[] }

const JOB_TEXT: Record<string, string> = {
  'svg-offline-check': '返事のない端末を OFFLINE にする（1 分ごと）',
  'svg-retention': '古い写真・削除予定日を過ぎた顔データを消す（毎日 3:00）',
}

function statusText(j: Job): { text: string; cls: string } {
  if (!j.active) return { text: '停止中', cls: 'borrowed' }
  switch (j.last_status) {
    case 'succeeded':
      return { text: '✅ 成功', cls: 'present' }
    case 'failed':
      return { text: '❌ 失敗', cls: 'missing' }
    case null:
      return { text: 'まだ実行されていません', cls: '' }
    default:
      return { text: '実行中', cls: 'online' }
  }
}

export function OpsPanel({ role }: { role: 'admin' | 'teacher' }) {
  const [ops, setOps] = useState<Ops | null>(null)
  const [msg, setMsg] = useState('')
  const [sending, setSending] = useState(false)

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc('ops_status')
    if (error) setMsg('エラー：' + error.message)
    else setOps(data as Ops)
  }, [])

  // 1 分ごとに読み直す（定期ジョブは 1 分ごとに動くため）
  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), 60_000)
    return () => clearInterval(timer)
  }, [load])

  async function sendTest() {
    setSending(true)
    setMsg('')
    const { error } = await supabase.rpc('send_test_notification')
    setSending(false)
    if (!error) setMsg('送りました。Discord を確認してください（数秒かかります）')
    else if (error.code === '55000') setMsg('Discord の通知先がまだ設定されていません')
    else setMsg('エラー：' + error.message)
  }

  return (
    <section className="card stack">
      <h2>運用の状態</h2>
      {!ops ? (
        <p className="muted small">{msg || '読み込み中…'}</p>
      ) : (
        <>
          <div className="row spread">
            <p>
              Discord 通知：
              {ops.discord ? (
                <span className="badge present">設定済み</span>
              ) : (
                <span className="badge borrowed">未設定</span>
              )}
            </p>
            {role === 'admin' && (
              <button className="secondary" onClick={() => void sendTest()} disabled={sending || !ops.discord}>
                {sending ? '送信中…' : '🔔 テスト通知を送る'}
              </button>
            )}
          </div>
          <p className="muted small">
            通知するもの：盗難の可能性・戻った・なりすまし・カメラ妨害・警備中の端末の応答なし・警備 OFF（写真は送りません）
          </p>
          {msg && <p className="small">{msg}</p>}

          <table>
            <thead>
              <tr>
                <th>定期ジョブ</th>
                <th>最後の実行</th>
                <th>結果</th>
              </tr>
            </thead>
            <tbody>
              {ops.jobs.length === 0 ? (
                <tr>
                  <td colSpan={3} className="muted">
                    定期ジョブが登録されていません
                  </td>
                </tr>
              ) : (
                ops.jobs.map((j) => {
                  const st = statusText(j)
                  return (
                    <tr key={j.name}>
                      <td>{JOB_TEXT[j.name] ?? j.name}</td>
                      <td>{j.last_run ? new Date(j.last_run).toLocaleString('ja-JP') : '—'}</td>
                      <td>
                        <span className={'badge ' + st.cls}>{st.text}</span>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
          <p className="muted small">証拠写真は 30 日で自動削除されます。監査ログは消しません（追記のみ）。</p>
        </>
      )}
    </section>
  )
}
