import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react'
import { supabase } from '../lib/supabase'
import { sirenPlaying, startSiren, stopSiren, unlockAudio } from '../lib/siren'
import type { GuardEvent } from '../lib/evaluation'
import type { Presence } from './ShelfModel'
import type { ShelfItem } from './ShelfSlots'
import type { Yolo } from './ShelfYolo'
import { iou } from '../ml/yoloData'
import { Icon } from './Icon'

// ---- 設定 ----
const ABSENT_CONFIRM_MS = 4000 // 「ない」が 4 秒続いたら盗難として報告
const PRESENT_CONFIRM_MS = 3000 // 「ある」が 3 秒続いたら「戻った」と報告
const RETRY_MS = 10_000 // 報告に失敗したら 10 秒待ってやり直す
const FRAME_MS = 1000 // 証拠写真の候補を 1 秒ごとに撮る（送るのはアラームのときだけ）
const FRAME_KEEP = 12 // 直近 12 秒ぶんだけメモリに持つ
const FRAME_W = 480 // 写真の横幅
const MOVED_RECHECK_MS = 3000 // 「場所違い」の備品を YOLO で確かめ直す間隔

type Frame = { t: number; b64: string }
type Track = { absentSince: number | null; presentSince: number | null; lastFail: number; lastYolo: number }
type ReportResult = { status: string; alarm: boolean; changed: boolean }

export const SNAPSHOT_LABELS = ['直前', '消えた瞬間', '確定時'] as const

