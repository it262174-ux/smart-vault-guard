import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { supabase } from '../lib/supabase'
import { beep, unlockAudio } from '../lib/siren'
import { OpsPanel } from '../components/OpsPanel'
import { GuardAdmin } from '../components/GuardAdmin'
import { LinePanel } from '../components/LinePanel'
import { TrainAdmin } from '../components/TrainAdmin'
import { Icon, type IconName } from '../components/Icon'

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

// 監査ログ（アラーム・端末の追加など）
type AlarmLog = {
  seq: number
  created_at: string
  event_type: string
  item_id: string | null
  device_id: string | null
  detail: {
    confidence?: number | null
    snapshots?: string[]
    snapshots_skipped?: boolean
    from?: string
    reason?: string
    by?: string
    name?: string
    map50?: number | null
    ok?: boolean
  }
}

const EVENT_LABEL: Record<string, { text: string; cls: string }> = {
  THEFT: { text: '盗難の可能性', cls: 'missing' },
  RECOVERED: { text: '戻った', cls: 'present' },
  GUARD_ON: { text: '警備 ON', cls: 'online' },
  GUARD_OFF: { text: '警備 OFF', cls: 'borrowed' },
  SABOTAGE: { text: 'カメラ妨害', cls: 'missing' },
  OFFLINE: { text: '応答なし', cls: 'borrowed' },
  PIN_FAILED: { text: 'PIN 5 回ミス', cls: 'missing' },
  DEVICE_PAIRED: { text: '端末を追加', cls: 'online' },
  LINE_LINKED: { text: 'LINE 連携', cls: 'online' },
  MODEL_TRAINED: { text: 'AI 学習', cls: 'present' },
}
const ALARM_EVENTS = ['THEFT', 'RECOVERED', 'GUARD_ON', 'GUARD_OFF', 'SABOTAGE', 'OFFLINE', 'PIN_FAILED']
const OTHER_EVENTS = ['DEVICE_PAIRED', 'LINE_LINKED', 'MODEL_TRAINED'] // 「最近の出来事」にだけ出す
const PHOTO_LABELS = ['直前', '消えた瞬間', '確定時']

