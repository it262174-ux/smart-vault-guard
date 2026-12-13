import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { supabase } from '../lib/supabase'
import type { Detection, YoloMeta } from '../ml/yolo'
import type { YoloEngine } from '../ml/yoloRuntime'
import { iou } from '../ml/yoloData'
import type { Presence } from './ShelfModel'
import type { ShelfItem } from './ShelfSlots'
import { Icon } from './Icon'

const SCAN_MS = 4000 // 4 秒ごとに画面全体を探す（数・場所の表示用）
const AT_SLOT_IOU = 0.3 // 枠とこれ以上重なっていれば「定位置」
const ENABLED_KEY = 'svg.ai.advanced' // AI モード：標準（false・最初はこちら）／アドバンス（true）

export type YoloStatus = 'off' | 'loading' | 'ready' | 'error'

export type ModelFrom = 'mine' | 'builtin'

// 使うモデルの場所：Colab で学習した自分のモデル（Storage の models/<端末 ID>/）があればそれ、なければ最初から入っているモデル
async function modelSource(userId: string): Promise<{ json: string; onnx: string; from: ModelFrom }> {
  const base = `${userId}/svg-yolo`
  const [j, o] = await Promise.all([
    supabase.storage.from('models').createSignedUrl(base + '.json', 3600),
    supabase.storage.from('models').createSignedUrl(base + '.onnx', 3600),
  ])
  if (!j.error && !o.error && j.data?.signedUrl && o.data?.signedUrl) {
    return { json: j.data.signedUrl, onnx: o.data.signedUrl, from: 'mine' }
  }
  return { json: '/models/svg-yolo.json', onnx: '/models/svg-yolo.onnx', from: 'builtin' }
}

// YOLO（どこに置いても探す AI）を読み込んで、必要なときに動かす。アドバンスモードのときだけ
export function useYolo(videoRef: RefObject<HTMLVideoElement | null>, running: boolean, userId: string) {
  const engineRef = useRef<YoloEngine | null>(null)
  const loadingRef = useRef(false)
  const [status, setStatus] = useState<YoloStatus>('off')
  const [error, setError] = useState('')
  const [meta, setMeta] = useState<YoloMeta | null>(null)
  const [ms, setMs] = useState<number | null>(null)
  const [dets, setDets] = useState<Detection[]>([])
  const [scannedAt, setScannedAt] = useState<number | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [from, setFrom] = useState<ModelFrom | null>(null)
  const [enabled, setEnabledState] = useState(() => {
    try {
      return localStorage.getItem(ENABLED_KEY) === 'true'
    } catch {
      return false
    }
  })

  function setEnabled(v: boolean) {
    setEnabledState(v)
    try {
      localStorage.setItem(ENABLED_KEY, String(v))
    } catch {
      // 保存できなくても動く
    }
  }

  // カメラを開いたら 1 回だけ読み込む（モデル約 10MB）
  useEffect(() => {
    if (!running || !enabled || engineRef.current || loadingRef.current) return
    loadingRef.current = true
    setStatus('loading')
    setError('')
    Promise.all([import('../ml/yoloRuntime'), modelSource(userId)])
      .then(([m, src]) => {
        setFrom(src.from)
        return m.loadYolo(src)
      })
      .then((engine) => {
        engineRef.current = engine
        setMeta(engine.meta)
        setStatus('ready')
      })
      .catch((e: unknown) => {
        setStatus('error')
        setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        loadingRef.current = false
      })
  }, [running, enabled, attempt, userId])

  const ready = status === 'ready' && enabled && running

  // 今の絵で 1 回探す（前の処理中なら null）
  const detect = useCallback(async (): Promise<Detection[] | null> => {
    const engine = engineRef.current
    const video = videoRef.current
    if (!engine || !video || !enabled) return null
    try {
      const r = await engine.detect(video)
      if (!r) return null
      setDets(r.dets)
      setMs(Math.round(r.ms))
      setScannedAt(Date.now())
      return r.dets
    } catch (e) {
      setStatus('error')
      setError(e instanceof Error ? e.message : String(e))
      return null
    }
  }, [enabled, videoRef])

  // 定期的に画面全体を探す
  useEffect(() => {
    if (!ready) {
      setDets([])
      return
    }
    void detect()
    const timer = setInterval(() => void detect(), SCAN_MS)
    return () => clearInterval(timer)
  }, [ready, detect])

  const nameOf = (cls: number) => meta?.names[cls] ?? String(cls)

  return {
    status,
    error,
    meta,
    ms,
    dets,
    scannedAt,
    enabled,
    setEnabled,
    ready,
    detect,
    nameOf,
    from,
    retry: () => {
      setStatus('off')
      setAttempt((n) => n + 1)
    },
    // Colab で新しいモデルができたら、読み込み直す
    reload: () => {
      engineRef.current = null
      setMeta(null)
      setDets([])
      setStatus('off')
      setAttempt((n) => n + 1)
    },
  }
}

