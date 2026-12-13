import { useState, type FormEvent } from 'react'
import { supabase } from '../lib/supabase'
import { Icon } from '../components/Icon'

// ログイン画面
//   ・管理者：メールとパスワード
//   ・見張りスマホ：管理画面に出た 6 桁のコードを入れるだけ（パスワードはスマホが自動で受け取る）
export default function Login() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [pairOpen, setPairOpen] = useState(false)
  const [code, setCode] = useState('')
  const [pairMsg, setPairMsg] = useState<string | null>(null)

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) setError('ログインできませんでした：' + error.message)
    setBusy(false)
  }

  async function pair(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const c = code.normalize('NFKC').replace(/\s/g, '')
    if (!/^[0-9]{6}$/.test(c)) {
      setPairMsg('コードは 6 桁の数字です')
      return
    }
    setBusy(true)
    setPairMsg('見張り用に設定しています…')
    const { data, error } = await supabase.functions.invoke('accounts', { body: { action: 'pair', code: c } })
    if (error || !data?.email || !data?.password) {
      // エラーの本文（コードが違う・期限切れ）を読む
      let text = 'コードが違うか、期限が切れています。管理画面で新しいコードを出してください'
      try {
        const body = await (error as { context?: Response } | null)?.context?.json()
        if (typeof body?.error === 'string') text = body.error
      } catch {
        // 読めなければ上の文のまま
      }
      setPairMsg(text)
      setBusy(false)
      return
    }
    // 受け取ったアカウントでログイン（このスマホに保存されるので、次からはコード不要）
    const { error: e2 } = await supabase.auth.signInWithPassword({ email: data.email as string, password: data.password as string })
    setBusy(false)
    setPairMsg(e2 ? 'ログインできませんでした：' + e2.message : null)
  }

  return (
    <main className="login">
      <div className="card stack">
        <div className="login-head">
          <span className="logo">
            <Icon name="shieldCheck" size={30} />
          </span>
          <h1>SMART VAULT GUARD</h1>
          <p className="muted small" style={{ margin: 0 }}>
            スマホで備品を見張って、LINE に知らせる
          </p>
        </div>

        {!pairOpen ? (
          <>
            <form onSubmit={onSubmit} className="stack">
              <label>
                メールアドレス
                <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
              </label>
              <label>
                パスワード
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  required
                />
              </label>
              {error && <p className="error">{error}</p>}
              <button type="submit" disabled={busy}>
                <Icon name="lock" size={16} />
                {busy ? 'ログイン中…' : 'ログイン（管理者）'}
              </button>
            </form>
            <p className="or">または</p>
            <button className="secondary" onClick={() => setPairOpen(true)}>
              <Icon name="phone" size={16} />
              このスマホを見張り用にする
            </button>
          </>
        ) : (
          <form onSubmit={pair} className="stack">
            <p className="small" style={{ margin: 0 }}>
              管理画面の「端末と警備」→「見張りスマホを追加」で出た <b>6 桁のコード</b> を入れてください（10 分間有効）。
            </p>
            <input
              className="code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={7}
              size={8}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="000000"
              aria-label="6 桁のコード"
              required
            />
            {pairMsg && <p className={pairMsg.endsWith('…') ? 'muted small' : 'error small'}>{pairMsg}</p>}
            <button type="submit" disabled={busy}>
              <Icon name="check" size={16} />
              {busy ? '設定中…' : '見張り用にする'}
            </button>
            <button type="button" className="secondary" onClick={() => setPairOpen(false)} disabled={busy}>
              もどる
            </button>
          </form>
        )}
        <p className="muted small" style={{ margin: 0, textAlign: 'center' }}>
          新規登録はできません（管理者のアカウントは 1 つだけ）
        </p>
      </div>
    </main>
  )
}
