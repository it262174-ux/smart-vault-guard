import { useEffect, useRef, useState, type RefObject } from 'react'
import { SIZE, createWork, fromJSON, predict, type EpochStats, type Net, type NetJSON } from '../ml/cnn'
import { cropSlot } from '../ml/crop'
import type { TrainMessage, TrainRequest } from '../ml/train.worker'
import type { ShelfItem } from './ShelfSlots'
import { Icon } from './Icon'

// ---- 設定 ----
const CAPTURE_FRAMES = 20 // 「撮る」1 回で集める枚数（枠ごと）
const CAPTURE_GAP_MS = 150 // 20 枚 × 0.15 秒 = 約 3 秒
const CAPTURE_JITTER = 0.05 // 枠を最大 5% ずらして撮る
const MAX_SAMPLES = 1200 // メモリを使いすぎないように（1 枚 12KB）
const MIN_EACH = 20 // 「ある」「ない」それぞれ最低この枚数
const LIVE_MS = 1000 // ライブ判定の間隔
const SMOOTH = 3 // 直近 3 回の平均で判定（ちらつき防止）
const ON = 0.6 // これ以上で「ある」
const OFF = 0.4 // これ以下で「ない」（間はひとつ前の判定のまま）

export type Presence = { prob: number; present: boolean | null }

// 表示用：「ある 97%」「ない 95%」のように、今の判定の自信の強さを出す
export function presenceText(p: Presence): string {
  if (p.present === null) return '判定中'
  return p.present ? `ある ${Math.round(p.prob * 100)}%` : `ない ${Math.round((1 - p.prob) * 100)}%`
}

type SavedModel = {
  model: NetJSON
  valAcc: number
  trainedAt: string
  samples: number
  params: number
  ms: number
}

type Sample = { x: Float32Array; y: 0 | 1 }

