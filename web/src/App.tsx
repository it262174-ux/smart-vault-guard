import { useEffect, useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { configError, roleOf, supabase } from './lib/supabase'
import Login from './pages/Login'
import Dashboard from './pages/Dashboard'
import DeviceHome from './pages/DeviceHome'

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
        <strong>Smart Vault Guard</strong>
        <span className="muted">
          {session.user.email}（{role || '役割なし'}）
        </span>
        <button className="secondary" onClick={() => supabase.auth.signOut()}>
          ログアウト
        </button>
      </header>

      {role === 'admin' || role === 'teacher' ? (
        <Dashboard role={role} />
      ) : role === 'device' ? (
        <DeviceHome userId={session.user.id} />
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
