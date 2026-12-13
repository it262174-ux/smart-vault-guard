import { useCallback, useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { Icon } from './Icon'

// 運用の状態：外部通知（LINE・Discord）の設定と、DB の定期ジョブ（pg_cron）が動いているか
type Job = {
  name: string
  schedule: string
  active: boolean
  last_status: string | null
  last_run: string | null
}
type Ops = { discord: boolean; line?: boolean; line_links?: number; jobs: Job[] }

const JOB_TEXT: Record<string, string> = {
  'svg-offline-check': '返事のない端末を OFFLINE にする（1 分ごと）',
  'svg-retention': '30 日より古い写真を消す（毎日 3:00）',
}

function statusText(j: Job): { text: string; cls: string } {
  if (!j.active) return { text: '停止中', cls: 'borrowed' }
  switch (j.last_status) {
    case 'succeeded':
      return { text: '成功', cls: 'present' }
    case 'failed':
      return { text: '失敗', cls: 'missing' }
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
    if (!error) setMsg('送りました。LINE / Discord を確認してください（数秒かかります）')
    else if (error.code === '55000') setMsg('通知先がまだありません（「通知」で LINE を連携してください）')
    else setMsg('エラー：' + error.message)
  }

  return (
    <section className="card stack">
      <h2>
        <Icon name="activity" />
        運用の状態
      </h2>
      {!ops ? (
        <p className="muted small">{msg || '読み込み中…'}</p>
      ) : (
        <>
          <div className="row spread">
            <p style={{ margin: 0 }}>
              外部通知：
              {ops.line && (ops.line_links ?? 0) > 0 ? (
                <span className="badge present">LINE {ops.line_links} 人</span>
              ) : (
                <span className="badge">LINE なし</span>
              )}{' '}
              {ops.discord ? <span className="badge present">Discord 設定済み</span> : <span className="badge">Discord なし</span>}
            </p>
            {role === 'admin' && (ops.discord || (ops.line && (ops.line_links ?? 0) > 0)) && (
              <button className="secondary" onClick={() => void sendTest()} disabled={sending}>
                <Icon name="bell" size={16} />
                {sending ? '送信中…' : 'テスト通知を送る'}
              </button>
            )}
          </div>
          <p className="muted small" style={{ margin: 0 }}>
            アラーム（盗難・戻った・カメラ妨害・応答なし・警備 OFF・PIN のまちがい）は、通知先と、管理画面の「アラーム」「概要」に出ます。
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