const storeKey = (deviceId: string) => `svg.slotModel.v1.${deviceId}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
export const pct = (v: number) => `${(v * 100).toFixed(1)}%`

function loadModel(deviceId: string): SavedModel | null {
  try {
    const raw = localStorage.getItem(storeKey(deviceId))
    if (!raw) return null
    const saved = JSON.parse(raw) as SavedModel
    fromJSON(saved.model) // 壊れていないか確かめる
    return saved
  } catch {
    return null
  }
}

// 棚スマホの中だけで「ある／ない」を学習・判定する
export function useShelfModel(
  deviceId: string,
  videoRef: RefObject<HTMLVideoElement | null>,
  slots: ShelfItem[],
  running: boolean,
) {
  const samples = useRef<Sample[]>([])
  const slotsRef = useRef(slots)
  const workerRef = useRef<Worker | null>(null)
  const [counts, setCounts] = useState({ pos: 0, neg: 0 })
  const [here, setHere] = useState<Record<string, boolean>>({})
  const [capturing, setCapturing] = useState(0)
  const [training, setTraining] = useState(false)
  const [history, setHistory] = useState<EpochStats[]>([])
  const [saved, setSaved] = useState<SavedModel | null>(() => loadModel(deviceId))
  const [presence, setPresence] = useState<Record<string, Presence>>({})
  const [message, setMessage] = useState('')

  useEffect(() => {
    slotsRef.current = slots
  }, [slots])

  // 画面を離れたら学習を止める
  useEffect(() => () => workerRef.current?.terminate(), [])

  const isHere = (itemId: string) => here[itemId] ?? true
  const setItemHere = (itemId: string, value: boolean) => setHere((h) => ({ ...h, [itemId]: value }))

  function recount() {
    let pos = 0
    for (const s of samples.current) pos += s.y
    setCounts({ pos, neg: samples.current.length - pos })
  }

  // ① 今の状態（ある／ない）で、枠の中を約 3 秒ぶん撮る
  async function capture() {
    const video = videoRef.current
    if (!video || !running || capturing > 0 || training) return
    const targets = slots.filter((it) => it.slot !== null)
    if (targets.length === 0) return
    const label = Object.fromEntries(targets.map((it) => [it.id, isHere(it.id) ? 1 : 0])) as Record<string, 0 | 1>
    setMessage('')
    for (let f = 0; f < CAPTURE_FRAMES; f++) {
      setCapturing(CAPTURE_FRAMES - f)
      for (const it of targets) {
        const x = cropSlot(video, it.slot!, CAPTURE_JITTER)
        if (x) samples.current.push({ x, y: label[it.id] ?? 1 })
      }
      await sleep(CAPTURE_GAP_MS)
    }
    if (samples.current.length > MAX_SAMPLES) samples.current.splice(0, samples.current.length - MAX_SAMPLES)
    setCapturing(0)
    recount()
  }

  // ② 学習（Web Worker の中で）
  function startTraining() {
    const list = samples.current
    if (counts.pos < MIN_EACH || counts.neg < MIN_EACH || training) return
    const len = 3 * SIZE * SIZE
    const xs = new Float32Array(list.length * len)
    const ys = new Uint8Array(list.length)
    list.forEach((s, i) => {
      xs.set(s.x, i * len)
      ys[i] = s.y
    })

    const worker = new Worker(new URL('../ml/train.worker.ts', import.meta.url), { type: 'module' })
    workerRef.current = worker
    setTraining(true)
    setHistory([])
    setMessage('')

    const finish = () => {
      worker.terminate()
      workerRef.current = null
      setTraining(false)
    }
    worker.onmessage = (e: MessageEvent<TrainMessage>) => {
      const m = e.data
      if (m.type === 'progress') {
        setHistory((h) => [...h, m.stats])
        return
      }
      finish()
      if (m.type === 'error') {
        setMessage('学習エラー：' + m.message)
        return
      }
      const next: SavedModel = {
        model: m.model,
        valAcc: m.best.valAcc,
        trainedAt: new Date().toISOString(),
        samples: list.length,
        params: m.params,
        ms: m.ms,
      }
      try {
        localStorage.setItem(storeKey(deviceId), JSON.stringify(next))
      } catch {
        setMessage('モデルを端末に保存できませんでした（このページを開いている間は使えます）')
      }
      setSaved(next)
      setMessage(`学習が終わりました。検証精度 ${pct(m.best.valAcc)}（${m.best.epoch} 回目の学習結果を採用）`)
    }
    worker.onerror = (e) => {
      finish()
      setMessage('学習エラー：' + e.message)
    }
    const req: TrainRequest = { xs, ys, seed: (Date.now() % 100000) + 1 }
    worker.postMessage(req, [xs.buffer, ys.buffer])
  }

  function clearSamples() {
    samples.current = []
    recount()
  }

  function deleteModel() {
    try {
      localStorage.removeItem(storeKey(deviceId))
    } catch {
      // 何もしない
    }
    setSaved(null)
    setPresence({})
  }

  // ③ ライブ判定：1 秒ごとに、各枠に備品が「ある」確率を出す
  useEffect(() => {
    if (!running || !saved) {
      setPresence({})
      return
    }
    let net: Net
    try {
      net = fromJSON(saved.model)
    } catch {
      setMessage('保存されたモデルが壊れています。もう一度学習してください')
      return
    }
    const wk = createWork(net)
    const recent: Record<string, number[]> = {}
    const state: Record<string, boolean | null> = {}

    const timer = setInterval(() => {
      const video = videoRef.current
      if (!video) return
      const next: Record<string, Presence> = {}
      for (const it of slotsRef.current) {
        if (!it.slot) continue
        const x = cropSlot(video, it.slot)
        if (!x) continue
        const list = (recent[it.id] ??= [])
        list.push(predict(net, x, wk))
        if (list.length > SMOOTH) list.shift()
        const avg = list.reduce((a, b) => a + b, 0) / list.length
        const prev = state[it.id] ?? null
        const now = avg >= ON ? true : avg <= OFF ? false : prev
        state[it.id] = now
        next[it.id] = { prob: avg, present: now }
      }
      setPresence(next)
    }, LIVE_MS)
    return () => clearInterval(timer)
  }, [running, saved, videoRef])

  return {
    counts,
    isHere,
    setItemHere,
    capturing,
    training,
    history,
    saved,
    presence,
    message,
    capture,
    startTraining,
    clearSamples,
    deleteModel,
  }
}

export type ShelfModel = ReturnType<typeof useShelfModel>

// 判定のバッジ
export function PresenceBadge({ p }: { p: Presence | undefined }) {
  if (!p) return <span className="muted small">—</span>
  const cls = p.present === null ? 'occluded' : p.present ? 'present' : 'missing'
  return <span className={'badge ' + cls}>{presenceText(p)}</span>
}

// 学習曲線（損失と検証精度）
function LearningChart({ history }: { history: EpochStats[] }) {
  const W = 300
  const H = 120
  const P = 8
  const last = history[history.length - 1]
  if (!last) return null
  const epochs = last.epochs
  const maxLoss = Math.max(0.1, ...history.map((h) => h.loss))
  const px = (e: number) => P + ((e - 1) / Math.max(1, epochs - 1)) * (W - 2 * P)
  const py = (v: number) => H - P - v * (H - 2 * P)
  const loss = history.map((h) => `${px(h.epoch).toFixed(1)},${py(h.loss / maxLoss).toFixed(1)}`).join(' ')
  const acc = history.map((h) => `${px(h.epoch).toFixed(1)},${py(h.valAcc).toFixed(1)}`).join(' ')
  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="学習曲線">
        <line x1={P} x2={W - P} y1={py(1)} y2={py(1)} className="grid" />
        <line x1={P} x2={W - P} y1={py(0)} y2={py(0)} className="grid" />
        <polyline points={loss} className="loss" />
        <polyline points={acc} className="acc" />
      </svg>
      <figcaption className="small">
        <span className="key loss">損失 {last.loss.toFixed(3)}</span>
        <span className="key acc">検証精度 {pct(last.valAcc)}</span>
        <span className="muted">
          {last.epoch} / {epochs} 回目
        </span>
      </figcaption>
    </figure>
  )
}

// 学習パネル
export function ModelPanel({
  m,
  slots,
  cameraOn,
  locked = false,
}: {
  m: ShelfModel
  slots: ShelfItem[]
  cameraOn: boolean
  locked?: boolean // 警備モード中は撮影・学習しない（備品をどけるとアラームになるため）
}) {
  const enough = m.counts.pos >= MIN_EACH && m.counts.neg >= MIN_EACH
  const epoch = m.history[m.history.length - 1]
  return (
    <section className="card stack">
      <h2>
        <Icon name="cpu" />
        AI 学習（ある／ない判定）
      </h2>
      <p className="muted small">
        自作の小さな CNN（ライブラリなし）を、このスマホの中だけで学習します。撮った画像はサーバーに送りません。
      </p>

      {locked && <p className="small warn">警備モード中は撮影・学習できません。下の「警備モードを OFF にする」を押してください。</p>}

      <h3>① 今の状態を選んで撮る</h3>
      {slots.length === 0 ? (
        <p className="muted small">先に「棚の枠」で備品を囲んでください。</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>備品</th>
              <th>今の状態</th>
              <th>AI の判定</th>
            </tr>
          </thead>
          <tbody>
            {slots.map((it) => (
              <tr key={it.id}>
                <td>{it.display_name}</td>
                <td>
                  <div className="toggle">
                    <button className={m.isHere(it.id) ? 'on' : ''} onClick={() => m.setItemHere(it.id, true)}>
                      ある
                    </button>
                    <button className={m.isHere(it.id) ? '' : 'on'} onClick={() => m.setItemHere(it.id, false)}>
                      ない
                    </button>
                  </div>
                </td>
                <td>
                  <PresenceBadge p={m.presence[it.id]} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <button onClick={() => void m.capture()} disabled={locked || !cameraOn || m.capturing > 0 || m.training || slots.length === 0}>
        {m.capturing > 0 ? `撮影中… あと ${m.capturing}` : 'この状態を撮る（約 3 秒）'}
      </button>
      <p className="small">
        集めた画像：ある <b>{m.counts.pos}</b> 枚 ／ ない <b>{m.counts.neg}</b> 枚
      </p>
      <p className="muted small">
        コツ：全部「ある」で撮る → 備品をどけて「ない」にして撮る → 照明や置き方を少し変えて、もう一度ずつ撮ると強くなります。
      </p>

      <h3>② 学習する</h3>
      <button onClick={m.startTraining} disabled={locked || !enough || m.training}>
        {m.training ? `学習中… ${epoch ? `${epoch.epoch} / ${epoch.epochs}` : ''}` : '学習する'}
      </button>
      {!enough && <p className="muted small">「ある」「ない」それぞれ {MIN_EACH} 枚以上必要です。</p>}
      {m.history.length > 0 && <LearningChart history={m.history} />}

      <h3>③ 今のモデル</h3>
      {m.saved ? (
        <div className="stats">
          <div>
            <span>検証精度</span>
            <b className="ok">{pct(m.saved.valAcc)}</b>
          </div>
          <div>
            <span>学習時間</span>
            <b>{(m.saved.ms / 1000).toFixed(1)} 秒</b>
          </div>
          <div>
            <span>パラメータ数</span>
            <b>{m.saved.params.toLocaleString()}</b>
          </div>
          <div>
            <span>学習した画像</span>
            <b>{m.saved.samples} 枚</b>
          </div>
        </div>
      ) : (
        <p className="muted small">まだ学習していません。</p>
      )}
      <div className="row">
        <button className="secondary" onClick={m.clearSamples} disabled={m.training || m.capturing > 0}>
          集めた画像を消す
        </button>
        {m.saved && (
          <button className="secondary" onClick={m.deleteModel} disabled={locked || m.training}>
            モデルを消す
          </button>
        )}
      </div>
      {m.message && <p className="muted">{m.message}</p>}
    </section>
  )
}
