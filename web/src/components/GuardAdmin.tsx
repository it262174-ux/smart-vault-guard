import { useEffect, useRef, useState, type FormEvent } from 'react'
import { supabase } from '../lib/supabase'
import { Icon } from './Icon'

// ============================================================
// 管理画面「端末と警備」
//   ・見張りスマホごとに、どこからでも警備を ON / OFF
//   ・見張りスマホを追加（6 桁のコードを出す → スマホのログイン画面で入れる）
//   ・警備の PIN（見張りスマホで OFF にするときに必要）
// ============================================================

export type DeviceLite = { id: string; name: string; kind: string; status: string; armed: boolean; last_seen_at: string | null }

type PairCode = { code: string; expires_at: string; name: string }

export function useCountdown(until: string | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!until) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [until])
  return until ? Math.max(0, Math.round((new Date(until).getTime() - now) / 1000)) : 0
}

export const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`

export function GuardAdmin({
  role,
  devices,
  online,
  onChanged,
}: {
  role: 'admin' | 'teacher'
  devices: DeviceLite[]
  online: (d: DeviceLite) => boolean
  onChanged: () => void
}) {
  const isAdmin = role === 'admin'
  const shelves = devices.filter((d) => d.kind === 'SHELF')
  const [msg, setMsg] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  // ---- 警備 ON / OFF ----
  async function setArmed(d: DeviceLite, next: boolean) {
    setBusyId(d.id)
    const { error } = await supabase.rpc('admin_set_guard_mode', { p_device_id: d.id, p_armed: next })
    setBusyId(null)
    if (!error) setMsg(`「${d.name}」の警備を ${next ? 'ON' : 'OFF'} にしました`)
    else if (error.code === '55000') setMsg(`「${d.name}」のカメラが動いていません。スマホで「監視スタート」を押してから ON にしてください`)
    else setMsg('切り替えられませんでした：' + error.message)
    onChanged()
  }

  // ---- 見張りスマホを追加 ----
  const [name, setName] = useState('')
  const [pair, setPair] = useState<PairCode | null>(null)
  const [pairMsg, setPairMsg] = useState('')
  const left = useCountdown(pair?.expires_at ?? null)
  const known = useRef(new Set<string>()) // コードを出したときにあった端末（新しく増えた端末を見分ける）

  async function createPair(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setPairMsg('')
    known.current = new Set(devices.map((d) => d.id))
    const { data, error } = await supabase.rpc('admin_create_pairing_code', { p_name: name })
    if (error) {
      setPairMsg('コードを出せませんでした：' + error.message)
      return
    }
    setPair(data as PairCode)
  }

  // 新しい端末が一覧に出たら、ペアリング完了
  useEffect(() => {
    if (!pair) return
    const added = devices.find((d) => !known.current.has(d.id) && d.name === pair.name)
    if (added) {
      setPair(null)
      setName('')
      setPairMsg(`「${added.name}」を追加しました。スマホで「枠」→「AI 学習」→「警備」の順に準備してください`)
    }
  }, [devices, pair])

  // ---- PIN ----
  const [pinSet, setPinSet] = useState<boolean | null>(null)
  const [pin, setPin] = useState('')
  const [pin2, setPin2] = useState('')
  const [pinMsg, setPinMsg] = useState('')
  useEffect(() => {
    void supabase.rpc('guard_pin_is_set').then(({ data }) => setPinSet(data === true))
  }, [])

  async function savePin(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!/^[0-9]{4,8}$/.test(pin)) {
      setPinMsg('PIN は 4〜8 桁の数字にしてください')
      return
    }
    if (pin !== pin2) {
      setPinMsg('2 回目の PIN が違います')
      return
    }
    const { error } = await supabase.rpc('admin_set_guard_pin', { p_pin: pin })
    setPin('')
    setPin2('')
    if (error) {
      setPinMsg('保存できませんでした：' + error.message)
      return
    }
    setPinSet(true)
    setPinMsg('PIN を保存しました。見張りスマホで警備を OFF にするとき、この PIN が必要です')
  }

  async function clearPin() {
    const { error } = await supabase.rpc('admin_set_guard_pin', { p_pin: null })
    if (error) {
      setPinMsg('エラー：' + error.message)
      return
    }
    setPinSet(false)
    setPinMsg('PIN をなくしました（だれでも見張りスマホで OFF にできます）')
  }

  return (
    <>
      <section className="card stack">
        <h2>
          <Icon name="lock" />
          警備（どこからでも ON / OFF）
        </h2>
        {shelves.length === 0 ? (
          <p className="muted">見張りスマホがまだありません。下の「見張りスマホを追加」から追加してください。</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>見張りスマホ</th>
                <th>カメラ</th>
                <th>警備</th>
                {isAdmin && <th>操作</th>}
              </tr>
            </thead>
            <tbody>
              {shelves.map((d) => {
                const on = online(d)
                return (
                  <tr key={d.id}>
                    <td>{d.name}</td>
                    <td>
                      <span className={'badge ' + (on ? (d.status === 'SABOTAGE' ? 'sabotage' : 'online') : 'offline')}>
                        {on ? (d.status === 'SABOTAGE' ? '妨害' : '動いている') : '止まっている'}
                      </span>
                    </td>
                    <td>
                      <span className={'badge ' + (d.armed ? 'present' : 'borrowed')}>{d.armed ? '警備中' : 'OFF'}</span>
                    </td>
                    {isAdmin && (
                      <td>
                        <button
                          className={d.armed ? 'danger' : ''}
                          onClick={() => void setArmed(d, !d.armed)}
                          disabled={busyId === d.id || (!d.armed && !on)}
                          title={!d.armed && !on ? 'カメラが止まっている端末は ON にできません' : undefined}
                        >
                          <Icon name={d.armed ? 'unlock' : 'lock'} size={16} />
                          {d.armed ? 'OFF にする' : 'ON にする'}
                        </button>
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
        {msg && <p className="small">{msg}</p>}
        <p className="muted small" style={{ margin: 0 }}>
          ON にできるのは、カメラが動いている（監視スタート済みの）見張りスマホだけです。ON / OFF はすべて監査ログに残ります。
        </p>
      </section>

      {isAdmin && (
        <section className="card stack">
          <h2>
            <Icon name="phone" />
            見張りスマホを追加
          </h2>
          {!pair ? (
            <form className="row" onSubmit={(e) => void createPair(e)} style={{ alignItems: 'end' }}>
              <label style={{ flex: 1, minWidth: 180 }}>
                名前（例：部室の棚）
                <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} required />
              </label>
              <button type="submit">コードを出す</button>
            </form>
          ) : (
            <>
              <p className="small" style={{ margin: 0 }}>
                見張りに使うスマホでこのサイトを開き、「このスマホを見張り用にする」を押して、このコードを入れてください。
              </p>
              <div className="code-big" aria-label="ペアリングコード">
                {pair.code}
              </div>
              <p className="small muted" style={{ margin: 0 }}>
                「{pair.name}」・のこり {mmss(left)}・1 回だけ使えます
                {left === 0 && '（期限切れ。もう一度コードを出してください）'}
              </p>
              <button className="secondary" onClick={() => setPair(null)}>
                閉じる
              </button>
            </>
          )}
          {pairMsg && <p className="small">{pairMsg}</p>}
        </section>
      )}

      <section className="card stack">
        <h2>
          <Icon name="shieldCheck" />
          警備の PIN
        </h2>
        <p style={{ margin: 0 }}>
          いまの状態：
          {pinSet === null ? '…' : pinSet ? <span className="badge present">PIN あり</span> : <span className="badge borrowed">PIN なし</span>}
        </p>
        <p className="muted small" style={{ margin: 0 }}>
          見張りスマホで警備を OFF にするときに必要な数字です。5 回まちがえると 5 分ロックされ、通知が届きます。管理画面からの OFF には PIN はいりません。
        </p>
        {isAdmin && (
          <>
            <form className="pin-row" onSubmit={(e) => void savePin(e)}>
              <input
                type="password"
                inputMode="numeric"
                autoComplete="new-password"
                maxLength={8}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, ''))}
                placeholder="新しい PIN"
                aria-label="新しい PIN"
              />
              <input
                type="password"
                inputMode="numeric"
                autoComplete="new-password"
                maxLength={8}
                value={pin2}
                onChange={(e) => setPin2(e.target.value.replace(/[^0-9]/g, ''))}
                placeholder="もう一度"
                aria-label="もう一度"
              />
              <button type="submit" disabled={pin.length < 4}>
                {pinSet ? 'PIN を変える' : 'PIN を決める'}
              </button>
              {pinSet && (
                <button type="button" className="secondary" onClick={() => void clearPin()}>
                  PIN をなくす
                </button>
              )}
            </form>
          </>
        )}
        {pinMsg && <p className="small">{pinMsg}</p>}
      </section>
    </>
  )
}