// 左のメニュー（URL の # に入れておくと、再読み込みしても同じ画面に戻る）
type View = 'overview' | 'alarms' | 'items' | 'guard' | 'notify' | 'training' | 'ops' | 'audit'
const MENU: { id: View; label: string; icon: IconName }[] = [
  { id: 'overview', label: '概要', icon: 'grid' },
  { id: 'alarms', label: 'アラーム', icon: 'siren' },
  { id: 'items', label: '備品', icon: 'box' },
  { id: 'guard', label: '端末と警備', icon: 'lock' },
  { id: 'notify', label: '通知（LINE）', icon: 'bell' },
  { id: 'training', label: 'アドバンス AI', icon: 'cpu' },
  { id: 'ops', label: '運用の状態', icon: 'activity' },
  { id: 'audit', label: '監査ログ', icon: 'chain' },
]
const viewFromHash = (): View => {
  const h = location.hash.slice(1)
  return MENU.some((m) => m.id === h) ? (h as View) : 'overview'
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
  const [chain, setChain] = useState<{ ok: boolean; text: string } | null>(null)
  const [view, setViewState] = useState<View>(viewFromHash)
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
  const [otherLogs, setOtherLogs] = useState<AlarmLog[]>([])
  const lastTheft = useRef<number | null>(null) // 新しい盗難ログが来たら音を鳴らすため
  const soundRef = useRef(false)

  const load = useCallback(async () => {
    const [d, i, l, o] = await Promise.all([
      supabase.from('devices').select('id, name, kind, status, last_seen_at, armed').order('name'),
      supabase.from('items').select('id, class_name, display_name, risk_tier, status, slot').order('class_name'),
      supabase
        .from('audit_logs')
        .select('seq, created_at, event_type, item_id, device_id, detail')
        .in('event_type', ALARM_EVENTS)
        .order('seq', { ascending: false })
        .limit(20),
      supabase
        .from('audit_logs')
        .select('seq, created_at, event_type, item_id, device_id, detail')
        .in('event_type', OTHER_EVENTS)
        .order('seq', { ascending: false })
        .limit(8),
    ])
    const err = d.error ?? i.error ?? l.error ?? o.error
    if (err) {
      setError(err.message)
      return
    }
    setDevices((d.data ?? []) as Device[])
    setItems((i.data ?? []) as Item[])
    const rows = (l.data ?? []) as AlarmLog[]
    setLogs(rows)
    setOtherLogs((o.data ?? []) as AlarmLog[])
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
      setChain({ ok: false, text: 'エラー：' + error.message })
      return
    }
    const r = Array.isArray(data) ? data[0] : data
    setChain(r?.ok ? { ok: true, text: `改ざんなし（${r.checked} 件を確認）` } : { ok: false, text: `改ざんを検出：#${r?.broken_seq}` })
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
    setPhotoMsg('読み込み中…')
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
  // 「最近の出来事」の説明
  const describe = (l: AlarmLog) => {
    if (l.item_id) return itemName(l.item_id)
    if (l.event_type === 'DEVICE_PAIRED') return l.detail.name ?? deviceName(l.device_id)
    if (l.event_type === 'LINE_LINKED') return 'LINE が連携されました'
    if (l.event_type === 'MODEL_TRAINED')
      return `${deviceName(l.device_id)}・${l.detail.ok ? `mAP50 ${l.detail.map50 ?? '—'}` : '失敗'}`
    if (l.event_type === 'GUARD_ON' || l.event_type === 'GUARD_OFF')
      return deviceName(l.device_id) + (l.detail.by === 'admin' ? '（管理者）' : l.detail.by === 'pin' ? '（PIN）' : '')
    return l.detail.reason ?? deviceName(l.device_id)
  }

  // 概要の数字
  const online = devices.filter((d) => deviceLabel(d) === 'ONLINE').length
  const shelves = devices.filter((d) => d.kind === 'SHELF')
  const armedCount = shelves.filter((d) => d.armed).length
  const present = items.filter((it) => it.status === 'PRESENT').length
  const dayAgo = Date.now() - 24 * 3600_000
  const theft24 = logs.filter((l) => l.event_type === 'THEFT' && new Date(l.created_at).getTime() >= dayAgo).length
  const recent = [...logs, ...otherLogs].sort((a, b) => b.seq - a.seq).slice(0, 8)
  const countOf: Partial<Record<View, number>> = { alarms: missing.length, overview: troubled.length }

  function setView(v: View) {
    setViewState(v)
    history.replaceState(null, '', '#' + v)
    window.scrollTo({ top: 0 })
  }
  function showAlarm(log: AlarmLog) {
    setView('alarms')
    if (openSeq !== log.seq) void openPhotos(log)
  }
  const evOf = (l: AlarmLog) => EVENT_LABEL[l.event_type] ?? { text: l.event_type, cls: '' }
  const time = (iso: string) => new Date(iso).toLocaleString('ja-JP')

  const deviceTable = (
    <section className="card">
      <h2>
        <Icon name="phone" />
        端末の状態
      </h2>
      {devices.length === 0 ? (
        <p className="muted">登録された端末はありません</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>端末</th>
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
                  <td>
                    {dev.name}
                    {dev.kind === 'ENTRANCE' && <span className="muted small">（旧・入口）</span>}
                  </td>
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
                  <td className="num">{ago === null ? '—' : `${ago} 秒前`}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {guardOff.length > 0 && (
        <p className="small warn">
          警備モードが OFF の見張りスマホ：{guardOff.map((d) => d.name).join('、')}
          {role === 'admin' && (
            <button className="secondary" style={{ minHeight: 30, padding: '2px 10px', marginLeft: 8 }} onClick={() => setView('guard')}>
              ON にする
            </button>
          )}
        </p>
      )}
    </section>
  )

  return (
    <div className="console">
      <nav className="side" aria-label="メニュー">
        <p className="eyebrow">MENU</p>
        {MENU.map((m) => {
          const n = countOf[m.id] ?? 0
          return (
            <button key={m.id} className={'nav' + (view === m.id ? ' on' : '')} aria-current={view === m.id ? 'page' : undefined} onClick={() => setView(m.id)}>
              <Icon name={m.icon} />
              <span>{m.label}</span>
              {n > 0 && <b className="count">{n}</b>}
            </button>
          )
        })}
        <div className="side-foot">
          <span>
            役割：<b>{role === 'admin' ? '管理者' : '先生（閲覧のみ）'}</b>
          </span>
          <span className="row" style={{ alignItems: 'center', gap: 6 }}>
            <i className={'led' + (troubled.length > 0 ? ' warn' : '')} />
            端末 {online} / {devices.length} オンライン
          </span>
        </div>
      </nav>

      <main className="content">
        {error && <p className="error">読み込みエラー：{error}</p>}

        {missing.length > 0 && (
          <div className="alert big" role="alert">
            <Icon name="siren" size={22} />
            持ち出し検知：{missing.map((it) => it.display_name).join('、')}
            {view !== 'alarms' && (
              <button className="danger" onClick={() => setView('alarms')}>
                写真を見る
              </button>
            )}
          </div>
        )}
        {troubled.length > 0 && (
          <div className="alert soft" role="alert">
            <Icon name="alert" />
            確認が必要な端末：{troubled.map((d) => `${d.name}（${deviceLabel(d)}）`).join('、')}
          </div>
        )}

        {/* ---------- 概要 ---------- */}
        <div className="view" hidden={view !== 'overview'}>
          <div className="page-head">
            <div>
              <p className="eyebrow">OVERVIEW</p>
              <h1>
                <Icon name="radar" size={24} />
                倉庫の見守り状況
              </h1>
            </div>
            <button className="secondary" onClick={toggleSound}>
              <Icon name={soundOn ? 'bell' : 'bellOff'} />
              {soundOn ? '通知音 ON' : '通知音 OFF'}
            </button>
          </div>
          <div className="kpis">
            <div className={'kpi ' + (troubled.length > 0 ? 'warn' : 'good')}>
              <span>
                <Icon name="phone" size={15} />
                端末オンライン
              </span>
              <b>
                {online}/{devices.length}
              </b>
              <small>{troubled.length > 0 ? `${troubled.length} 台を確認してください` : 'すべて応答あり'}</small>
            </div>
            <div className={'kpi ' + (armedCount < shelves.length ? 'warn' : 'good')}>
              <span>
                <Icon name="lock" size={15} />
                警備中の棚
              </span>
              <b>
                {armedCount}/{shelves.length}
              </b>
              <small>{armedCount < shelves.length ? 'OFF の棚スマホがあります' : 'すべて警備中'}</small>
            </div>
            <div className={'kpi ' + (missing.length > 0 ? 'bad' : 'good')}>
              <span>
                <Icon name="box" size={15} />
                備品（ある / 全部）
              </span>
              <b>
                {present}/{items.length}
              </b>
              <small>持ち出し検知 {missing.length}</small>
            </div>
            <div className={'kpi ' + (theft24 > 0 ? 'bad' : '')}>
              <span>
                <Icon name="siren" size={15} />
                盗難アラーム（24 時間）
              </span>
              <b>{theft24}</b>
              <small>{theft24 > 0 ? '写真を確認してください' : '異常なし'}</small>
            </div>
          </div>
          <div className="split">
            {deviceTable}
            <section className="card">
              <h2>
                <Icon name="terminal" />
                最近の出来事
              </h2>
              {recent.length === 0 ? (
                <p className="muted">まだ記録はありません</p>
              ) : (
                <ul className="feed">
                  {recent.map((l) => {
                    const ev = evOf(l)
                    const isAlarm = ALARM_EVENTS.includes(l.event_type)
                    return (
                      <li key={l.seq}>
                        <time>{new Date(l.created_at).toLocaleTimeString('ja-JP', { hour12: false })}</time>
                        <span className={'badge ' + ev.cls}>{ev.text}</span>
                        <span className="small">
                          {describe(l)}
                          {isAlarm && (l.detail.snapshots?.length ?? 0) > 0 && (
                            <button className="secondary" style={{ minHeight: 30, padding: '2px 8px', marginLeft: 8 }} onClick={() => showAlarm(l)}>
                              <Icon name="image" size={14} />
                              写真
                            </button>
                          )}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          </div>
        </div>

        {/* ---------- アラーム ---------- */}
        <div className="view" hidden={view !== 'alarms'}>
          <p className="eyebrow">ALARMS</p>
          <section className="card stack">
            <div className="row spread">
              <h2 style={{ margin: 0 }}>
                <Icon name="siren" />
                アラームの記録
              </h2>
              <button className="secondary" onClick={toggleSound}>
                <Icon name={soundOn ? 'bell' : 'bellOff'} />
                {soundOn ? '通知音 ON' : '通知音 OFF'}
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
                        <td className="num">{time(log.created_at)}</td>
                        <td>
                          <span className={'badge ' + ev.cls}>{ev.text}</span>
                        </td>
                        <td>{log.item_id ? itemName(log.item_id) : (log.detail.reason ?? '—')}</td>
                        <td>{deviceName(log.device_id)}</td>
                        <td>
                          {n > 0 ? (
                            <button className="secondary" onClick={() => void openPhotos(log)}>
                              <Icon name="image" size={16} />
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
                  {itemName(opened.item_id)}・{time(opened.created_at)}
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
              </div>
            )}
          </section>
        </div>

        {/* ---------- 備品 ---------- */}
        <div className="view" hidden={view !== 'items'}>
          <p className="eyebrow">ASSETS</p>
          <section className="card">
            <h2>
              <Icon name="box" />
              備品
            </h2>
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
        </div>

        {/* ---------- 端末と警備 ---------- */}
        <div className="view" hidden={view !== 'guard'}>
          <p className="eyebrow">DEVICES</p>
          <GuardAdmin role={role} devices={devices} online={(d) => deviceLabel(d) !== 'OFFLINE'} onChanged={() => void load()} />
        </div>

        {/* ---------- 通知（LINE） ---------- */}
        <div className="view" hidden={view !== 'notify'}>
          <p className="eyebrow">NOTIFY</p>
          <LinePanel role={role} />
        </div>

        {/* ---------- アドバンス AI ---------- */}
        <div className="view" hidden={view !== 'training'}>
          <p className="eyebrow">ADVANCED AI</p>
          <TrainAdmin role={role} devices={devices} />
        </div>

        {/* ---------- 運用の状態 ---------- */}
        <div className="view" hidden={view !== 'ops'}>
          <p className="eyebrow">OPERATIONS</p>
          <OpsPanel role={role} />
        </div>

        {/* ---------- 監査ログ ---------- */}
        <div className="view" hidden={view !== 'audit'}>
          <p className="eyebrow">AUDIT</p>
          <section className="card stack">
            <h2>
              <Icon name="chain" />
              監査ログ（ハッシュチェーン）
            </h2>
            <p className="muted small" style={{ margin: 0 }}>
              すべての出来事は追記だけの監査ログに、ひとつ前の記録の SHA-256 とつなげて保存しています。1 か所でも書き換えると、ここで分かります。
            </p>
            <button onClick={verifyChain}>
              <Icon name="shieldCheck" />
              ハッシュチェーンを検証
            </button>
            {chain && (
              <p className={'chain-result ' + (chain.ok ? 'ok' : 'bad')}>
                <Icon name={chain.ok ? 'check' : 'alert'} />
                {chain.text}
              </p>
            )}
          </section>
        </div>
      </main>
    </div>
  )
}
