import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { supabase } from '../lib/supabase'
import { beep, unlockAudio } from '../lib/siren'
import { FaceAdmin, type PersonRow } from '../components/FaceAdmin'
import { OpsPanel } from '../components/OpsPanel'

type Device = {
  id: string
  name: string
  kind: string
  status: string
  last_seen_at: string | null
  armed: boolean
}

type Item = {
  id: string
  class_name: string
  display_name: string
  risk_tier: string
  status: string
  slot: unknown
}

// 盗難アラーム関係の監査ログ
type AlarmLog = {
  seq: number
  created_at: string
  event_type: string
  item_id: string | null
  device_id: string | null
  person_id?: string | null
  decision?: string | null
  detail: {
    confidence?: number | null
    snapshots?: string[]
    snapshots_skipped?: boolean
    from?: string
    reason?: string
  }
}

const EVENT_LABEL: Record<string, { text: string; cls: string }> = {
  THEFT: { text: '🚨 盗難の可能性', cls: 'missing' },
  RECOVERED: { text: '戻った', cls: 'present' },
  GUARD_ON: { text: '警備 ON', cls: 'online' },
  GUARD_OFF: { text: '警備 OFF', cls: 'borrowed' },
  SABOTAGE: { text: '📷 カメラ妨害', cls: 'missing' },
  OFFLINE: { text: '📴 応答なし', cls: 'borrowed' },
  AUTH_OK: { text: '本人確認 OK', cls: 'present' },
  AUTH_DENIED: { text: '未登録の顔', cls: 'borrowed' },
  SPOOF: { text: 'なりすまし疑い', cls: 'missing' },
  BORROW: { text: '貸出', cls: 'online' },
  RETURN: { text: '返却', cls: 'present' },
  ENROLL: { text: '顔を登録', cls: 'online' },
  UNENROLL: { text: '登録を削除', cls: 'borrowed' },
}
const ENTRANCE_EVENTS = ['AUTH_OK', 'AUTH_DENIED', 'SPOOF', 'BORROW', 'RETURN', 'ENROLL', 'UNENROLL']
const CANDIDATE_MIN = 30 // 盗難の何分前までの入口の記録を「候補」として出すか
const PHOTO_LABELS = ['直前', '消えた瞬間', '確定時']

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
  const [logs, setLogs] = useState<AlarmLog[]>([])
  const [openSeq, setOpenSeq] = useState<number | null>(null)
  const [photos, setPhotos] = useState<string[]>([])
  const [photoMsg, setPhotoMsg] = useState('')
  const [soundOn, setSoundOn] = useState(false)
  const [entranceLogs, setEntranceLogs] = useState<AlarmLog[]>([])
  const [people, setPeople] = useState<PersonRow[]>([])
  const [candidates, setCandidates] = useState<AlarmLog[] | null>(null)
  const lastTheft = useRef<number | null>(null) // 新しい盗難ログが来たら音を鳴らすため
  const soundRef = useRef(false)

  const load = useCallback(async () => {
    const [d, i, l, e, p] = await Promise.all([
      supabase.from('devices').select('id, name, kind, status, last_seen_at, armed').order('name'),
      supabase.from('items').select('id, class_name, display_name, risk_tier, status, slot').order('class_name'),
      supabase
        .from('audit_logs')
        .select('seq, created_at, event_type, item_id, device_id, detail')
        .in('event_type', ['THEFT', 'RECOVERED', 'GUARD_ON', 'GUARD_OFF', 'SABOTAGE', 'OFFLINE'])
        .order('seq', { ascending: false })
        .limit(20),
      supabase
        .from('audit_logs')
        .select('seq, created_at, event_type, item_id, device_id, person_id, decision, detail')
        .in('event_type', ENTRANCE_EVENTS)
        .order('seq', { ascending: false })
        .limit(15),
      supabase.from('people').select('id, student_no, display_name, role, consent_at, delete_after').order('student_no'),
    ])
    const err = d.error ?? i.error ?? l.error ?? e.error ?? p.error
    if (err) {
      setError(err.message)
      return
    }
    setDevices((d.data ?? []) as Device[])
    setItems((i.data ?? []) as Item[])
    const rows = (l.data ?? []) as AlarmLog[]
    setLogs(rows)
    setEntranceLogs((e.data ?? []) as AlarmLog[])
    setPeople((p.data ?? []) as PersonRow[])
    setError(null)

    // 新しい盗難ログが増えたら「ピピピッ」（通知音を ON にしたときだけ）
    const newest = rows.find((r) => r.event_type === 'THEFT')?.seq ?? 0
    if (lastTheft.current !== null && newest > lastTheft.current && soundRef.current) beep(3)
    lastTheft.current = Math.max(lastTheft.current ?? 0, newest)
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

  // 証拠写真を読み込む（管理者・先生だけが見られる）
  async function openPhotos(log: AlarmLog) {
    if (openSeq === log.seq) {
      setOpenSeq(null)
      return
    }
    setOpenSeq(log.seq)
    setPhotos([])
    setCandidates(null)
    setPhotoMsg('読み込み中…')
    // 「誰が」の候補：盗難の 30 分前から、入口で確認された人
    const to = new Date(log.created_at)
    const from = new Date(to.getTime() - CANDIDATE_MIN * 60_000)
    void supabase
      .from('audit_logs')
      .select('seq, created_at, event_type, item_id, device_id, person_id, decision, detail')
      .in('event_type', ['AUTH_OK', 'AUTH_DENIED', 'SPOOF'])
      .gte('created_at', from.toISOString())
      .lte('created_at', to.toISOString())
      .order('seq', { ascending: false })
      .then(({ data }) => setCandidates((data ?? []) as AlarmLog[]))
    const ids = log.detail.snapshots ?? []
    const results = await Promise.all(ids.map((id) => supabase.rpc('get_snapshot', { p_id: id })))
    const bad = results.find((r) => r.error)
    if (bad?.error) {
      setPhotoMsg('写真を読み込めませんでした：' + bad.error.message)
      return
    }
    setPhotos(results.map((r) => r.data as string))
    setPhotoMsg('')
  }

  function toggleSound() {
    unlockAudio()
    soundRef.current = !soundOn
    setSoundOn(!soundOn)
    if (!soundOn) beep(1)
  }

  const troubled = devices.filter((d) => deviceLabel(d) !== 'ONLINE')
  const missing = items.filter((it) => it.status === 'MISSING')
  const guardOff = devices.filter((d) => d.kind === 'SHELF' && !d.armed)
  const itemName = (id: string | null) => items.find((it) => it.id === id)?.display_name ?? '—'
  const deviceName = (id: string | null) => devices.find((d) => d.id === id)?.name ?? '—'
  const opened = logs.find((l) => l.seq === openSeq)
  const personName = (id: string | null | undefined) => (id ? people.find((p) => p.id === id)?.display_name ?? '（削除された登録者）' : '—')
  const entranceText = (l: AlarmLog) =>
    l.event_type === 'AUTH_OK' || l.event_type === 'BORROW' || l.event_type === 'RETURN' ? personName(l.person_id)
    : l.event_type === 'AUTH_DENIED' ? '登録されていない顔'
    : l.event_type === 'SPOOF' ? '写真・画面の疑い'
    : personName(l.person_id)

  return (
    <main className="page">
      <h1>管理画面</h1>
      <p className="muted">役割：{role === 'admin' ? '管理者' : '先生（閲覧のみ）'}</p>
      {error && <p className="error">読み込みエラー：{error}</p>}

      {missing.length > 0 && (
        <div className="alert big" role="alert">
          🚨 持ち出し検知：{missing.map((it) => it.display_name).join('、')}（写真は下の「アラームの記録」）
        </div>
      )}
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
                <th>警備</th>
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
                    <td>
                      {dev.kind === 'SHELF' ? (
                        <span className={'badge ' + (dev.armed ? 'online' : 'borrowed')}>{dev.armed ? '警備中' : 'OFF'}</span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>{ago === null ? '—' : `${ago} 秒前`}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
        {guardOff.length > 0 && (
          <p className="small warn">警備モードが OFF の棚スマホ：{guardOff.map((d) => d.name).join('、')}</p>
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

      <section className="card stack">
        <div className="row spread">
          <h2>アラームの記録</h2>
          <button className="secondary" onClick={toggleSound}>
            {soundOn ? '🔔 通知音 ON' : '🔕 通知音 OFF'}
          </button>
        </div>
        {logs.length === 0 ? (
          <p className="muted">まだ記録はありません</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>時刻</th>
                <th>出来事</th>
                <th>備品・内容</th>
                <th>端末</th>
                <th>写真</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((log) => {
                const ev = EVENT_LABEL[log.event_type] ?? { text: log.event_type, cls: '' }
                const n = log.detail.snapshots?.length ?? 0
                return (
                  <tr key={log.seq}>
                    <td>{new Date(log.created_at).toLocaleString('ja-JP')}</td>
                    <td>
                      <span className={'badge ' + ev.cls}>{ev.text}</span>
                    </td>
                    <td>{log.item_id ? itemName(log.item_id) : (log.detail.reason ?? '—')}</td>
                    <td>{deviceName(log.device_id)}</td>
                    <td>
                      {n > 0 ? (
                        <button className="secondary" onClick={() => void openPhotos(log)}>
                          {openSeq === log.seq ? '閉じる' : `写真 ${n} 枚`}
                        </button>
                      ) : log.detail.snapshots_skipped ? (
                        <span className="muted small">保存上限</span>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}

        {opened && (
          <div className="photo-viewer">
            <h3>
              {itemName(opened.item_id)}・{new Date(opened.created_at).toLocaleString('ja-JP')}
              {typeof opened.detail.confidence === 'number' && `（AI の確信度 ${Math.round(opened.detail.confidence * 100)}%）`}
            </h3>
            {photoMsg && <p className="muted">{photoMsg}</p>}
            <div className="photos">
              {photos.map((src, i) => (
                <figure key={i}>
                  <img src={src} alt={PHOTO_LABELS[i] ?? '写真'} />
                  <figcaption className="small">{PHOTO_LABELS[i] ?? ''}</figcaption>
                </figure>
              ))}
            </div>
            <p className="muted small">
              写真の SHA-256 は監査ログのハッシュチェーンに入っています。写真をすり替えると「ハッシュチェーンを検証」で分かります。
            </p>
            <h3>誰が？ — 盗難の {CANDIDATE_MIN} 分前から入口で確認された人（候補）</h3>
            {candidates === null ? (
              <p className="muted small">読み込み中…</p>
            ) : candidates.length === 0 ? (
              <p className="muted small">この時間、入口での記録はありません（入口を通らずに入った可能性があります）</p>
            ) : (
              <ul className="result-list">
                {candidates.map((c) => (
                  <li key={c.seq} className={c.event_type === 'AUTH_OK' ? '' : 'error'}>
                    {new Date(c.created_at).toLocaleTimeString('ja-JP')}　{entranceText(c)}
                  </li>
                ))}
              </ul>
            )}
            <p className="muted small">⚠ これは「その時間に入口にいた人」の一覧です。犯人と決めつけず、最終的な判断は必ず人が行ってください。</p>
          </div>
        )}
      </section>

      <section className="card stack">
        <h2>入口の記録（顔認証・貸出・返却）</h2>
        {entranceLogs.length === 0 ? (
          <p className="muted">まだ記録はありません</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>時刻</th>
                <th>出来事</th>
                <th>人</th>
                <th>備品</th>
              </tr>
            </thead>
            <tbody>
              {entranceLogs.map((l) => {
                const denied = l.event_type === 'BORROW' && l.decision !== 'ALLOW'
                const ev = denied ? { text: '貸出拒否', cls: 'missing' } : EVENT_LABEL[l.event_type] ?? { text: l.event_type, cls: '' }
                return (
                  <tr key={l.seq}>
                    <td>{new Date(l.created_at).toLocaleString('ja-JP')}</td>
                    <td>
                      <span className={'badge ' + ev.cls}>{ev.text}</span>
                    </td>
                    <td>{entranceText(l)}</td>
                    <td>{l.item_id ? itemName(l.item_id) : '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </section>

      <FaceAdmin role={role} people={people} onChanged={() => void load()} />

      <OpsPanel role={role} />

      <section className="card">
        <h2>監査ログ</h2>
        <button onClick={verifyChain}>ハッシュチェーンを検証</button>
        {chain && <p>{chain}</p>}
      </section>
    </main>
  )
}
