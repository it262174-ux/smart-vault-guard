import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { supabase } from '../lib/supabase'

type Device = {
  id: string
  name: string
  kind: string
  status: string
  last_seen_at: string | null
}

type Item = {
  id: string
  class_name: string
  display_name: string
  risk_tier: string
  status: string
  slot: unknown
}

// 最後の heartbeat から 30 秒以上たったら OFFLINE とみなす
const OFFLINE_AFTER_SEC = 30

function secondsAgo(iso: string | null): number | null {
  return iso ? Math.round((Date.now() - new Date(iso).getTime()) / 1000) : null
}

function deviceLabel(d: Device): string {
  const ago = secondsAgo(d.last_seen_at)
  return ago === null || ago > OFFLINE_AFTER_SEC ? 'OFFLINE' : d.status
}

export default function Dashboard({ role }: { role: 'admin' | 'teacher' }) {
  const [devices, setDevices] = useState<Device[]>([])
  const [items, setItems] = useState<Item[]>([])
  const [chain, setChain] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [newClass, setNewClass] = useState('')
  const [newTier, setNewTier] = useState('NORMAL')
  const [formMsg, setFormMsg] = useState('')

  const load = useCallback(async () => {
    const [d, i] = await Promise.all([
      supabase.from('devices').select('id, name, kind, status, last_seen_at').order('name'),
      supabase.from('items').select('id, class_name, display_name, risk_tier, status, slot').order('class_name'),
    ])
    const err = d.error ?? i.error
    if (err) {
      setError(err.message)
      return
    }
    setDevices((d.data ?? []) as Device[])
    setItems((i.data ?? []) as Item[])
    setError(null)
  }, [])

  // 5 秒ごとに読み直す（OFFLINE は「時間がたったこと」で決まるため）
  useEffect(() => {
    load()
    const timer = setInterval(load, 5_000)
    return () => clearInterval(timer)
  }, [load])

  // 端末の行が変わったら、すぐに読み直す（Supabase Realtime）
  useEffect(() => {
    const channel = supabase
      .channel('devices-watch')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'devices' }, () => {
        void load()
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'items' }, () => {
        void load()
      })
      .subscribe()
    return () => {
      void supabase.removeChannel(channel)
    }
  }, [load])

  async function verifyChain() {
    const { data, error } = await supabase.rpc('verify_audit_chain')
    if (error) {
      setChain('エラー：' + error.message)
      return
    }
    const r = Array.isArray(data) ? data[0] : data
    setChain(r?.ok ? `🟢 改ざんなし（${r.checked} 件を確認）` : `🚨 改ざんを検出：#${r?.broken_seq}`)
  }

  // 管理者だけ：備品を追加する
  async function addItem(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const cls = newClass.trim().toLowerCase()
    if (!/^[a-z0-9_]{2,40}$/.test(cls)) {
      setFormMsg('クラス名は半角の英小文字・数字・_ で 2〜40 文字にしてください')
      return
    }
    const { error } = await supabase
      .from('items')
      .insert({ display_name: newName.trim(), class_name: cls, risk_tier: newTier })
    if (error) {
      setFormMsg(error.code === '23505' ? 'そのクラス名はもう使われています' : '追加できませんでした：' + error.message)
      return
    }
    setNewName('')
    setNewClass('')
    setNewTier('NORMAL')
    setFormMsg('追加しました。棚スマホで「囲む」と定位置を登録できます')
    void load()
  }

  const troubled = devices.filter((d) => deviceLabel(d) !== 'ONLINE')

  return (
    <main className="page">
      <h1>管理画面</h1>
      <p className="muted">役割：{role === 'admin' ? '管理者' : '先生（閲覧のみ）'}</p>
      {error && <p className="error">読み込みエラー：{error}</p>}

      {troubled.length > 0 && (
        <div className="alert" role="alert">
          ⚠ 確認が必要な端末：{troubled.map((d) => `${d.name}（${deviceLabel(d)}）`).join('、')}
        </div>
      )}

      <section className="card">
        <h2>端末の状態</h2>
        {devices.length === 0 ? (
          <p className="muted">登録された端末はありません</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>端末</th>
                <th>種類</th>
                <th>状態</th>
                <th>最終通信</th>
              </tr>
            </thead>
            <tbody>
              {devices.map((dev) => {
                const ago = secondsAgo(dev.last_seen_at)
                const label = deviceLabel(dev)
                return (
                  <tr key={dev.id}>
                    <td>{dev.name}</td>
                    <td>{dev.kind === 'ENTRANCE' ? '入口' : '棚'}</td>
                    <td>
                      <span className={'badge ' + label.toLowerCase()}>{label}</span>
                    </td>
                    <td>{ago === null ? '—' : `${ago} 秒前`}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className="card">
        <h2>備品</h2>
        <table>
          <thead>
            <tr>
              <th>名前</th>
              <th>クラス名</th>
              <th>重要度</th>
              <th>棚の枠</th>
              <th>状態</th>
            </tr>
          </thead>
          <tbody>
            {items.map((it) => (
              <tr key={it.id}>
                <td>{it.display_name}</td>
                <td>
                  <code>{it.class_name}</code>
                </td>
                <td>{it.risk_tier === 'HIGH_VALUE' ? '高' : '通常'}</td>
                <td>{it.slot ? '登録済み' : <span className="muted">未登録</span>}</td>
                <td>
                  <span className={'badge ' + it.status.toLowerCase()}>{it.status}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {role === 'admin' && (
          <form onSubmit={addItem} className="add-item">
            <h3>備品を追加</h3>
            <label>
              名前
              <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="例：ノートPC" required />
            </label>
            <label>
              クラス名（英数字）
              <input value={newClass} onChange={(e) => setNewClass(e.target.value)} placeholder="例：laptop" required />
            </label>
            <label>
              重要度
              <select value={newTier} onChange={(e) => setNewTier(e.target.value)}>
                <option value="NORMAL">通常</option>
                <option value="HIGH_VALUE">高</option>
              </select>
            </label>
            <button type="submit">追加</button>
            {formMsg && <p className="muted">{formMsg}</p>}
          </form>
        )}
      </section>

      <section className="card">
        <h2>監査ログ</h2>
        <button onClick={verifyChain}>ハッシュチェーンを検証</button>
        {chain && <p>{chain}</p>}
      </section>
    </main>
  )
}