// 棚スマホの「警備モード」：AI の判定を見て、サーバーへ報告し、サイレンを鳴らす
export function useItemGuard({
  videoRef,
  slots,
  presence,
  running,
  busy,
  serverArmed,
  yolo,
}: {
  videoRef: RefObject<HTMLVideoElement | null>
  slots: ShelfItem[]
  presence: Record<string, Presence>
  running: boolean
  busy: boolean
  serverArmed: boolean | null
  yolo?: Yolo // あれば「ない」のときに画面全体を探す（なければ枠の AI だけ）
}) {
  const [armed, setArmed] = useState(false)
  const [alarmIds, setAlarmIds] = useState<string[]>([])
  const [muted, setMuted] = useState(false)
  const [message, setMessage] = useState('')
  const [, setTick] = useState(0)
  const [movedIds, setMovedIds] = useState<string[]>([]) // 枠にはないが、画面のどこかにある備品
  const [pinSet, setPinSet] = useState(false) // 管理者が PIN を決めていれば、OFF にするとき PIN が必要
  const frames = useRef<Frame[]>([])
  const tracks = useRef<Record<string, Track>>({})
  const pending = useRef(new Set<string>())
  const known = useRef<Record<string, string>>({}) // サーバーから返ってきた最新の状態
  const alarmRef = useRef(false)
  // 評価（5e）用：見張りで起きた出来事を時刻つきで残す（直近 200 件）
  const events = useRef<GuardEvent[]>([])
  const log = (type: GuardEvent['type'], id: string) => {
    events.current.push({ t: Date.now(), type, id })
    if (events.current.length > 200) events.current.shift()
  }

  // サーバーに記録されている ON/OFF から始める（管理者が遠くから切り替えたときも、ここで追いつく）
  useEffect(() => {
    if (serverArmed === null) return
    setArmed(serverArmed)
    if (!serverArmed) setAlarmIds([])
  }, [serverArmed])

  // PIN が決まっているか（PIN そのものはサーバーから出てこない）
  const refreshPin = () => {
    void supabase.rpc('guard_pin_is_set').then(({ data }) => setPinSet(data === true))
  }
  useEffect(refreshPin, [])

  // 備品の一覧が読み直されて、サーバーの状態に追いついたら上書きをやめる
  useEffect(() => {
    for (const it of slots) if (known.current[it.id] === it.status) delete known.current[it.id]
  }, [slots])

  const statusOf = (it: ShelfItem) => known.current[it.id] ?? it.status

  // ---- 証拠写真の候補（直近 12 秒）を 1 秒ごとに撮る ----
  useEffect(() => {
    frames.current = []
    if (!running || !armed) return
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    const timer = setInterval(() => {
      const v = videoRef.current
      if (!v || !ctx || !v.videoWidth || !v.videoHeight) return
      canvas.width = FRAME_W
      canvas.height = Math.round((FRAME_W * v.videoHeight) / v.videoWidth)
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height)
      // 撮影時刻を写真に写し込む
      const stamp = new Date().toLocaleString('ja-JP')
      ctx.fillStyle = 'rgba(0, 0, 0, 0.6)'
      ctx.fillRect(0, canvas.height - 22, 190, 22)
      ctx.fillStyle = '#fff'
      ctx.font = '14px sans-serif'
      ctx.fillText(stamp, 6, canvas.height - 6)
      const url = canvas.toDataURL('image/jpeg', 0.7)
      frames.current.push({ t: Date.now(), b64: url.slice(url.indexOf(',') + 1) })
      if (frames.current.length > FRAME_KEEP) frames.current.shift()
    }, FRAME_MS)
    return () => clearInterval(timer)
  }, [running, armed, videoRef])

  // ある時刻にいちばん近い写真
  function frameAt(t: number): string | null {
    let best: Frame | null = null
    for (const f of frames.current) if (!best || Math.abs(f.t - t) < Math.abs(best.t - t)) best = f
    return best?.b64 ?? null
  }

  async function report(it: ShelfItem, present: boolean, p: Presence, tr: Track, sinceOverride?: number) {
    pending.current.add(it.id)
    const since = sinceOverride ?? tr.absentSince ?? Date.now()
    // AI の判定は約 2 秒おくれるので、「直前」は 3 秒前、「瞬間」は 1 秒前の写真を使う
    const shots = present
      ? []
      : [frameAt(since - 3000), frameAt(since - 1000), frameAt(Date.now())].filter((x): x is string => x !== null)
    const { data, error } = await supabase.rpc('report_item_status', {
      p_item_id: it.id,
      p_present: present,
      p_confidence: present ? p.prob : 1 - p.prob,
      p_snapshots: shots,
    })
    pending.current.delete(it.id)
    if (error) {
      tr.lastFail = Date.now()
      if (error.code === '55000') setArmed(false) // サーバー側で OFF になっていた
      setMessage('サーバーへの報告に失敗しました：' + error.message)
      return
    }
    tr.lastFail = 0
    setMessage('')
    const r = data as ReportResult
    known.current[it.id] = r.status
    setTick((n) => n + 1)
    if (r.alarm) {
      log('alarm', it.id)
      setAlarmIds((ids) => (ids.includes(it.id) ? ids : [...ids, it.id]))
      setMuted(false)
    }
    if (present) {
      if (r.changed) log('recovered', it.id)
      setAlarmIds((ids) => ids.filter((x) => x !== it.id))
    }
  }

  const setMoved = (id: string, on: boolean) =>
    setMovedIds((ids) => (on ? (ids.includes(id) ? ids : [...ids, id]) : ids.filter((x) => x !== id)))

  // 枠の AI が「ない」と言ったとき、YOLO で画面全体を探す
  //   見つかった → 「場所違い」（盗難ではない）／見つからない → 盗難として報告
  async function checkWithYolo(it: ShelfItem, p: Presence, tr: Track, wasMoved: boolean) {
    if (!yolo) return
    pending.current.add(it.id)
    tr.lastYolo = Date.now()
    const dets = await yolo.detect()
    pending.current.delete(it.id)
    if (dets === null) return // YOLO がほかの処理中 → 次の判定でもう一度
    const mine = dets.filter((d) => yolo.nameOf(d.cls) === it.class_name)
    const atSlot = it.slot !== null && mine.some((d) => iou(d, it.slot!) >= 0.3)
    if (atSlot) {
      setMoved(it.id, false) // 定位置にある（枠の AI の見まちがい）→ 何もしない
      return
    }
    if (mine.length > 0) {
      log('moved', it.id)
      setMoved(it.id, true) // 別の場所にある → 場所違い（サイレンは鳴らさない）
      return
    }
    setMoved(it.id, false)
    // 場所違いだった物が画面から消えた → 「直前」の写真は今の 3 秒前を使う
    void report(it, false, p, tr, wasMoved ? Date.now() : undefined)
  }

  // ---- AI の判定（1 秒ごと）を見て、続いた時間で決める ----
  useEffect(() => {
    if (!running || !armed || busy) {
      tracks.current = {}
      if (movedIds.length > 0) setMovedIds([])
      return
    }
    const now = Date.now()
    for (const it of slots) {
      const p = presence[it.id]
      if (!p || p.present === null) continue // 判定中はタイマーを進めない
      const tr = (tracks.current[it.id] ??= { absentSince: null, presentSince: null, lastFail: 0, lastYolo: 0 })
      if (p.present) {
        if (tr.presentSince === null) {
          tr.presentSince = now
          log('present', it.id)
        }
        tr.absentSince = null
        if (movedIds.includes(it.id)) setMoved(it.id, false) // 定位置に戻った
      } else {
        if (tr.absentSince === null) {
          tr.absentSince = now
          log('absent', it.id)
        }
        tr.presentSince = null
      }
      if (pending.current.has(it.id) || now - tr.lastFail < RETRY_MS) continue
      const status = statusOf(it)
      if (!p.present && tr.absentSince !== null && now - tr.absentSince >= ABSENT_CONFIRM_MS && status === 'PRESENT') {
        const moved = movedIds.includes(it.id)
        if (yolo?.ready) {
          // YOLO で確かめる（2 回目からは 3 秒おき）
          if (now - tr.lastYolo >= MOVED_RECHECK_MS) void checkWithYolo(it, p, tr, moved)
        } else {
          if (moved) setMoved(it.id, false)
          void report(it, false, p, tr)
        }
      } else if (p.present && tr.presentSince !== null && now - tr.presentSince >= PRESENT_CONFIRM_MS && status !== 'PRESENT') {
        void report(it, true, p, tr)
      }
    }
    // presence が 1 秒ごとに変わるので、それに合わせて調べる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presence, running, armed, busy])

  // ---- サイレン ----
  const sounding = armed && alarmIds.length > 0 && !muted
  useEffect(() => {
    alarmRef.current = sounding
    if (sounding) {
      startSiren()
      navigator.vibrate?.([600, 300, 600, 300, 600])
    } else {
      stopSiren()
    }
  }, [sounding])
  useEffect(() => () => stopSiren(), [])

  // ON：そのまま。OFF：PIN が決まっていれば PIN が必要（まちがいが 5 回で 5 分ロック）
  async function toggle(next: boolean, pin?: string): Promise<boolean> {
    unlockAudio() // ボタンを押したこのタイミングで、音を出せるようにしておく
    if (next) {
      const { data, error } = await supabase.rpc('set_guard_mode', { p_armed: true })
      if (error) {
        setMessage('切り替えられませんでした：' + error.message)
        return false
      }
      setMessage('')
      setArmed(Boolean(data))
      return true
    }
    const { data, error } = await supabase.rpc('device_guard_off', { p_pin: pin ?? null })
    if (error) {
      setMessage('切り替えられませんでした：' + error.message)
      return false
    }
    const r = data as { ok: boolean; error?: string; left?: number; retry_after?: number; pin_set?: boolean }
    if (!r.ok) {
      setPinSet(true)
      setMessage(
        r.error === 'locked'
          ? `PIN を 5 回まちがえたので、${Math.ceil((r.retry_after ?? 300) / 60)} 分待ってください（管理者に通知しました）`
          : pin
            ? `PIN が違います（あと ${r.left ?? 0} 回）`
            : 'PIN を入れてください',
      )
      return false
    }
    setMessage('')
    setArmed(false)
    setAlarmIds([])
    if (r.pin_set !== undefined) setPinSet(r.pin_set)
    return true
  }

  function testSiren() {
    startSiren()
    setTimeout(() => {
      if (!alarmRef.current && sirenPlaying()) stopSiren()
    }, 2000)
  }

  const missing = slots.filter((it) => statusOf(it) === 'MISSING')
  const moved = slots.filter((it) => movedIds.includes(it.id) && statusOf(it) === 'PRESENT')

  return {
    ready: serverArmed !== null,
    armed,
    toggle,
    pinSet,
    refreshPin,
    alarmIds,
    sounding,
    mute: () => setMuted(true),
    statusOf,
    missing,
    moved,
    movedIds,
    message,
    testSiren,
    events,
  }
}

export type ItemGuard = ReturnType<typeof useItemGuard>

const STATUS_LABEL: Record<string, string> = {
  PRESENT: 'ある',
  MISSING: '持ち出し検知',
  OCCLUDED: '見えない',
  ALERT: '要確認',
}

// 画面いっぱいに赤く点滅するアラーム
export function AlarmOverlay({ g, slots }: { g: ItemGuard; slots: ShelfItem[] }) {
  if (!g.sounding) return null
  const names = g.alarmIds.map((id) => slots.find((s) => s.id === id)?.display_name ?? '備品')
  return (
    <div className="alarm-overlay" role="alert">
      <div className="alarm-box">
        <p className="alarm-title">
          <Icon name="siren" size={30} />
          盗難の可能性
        </p>
        <p className="alarm-items">「{names.join('」「')}」が定位置から消えました</p>
        <p className="small">写真 3 枚を付けて、管理画面に記録しました。</p>
        <button onClick={g.mute}>音を止める</button>
      </div>
    </div>
  )
}

// 映像のすぐ下に出す「持ち出し検知」の帯（音を止めたあとも、戻るまで出し続ける）
export function MissingBanner({ g }: { g: ItemGuard }) {
  if (g.missing.length === 0) return null
  return (
    <div className="alert" role="alert">
      <Icon name="siren" />
      持ち出し検知：{g.missing.map((it) => it.display_name).join('、')}（定位置に戻すと自動で解除）
    </div>
  )
}

// 「場所違い」の帯（盗難ではないので黄色）
export function MovedBanner({ g }: { g: ItemGuard }) {
  if (g.moved.length === 0) return null
  return (
    <div className="notice" role="status">
      <Icon name="alert" />
      場所違い：{g.moved.map((it) => it.display_name).join('、')}（棚の別の場所にあります。定位置に戻してください）
    </div>
  )
}

// 警備モードのパネル
export function GuardPanel({
  g,
  slots,
  hasModel,
  busy,
  cameraOn,
}: {
  g: ItemGuard
  slots: ShelfItem[]
  hasModel: boolean
  busy: boolean
  cameraOn: boolean
}) {
  const [askPin, setAskPin] = useState(false)
  const [pin, setPin] = useState('')
  const [sending, setSending] = useState(false)

  async function onMainButton() {
    if (g.armed && g.pinSet) {
      setAskPin(true) // PIN を聞いてから OFF にする
      return
    }
    setSending(true)
    const done = await g.toggle(!g.armed)
    setSending(false)
    if (!done && g.armed) setAskPin(true) // サーバーで PIN が必要と分かったとき
  }

  async function offWithPin(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setSending(true)
    const done = await g.toggle(false, pin)
    setSending(false)
    setPin('')
    if (done) setAskPin(false)
  }

  return (
    <section className="card stack">
      <h2>
        <Icon name="lock" />
        盗難アラーム（警備モード）
      </h2>
      <div className="row guard-row">
        <button
          className={g.armed ? 'danger' : ''}
          onClick={() => void onMainButton()}
          disabled={!g.ready || sending || (!g.armed && !hasModel) || (g.armed && askPin)}
        >
          <Icon name={g.armed ? 'unlock' : 'lock'} size={16} />
          {g.armed ? '警備モードを OFF にする' : '警備モードを ON にする'}
        </button>
        <span className={'badge ' + (g.armed ? 'present' : 'offline')}>{g.armed ? '警備中' : 'OFF'}</span>
      </div>
      {g.armed && askPin && (
        <form className="pin-row" onSubmit={(e) => void offWithPin(e)}>
          <input
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={8}
            size={8}
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/[^0-9０-９]/g, '').normalize('NFKC'))}
            placeholder="PIN"
            aria-label="PIN"
            autoFocus
          />
          <button type="submit" className="danger" disabled={sending || pin.length < 4}>
            OFF にする
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setAskPin(false)
              setPin('')
            }}
          >
            やめる
          </button>
        </form>
      )}
      <p className="muted small">
        ON の間、AI が「ない」と 4 秒続けて判定すると、写真 3 枚（直前・消えた瞬間・確定時）を付けてサーバーに記録し、サイレンを鳴らして LINE に知らせます。
        {g.pinSet ? ' OFF にするには PIN が必要です（管理者は管理画面からいつでも切り替えられます）。' : ' 管理画面で PIN を決めると、OFF にするとき PIN が必要になります。'}
      </p>
      {!hasModel && <p className="muted small">先に「AI 学習」でモデルを作ってください。</p>}
      {g.armed && !cameraOn && <p className="error small">カメラが止まっています。「監視スタート」を押してください。</p>}
      {g.armed && busy && <p className="small">撮影・学習中は判定を一時停止しています。</p>}

      {slots.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>備品</th>
              <th>サーバーの状態</th>
            </tr>
          </thead>
          <tbody>
            {slots.map((it) => {
              const s = g.statusOf(it)
              return (
                <tr key={it.id}>
                  <td>{it.display_name}</td>
                  <td>
                    <span className={'badge ' + s.toLowerCase()}>{STATUS_LABEL[s] ?? s}</span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      <button className="secondary" onClick={g.testSiren}>
        サイレンを試す（2 秒）
      </button>
      <p className="muted small">iPhone は音量を上げてください。鳴らないときはマナーモードを解除してください。</p>
      {g.message && <p className="error small">{g.message}</p>}
    </section>
  )
}