export type Yolo = ReturnType<typeof useYolo>

// ある備品（class_name）について、YOLO が見つけた場所
export function whereIs(y: Yolo, it: ShelfItem): { count: number; atSlot: boolean; elsewhere: Detection | null } {
  const mine = y.dets.filter((d) => y.nameOf(d.cls) === it.class_name)
  const atSlot = it.slot ? mine.some((d) => iou(d, it.slot!) >= AT_SLOT_IOU) : false
  const elsewhere = it.slot ? (mine.filter((d) => iou(d, it.slot!) < AT_SLOT_IOU).sort((a, b) => b.score - a.score)[0] ?? null) : null
  return { count: mine.length, atSlot, elsewhere }
}

// YOLO が見つけた箱（水色の点線）。場所違いの備品は黄色
export function YoloOverlay({ y, slots, movedIds }: { y: Yolo; slots: ShelfItem[]; movedIds: string[] }) {
  if (!y.ready || y.dets.length === 0) return null
  const display = (cls: number) => {
    const name = y.nameOf(cls)
    return slots.find((s) => s.class_name === name)?.display_name ?? y.meta?.display_names?.[name] ?? name
  }
  const movedNames = new Set(slots.filter((s) => movedIds.includes(s.id)).map((s) => s.class_name))
  // 定位置（自分の枠）にある物は枠の表示と重なるので、YOLO の箱は描かない
  const shown = y.dets.filter((d) => {
    const it = slots.find((s) => s.class_name === y.nameOf(d.cls))
    return !it?.slot || iou(d, it.slot) < AT_SLOT_IOU
  })
  if (shown.length === 0) return null
  return (
    <div className="yolo-overlay">
      {shown.map((d, i) => {
        const moved = movedNames.has(y.nameOf(d.cls))
        return (
          <div
            key={i}
            className={'yolo-box' + (moved ? ' moved' : '') + (d.y < 0.08 ? ' label-inside' : '')}
            style={{ left: `${d.x * 100}%`, top: `${d.y * 100}%`, width: `${d.w * 100}%`, height: `${d.h * 100}%` }}
          >
            <span>
              {moved ? '場所違い：' : ''}
              {display(d.cls)} {Math.round(d.score * 100)}%
            </span>
          </div>
        )
      })}
    </div>
  )
}

// AI モードを選ぶ（標準 ／ アドバンス）
export function AiModePanel({ y }: { y: Yolo }) {
  return (
    <section className="card stack">
      <h2>
        <Icon name="cpu" />
        AI モード
      </h2>
      <div className="mode-pick" role="radiogroup" aria-label="AI モード">
        <label className={!y.enabled ? 'on' : ''}>
          <b>
            <input type="radio" name="ai-mode" checked={!y.enabled} onChange={() => y.setEnabled(false)} />
            標準（おすすめ）
          </b>
          <span className="small muted">枠ごとの小さな AI。このスマホだけで 1 分ほどで学習できます。家や部室で気軽に使うならこれ。</span>
        </label>
        <label className={y.enabled ? 'on' : ''}>
          <b>
            <input type="radio" name="ai-mode" checked={y.enabled} onChange={() => y.setEnabled(true)} />
            アドバンス
          </b>
          <span className="small muted">
            標準に加えて YOLO が画面全体を探します。「場所違い」「すり替え」も分かり、まちがったアラームが減ります。学習は PC の Colab が自動でします（見張るのはこのスマホ）。
          </span>
        </label>
      </div>
      {y.enabled && <p className="small" style={{ margin: 0 }}>アドバンスの学習は「アドバンス」タブで（データを作る → Colab で自動学習 → 読み込む）。</p>}
    </section>
  )
}

