import { useEffect, useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { configError, roleOf, supabase } from './lib/supabase'
import Login from './pages/Login'
import Dashboard from './pages/Dashboard'
import DeviceHome from './pages/DeviceHome'
import { Icon } from './components/Icon'

// 右上の時計（日本時間）
function Clock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(t)
  }, [])
  return <span className="clock">{now.toLocaleString('ja-JP', { hour12: false })}</span>
}

const ROLE_LABEL: Record<string, string> = { admin: '管理者', teacher: '先生', device: '見張りスマホ', trainer: 'Colab 用' }

export default function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session)
      setLoading(false)
    })
    const { data } = supabase.auth.onAuthStateChange((_event, s) => setSession(s))
    return () => data.subscription.unsubscribe()
  }, [])

  if (configError) {
    return (
      <main className="page">
        <p className="error">{configError}</p>
      </main>
    )
  }
  if (loading) {
    return (
      <main className="page">
        <p className="muted">読み込み中…</p>
      </main>
    )
  }
  if (!session) return <Login />

  // 役割によって表示する画面を切り替える
  const role = roleOf(session.user.app_metadata)

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <span className="logo">
            <Icon name="shieldCheck" size={20} />
          </span>
          <div>
            <strong>SMART VAULT GUARD</strong>
            <small>SECURITY CONSOLE</small>
          </div>
        </div>
        <div className="top-right">
          <span className="sys">
            <i className="led" />
            SECURE
          </span>
          <Clock />
          <span className="who">
            <Icon name="user" size={16} />
            <span className="email">{session.user.email}</span>
            <em>{ROLE_LABEL[role] ?? '役割なし'}</em>
          </span>
          <button className="secondary" onClick={() => supabase.auth.signOut()} title="ログアウト">
            <Icon name="logout" size={16} />
            <span className="label">ログアウト</span>
          </button>
        </div>
      </header>

      {role === 'admin' || role === 'teacher' ? (
        <Dashboard role={role} />
      ) : role === 'device' ? (
        <DeviceHome userId={session.user.id} />
      ) : role === 'trainer' ? (
        <main className="page">
          <p className="muted">これは Colab で AI を学習するためのアカウントです。管理画面は使えません。</p>
        </main>
      ) : (
        <main className="page">
          <p className="error">
            このアカウントには役割（admin / teacher / device）が設定されていません。
          </p>
        </main>
      )}
    </>
  )
}
