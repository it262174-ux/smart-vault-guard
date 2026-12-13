import { useCallback, useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { Icon } from './Icon'
import { mmss, useCountdown } from './GuardAdmin'

// ============================================================
// 管理画面「通知」：自分の LINE とかんたん連携
//   ① 「LINE を連携する」→ 6 桁のコードが出る
//   ② スマホで LINE 公式アカウントを友だち追加して、コードを送る
//   ③ 「連携しました」と返事が来たら完了（ここにも自動で出る）
// ============================================================

type LineStatus = { token: boolean; max: number; vault_to?: number; links: { id: number; label: string; linked_at: string }[] }
type Code = { code: string; expires_at: string; before: number } // before：コードを出したときの人数

// LINE Official Account Manager の「友だち追加」URL（例：https://lin.ee/xxxx）。秘密ではないので GitHub の Variables に入れる
const ADD_FRIEND_URL = (import.meta.env.VITE_LINE_ADD_FRIEND_URL as string | undefined) ?? ''

export function LinePanel({ role }: { role: 'admin' | 'teacher' }) {
  const isAdmin = role === 'admin'
  const [st, setSt] = useState<LineStatus | null>(null)
  const [code, setCode] = useState<Code | null>(null)
  const [msg, setMsg] = useState('')
  const [sending, setSending] = useState(false)
  const left = useCountdown(code?.expires_at ?? null)

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc('admin_line_status')
    if (error) setMsg('エラー：' + error.message)
    else setSt(data as LineStatus)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // コードを出しているあいだは 3 秒ごとに確かめる（連携されたらすぐ分かるように）
  const expired = code !== null && left === 0
  useEffect(() => {
    if (!code || expired) return
    const timer = setInterval(async () => {
      const { data } = await supabase.rpc('admin_line_status')
      const next = data as LineStatus | null
      if (next) setSt(next)
      if (next && next.links.length > code.before) {
        setCode(null)
        setMsg('✅ LINE を連携しました！テスト通知で確かめてみてください')
      }
    }, 3000)
    return () => clearInterval(timer)
  }, [code, expired])

  async function createCode() {
    setMsg('')
    const { data, error } = await supabase.rpc('admin_create_line_code')
    if (error) {
      setMsg('コードを出せませんでした：' + error.message)
      return
    }
    setCode({ ...(data as Omit<Code, 'before'>), before: st?.links.length ?? 0 })
  }

  async function unlink(id: number) {
    const { error } = await supabase.rpc('admin_line_unlink', { p_id: id })
    setMsg(error ? 'エラー：' + error.message : '連携を外しました')
    void load()
  }

  async function sendTest() {
    setSending(true)
    setMsg('')
    const { error } = await supabase.rpc('send_test_notification')
    setSending(false)
    if (!error) setMsg('送りました。LINE を確認してください（数秒かかります）')
    else if (error.code === '55000') setMsg('通知先がまだありません')
    else setMsg('エラー：' + error.message)
  }

  const linked = st?.links ?? []

  return (
    <section className="card stack">
      <h2>
        <Icon name="bell" />
        LINE 通知
      </h2>
      {!st ? (
        <p className="muted small">{msg || '読み込み中…'}</p>
      ) : !st.token ? (
        <div className="notice" role="status">
          <Icon name="alert" />
          LINE のトークンがまだ設定されていません（手順書の「LINE 公式アカウントを作る」を見てください）
        </div>
      ) : (
        <>
          <p style={{ margin: 0 }}>
            連携している LINE：<b>{linked.length + (st.vault_to ?? 0)}</b> / {st.max} 人
            {(st.vault_to ?? 0) > 0 && <span className="muted small">（うち {st.vault_to} 人は Vault の line_to で設定）</span>}
          </p>
          {linked.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>LINE</th>
                  <th>連携した日</th>
                  {isAdmin && <th></th>}
                </tr>
              </thead>
              <tbody>
                {linked.map((l) => (
                  <tr key={l.id}>
                    <td>
                      <code>{l.label}</code>
                    </td>
                    <td>{new Date(l.linked_at).toLocaleString('ja-JP')}</td>
                    {isAdmin && (
                      <td>
                        <button className="secondary" onClick={() => void unlink(l.id)}>
                          外す
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {isAdmin && !code && (
            <div className="row">
              <button onClick={() => void createCode()} disabled={linked.length + (st.vault_to ?? 0) >= st.max}>
                <Icon name="chain" size={16} />
                LINE を連携する
              </button>
              {linked.length + (st.vault_to ?? 0) > 0 && (
                <button className="secondary" onClick={() => void sendTest()} disabled={sending}>
                  <Icon name="bell" size={16} />
                  {sending ? '送信中…' : 'テスト通知を送る'}
                </button>
              )}
            </div>
          )}

          {code && (
            <div className="stack">
              <p className="small" style={{ margin: 0 }}>
                <b>①</b> スマホで LINE 公式アカウントを友だち追加 → <b>②</b> トークにこの 6 桁を送る → <b>③</b>「連携しました」と返事が来たら完了
              </p>
              {ADD_FRIEND_URL && (
                <a className="button" href={ADD_FRIEND_URL} target="_blank" rel="noopener noreferrer">
                  友だち追加を開く（PC なら QR コードが出ます）
                </a>
              )}
              <div className="code-big" aria-label="LINE 連携コード">
                {code.code}
              </div>
              <p className="small muted" style={{ margin: 0 }}>
                のこり {mmss(left)}・1 回だけ使えます{left === 0 && '（期限切れ。もう一度出してください）'}
              </p>
              <button className="secondary" onClick={() => setCode(null)}>
                閉じる
              </button>
            </div>
          )}
        </>
      )}
      {msg && <p className="small">{msg}</p>}
      <p className="muted small" style={{ margin: 0 }}>
        届く通知：盗難・戻った・カメラの妨害・警備中の端末が応答しない・警備 OFF・PIN のまちがい・アドバンス AI の学習完了。
        LINE の無料プランは月 200 通まで（人数 × 回数）。超えると届かなくなりますが、お金はかかりません。写真は LINE に送らず、管理画面で見ます。
      </p>
    </section>
  )
}