// YOLO のパネル（数・場所・すり替えの疑い）
export function YoloPanel({
  y,
  slots,
  presence,
  movedIds,
}: {
  y: Yolo
  slots: ShelfItem[]
  presence: Record<string, Presence>
  movedIds: string[]
}) {
  const label: Record<YoloStatus, string> = { off: '止まっています', loading: '読み込み中…', ready: '準備 OK', error: '使えません' }
  return (
    <section className="card stack">
      <h2>
        <Icon name="crosshair" />
        アドバンス AI（YOLO）
      </h2>
      <div className="row guard-row">
        <span className={'badge ' + (!y.enabled ? '' : y.status === 'ready' ? 'online' : y.status === 'error' ? 'offline' : 'borrowed')}>
          {y.enabled ? label[y.status] : '使っていません（標準モード）'}
        </span>
        {y.enabled && y.from && <span className="small muted">{y.from === 'mine' ? 'Colab で学習した自分のモデル' : '最初から入っているモデル（デモ用）'}</span>}
      </div>
      {!y.enabled ? (
        <p className="muted small" style={{ margin: 0 }}>
          「AI 学習」タブの「AI モード」でアドバンスを選ぶと使えます。下の準備（データ作り・学習）は、標準モードのままでもできます。
        </p>
      ) : (
        <p className="muted small" style={{ margin: 0 }}>
          枠の AI が「ない」と判定したとき、YOLO が画面全体を探します。別の場所で見つかれば「場所違い」として、サイレンは鳴らしません。最初の読み込みで約 20MB の通信があります。
        </p>
      )}
      {y.status === 'error' && y.enabled && (
        <>
          <p className="error small">YOLO が使えません：{y.error}（枠の AI だけで見張りを続けます）</p>
          <button className="secondary" onClick={y.retry}>
            もう一度読み込む
          </button>
        </>
      )}
      {y.ready && y.meta && (
        <p className="small">
          モデル {y.meta.model ?? 'YOLO'}・mAP50 {y.meta.map50 ?? '—'}・1 回 {y.ms ?? '—'} ms
          {y.scannedAt ? `・${new Date(y.scannedAt).toLocaleTimeString('ja-JP')} に確認` : ''}
        </p>
      )}
      {y.ready && slots.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>備品</th>
              <th>数</th>
              <th>場所</th>
            </tr>
          </thead>
          <tbody>
            {slots.map((it) => {
              const w = whereIs(y, it)
              const slotSays = presence[it.id]?.present
              // 枠の AI は「ある」なのに、YOLO は定位置にその備品を見つけられない → すり替えの疑い
              const swapped = slotSays === true && !w.atSlot && y.dets.some((d) => it.slot && iou(d, it.slot) >= AT_SLOT_IOU)
              return (
                <tr key={it.id}>
                  <td>{it.display_name}</td>
                  <td>{w.count}</td>
                  <td>
                    {movedIds.includes(it.id) ? (
                      <span className="badge borrowed">場所違い</span>
                    ) : swapped ? (
                      <span className="badge borrowed">すり替え？</span>
                    ) : w.atSlot ? (
                      <span className="badge present">定位置</span>
                    ) : w.elsewhere ? (
                      <span className="badge online">別の場所</span>
                    ) : (
                      <span className="muted small">見つからない</span>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </section>
  )
}
