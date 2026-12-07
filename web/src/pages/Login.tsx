import { useState, type FormEvent } from 'react'
import { supabase } from '../lib/supabase'
import { Icon } from '../components/Icon'

export default function Login() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) setError('ログインできませんでした：' + error.message)
    setBusy(false)
  }

  return (
    <main className="login">
      <form onSubmit={onSubmit} className="card stack">
        <div className="login-head">
          <span className="logo">
            <Icon name="shieldCheck" size={30} />
          </span>
          <h1>SMART VAULT GUARD</h1>
          <p className="muted small" style={{ margin: 0 }}>
            学校倉庫の備品見守りシステム
          </p>
        </div>
        <label>
          メールアドレス
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="username"
            required
          />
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
          {busy ? 'ログイン中…' : 'ログイン'}
        </button>
        <p className="muted small" style={{ margin: 0, textAlign: 'center' }}>
          アカウントは管理者が発行します（新規登録はできません）
        </p>
      </form>
    </main>
  )
}
