import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { SlotDrawBar, SlotOverlay, SlotPanel, useShelfSlots } from '../components/ShelfSlots'
import { ModelPanel, useShelfModel } from '../components/ShelfModel'
import { AlarmOverlay, GuardPanel, MissingBanner, MovedBanner, useItemGuard } from '../components/ShelfGuard'
import { EvalPanel } from '../components/EvalPanel'
import { AiModePanel, YoloOverlay, YoloPanel, useYolo } from '../components/ShelfYolo'
import { unlockAudio } from '../lib/siren'
import { YoloDataPanel, useYoloData } from '../components/YoloDataPanel'
import { useTrainJob } from '../components/TrainJob'
import { Icon, type IconName } from '../components/Icon'

// 見張りスマホの下のタブ（カメラはいつも上に出したまま、下の設定だけを切りかえる）
type Tab = 'guard' | 'slots' | 'ai' | 'yolo' | 'eval'
const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: 'guard', label: '警備', icon: 'lock' },
  { id: 'slots', label: '枠', icon: 'frame' },
  { id: 'ai', label: 'AI 学習', icon: 'cpu' },
  { id: 'yolo', label: 'アドバンス', icon: 'crosshair' },
  { id: 'eval', label: '評価', icon: 'flask' },
]
const DEVICE_RELOAD_MS = 30_000 // Realtime が切れていても、30 秒ごとに警備の ON/OFF を読み直す

type DeviceRow = { name: string; kind: string; armed: boolean }

// ---- 見張りの設定 ----
const CHECK_MS = 500 // カメラ映像を調べる間隔
const HEARTBEAT_MS = 10_000 // サーバーに「生きている」と知らせる間隔
const DARK = 18 // 平均の明るさがこれ未満 → レンズが隠された
const BRIGHT = 245 // これより上 → 強いライトで目つぶし
const BAD_CHECKS = 3 // 連続 3 回（1.5 秒）で異常と判定
const FROZEN_MS = 5_000 // 映像が 5 秒進まなければ異常
const W = 64 // 縮小して調べる（速くて電池にやさしい）
const H = 48

type Watch = {
  prev: Uint8ClampedArray | null
  dark: number
  bright: number
  lastTime: number
  lastAdvance: number
  brightness: number
  diff: number
  problem: string | null
}

const freshWatch = (): Watch => ({
  prev: null,
  dark: 0,
  bright: 0,
  lastTime: -1,
  lastAdvance: performance.now(),
  brightness: 0,
  diff: 0,
  problem: null,
})

export default function DeviceHome({ userId }: { userId: string }) {
  const [tab, setTab] = useState<Tab>('guard')
  const [device, setDevice] = useState<DeviceRow | null>(null)
  const [running, setRunning] = useState(false)
  const [brightness, setBrightness] = useState<number | null>(null)
  const [frameDiff, setFrameDiff] = useState<number | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [lastSent, setLastSent] = useState('')
  const [message, setMessage] = useState('')
  const [aspect, setAspect] = useState(4 / 3) // 映像の横÷縦（枠の位置を正しく重ねるため）
  const shelf = useShelfSlots(userId)

  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const wakeRef = useRef<WakeLockSentinel | null>(null)
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null)
  const watchRef = useRef<Watch>(freshWatch())
  const model = useShelfModel(userId, videoRef, shelf.mine, running)
  const yolo = useYoloData(videoRef, shelf.mine, running)
  const finder = useYolo(videoRef, running && device?.kind === 'SHELF', userId)
  const train = useTrainJob(userId)
  const busy = model.capturing > 0 || model.training || yolo.capturing !== '' || yolo.progress !== null
  const guard = useItemGuard({
    videoRef,
    slots: shelf.mine,
    presence: model.presence,
    running,
    busy,
    serverArmed: device ? device.armed : null,
    yolo: finder,
  })

  // 自分の端末情報を読む（RLS により自分の行しか見えない）
  const loadDevice = useCallback(async () => {
    const { data, error } = await supabase.from('devices').select('name, kind, armed').eq('id', userId).maybeSingle()
    if (error) setMessage('エラー：' + error.message)
    else if (!data) setMessage('この端末は登録されていません。管理画面で「見張りスマホを追加」してください')
    else setDevice(data as DeviceRow)
  }, [userId])

  useEffect(() => {
    void loadDevice()
    const timer = setInterval(() => void loadDevice(), DEVICE_RELOAD_MS)
    return () => clearInterval(timer)
  }, [loadDevice])

  // 管理者が遠くから警備を ON/OFF したら、すぐに反映する（Supabase Realtime・自分の行だけ）
  useEffect(() => {
    const channel = supabase
      .channel('my-device-' + userId)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'devices', filter: `id=eq.${userId}` },
        (payload) => {
          const n = payload.new as Partial<DeviceRow>
          setDevice((d) => (d ? { ...d, armed: typeof n.armed === 'boolean' ? n.armed : d.armed, name: n.name ?? d.name } : d))
        },
      )
      .subscribe()
    return () => {
      void supabase.removeChannel(channel)
    }
  }, [userId])

  // heartbeat：時刻はサーバーが決める。異常があれば p_sabotage = true
  const sendHeartbeat = useCallback(async () => {
    const w = watchRef.current
    const { data, error } = await supabase.rpc('device_heartbeat', {
      p_brightness: Math.round(w.brightness),
      p_frame_diff: Number(w.diff.toFixed(2)),
      p_sabotage: w.problem !== null,
      p_reason: w.problem, // LINE / Discord の通知に出る（例：レンズが隠されたか、真っ暗です）
    })
    if (error) {
      setMessage('heartbeat エラー：' + error.message)
    } else {
      setLastSent(new Date(data as string).toLocaleTimeString('ja-JP'))
      setMessage('')
    }
  }, [])

  // カメラ映像を 1 枚縮小して「明るさ」と「前の画像との差」を計算する
  const check = useCallback(() => {
    const video = videoRef.current
    const w = watchRef.current
    if (!video || video.readyState < 2) return

    if (!ctxRef.current) {
      const canvas = document.createElement('canvas')
      canvas.width = W
      canvas.height = H
      ctxRef.current = canvas.getContext('2d', { willReadFrequently: true })
    }
    const ctx = ctxRef.current
    if (!ctx) return

    ctx.drawImage(video, 0, 0, W, H)
    const px = ctx.getImageData(0, 0, W, H).data
    const gray = new Uint8ClampedArray(W * H)
    let sum = 0
    for (let i = 0, j = 0; i < px.length; i += 4, j++) {
      const y = ((px[i] ?? 0) * 299 + (px[i + 1] ?? 0) * 587 + (px[i + 2] ?? 0) * 114) / 1000
      gray[j] = y
      sum += y
    }
    const avg = sum / gray.length

    let diff = 0
    if (w.prev) {
      for (let j = 0; j < gray.length; j++) diff += Math.abs((gray[j] ?? 0) - (w.prev[j] ?? 0))
      diff /= gray.length
    }
    w.prev = gray
    w.brightness = avg
    w.diff = diff
    w.dark = avg < DARK ? w.dark + 1 : 0
    w.bright = avg > BRIGHT ? w.bright + 1 : 0

    const now = performance.now()
    if (video.currentTime !== w.lastTime) {
      w.lastTime = video.currentTime
      w.lastAdvance = now
    }
    const track = streamRef.current?.getVideoTracks()[0]

    let reason: string | null = null
    if (!track || track.readyState === 'ended') reason = 'カメラが切断されました'
    else if (w.dark >= BAD_CHECKS) reason = 'レンズが隠されたか、真っ暗です'
    else if (w.bright >= BAD_CHECKS) reason = '強い光でカメラが見えません'
    else if (now - w.lastAdvance > FROZEN_MS) reason = '映像が止まっています'

    // 状態が変わったら 10 秒を待たずにすぐサーバーへ知らせる
    if (reason !== w.problem) {
      w.problem = reason
      setProblem(reason)
      void sendHeartbeat()
    }
    setBrightness(Math.round(avg))
    setFrameDiff(Number(diff.toFixed(1)))
  }, [sendHeartbeat])

  // 監視中だけタイマーを動かす
  useEffect(() => {
    if (!running) return
    void sendHeartbeat()
    const checkTimer = setInterval(check, CHECK_MS)
    const beatTimer = setInterval(() => void sendHeartbeat(), HEARTBEAT_MS)

    // 画面がもう一度見えたら、画面が消えないロックを取り直す
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        navigator.wakeLock
          ?.request('screen')
          .then((lock) => {
            wakeRef.current = lock
          })
          .catch(() => undefined)
      }
    }
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      clearInterval(checkTimer)
      clearInterval(beatTimer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [running, check, sendHeartbeat])

  // 画面を離れるときはカメラを必ず止める
  useEffect(() => {
    return () => {
      streamRef.current?.getTracks().forEach((t) => t.stop())
      wakeRef.current?.release().catch(() => undefined)
    }
  }, [])

  async function start() {
    setMessage('')
    unlockAudio() // ボタンを押したこのときに、サイレンを鳴らせるようにしておく
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        // 後ろのカメラで棚を写す
        video: { facingMode: 'environment', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      })
      streamRef.current = stream
      const video = videoRef.current
      if (!video) return
      video.srcObject = stream
      await video.play()
      try {
        wakeRef.current = await navigator.wakeLock.request('screen')
      } catch {
        // 画面ロックに対応していない端末は無視する
      }
      watchRef.current = freshWatch()
      setProblem(null)
      setRunning(true)
    } catch (e) {
      setMessage('カメラを開けませんでした：' + (e instanceof Error ? e.message : String(e)))
    }
  }

  function stop() {
    setRunning(false)
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    wakeRef.current?.release().catch(() => undefined)
    wakeRef.current = null
    watchRef.current = freshWatch()
    setProblem(null)
  }

  const statusLabel = !running ? '停止中' : problem ? 'SABOTAGE' : '正常'
  const isShelf = device?.kind === 'SHELF'
  // 顔認証の「入口スマホ」はなくなった（古いアカウントで開いたときだけ案内を出す）
  const isOldEntrance = device?.kind === 'ENTRANCE'

  if (isOldEntrance) {
    return (
      <main className="page narrow">
        <section className="card stack">
          <h2>
            <Icon name="alert" />
            この端末は使えなくなりました
          </h2>
          <p>
            「{device?.name}」は顔認証の入口用として登録されています。顔認証の機能はなくなりました。
          </p>
          <p className="small">
            ログアウトしてから、管理画面の「端末と警備」→「見張りスマホを追加」で出る 6 桁のコードを入れると、見張りスマホとして使えます。
          </p>
        </section>
      </main>
    )
  }

  return (
    <main className="page narrow">
      <div className="dev-head">
        <span className="logo">
          <Icon name="camera" size={24} />
        </span>
        <div>
          <p className="eyebrow">WATCH NODE</p>
          <h1>{device?.name ?? '見張りスマホ'}</h1>
          <p className="muted small">{device ? `見張りスマホ${guard.armed ? '・警備中' : ''}` : '読み込み中…'}</p>
        </div>
      </div>

      <section className="card stack">
        <div className="camera-wrap" style={{ aspectRatio: String(aspect) }}>
          <video
            ref={videoRef}
            muted
            playsInline
            onLoadedMetadata={(e) => {
              const v = e.currentTarget
              if (v.videoWidth && v.videoHeight) setAspect(v.videoWidth / v.videoHeight)
            }}
          />
          {isShelf && <YoloOverlay y={finder} slots={shelf.mine} movedIds={guard.movedIds} />}
          {isShelf && <SlotOverlay shelf={shelf} presence={model.presence} />}
          <div className="hud">
            {running ? (
              <span className="hud-live">
                <i className={'led' + (problem ? ' bad' : '')} />
                {problem ? 'ALERT' : 'LIVE'}
              </span>
            ) : (
              <span className="hud-idle">
                <Icon name="camera" size={14} />
                CAMERA OFF
              </span>
            )}
          </div>
        </div>
        {isShelf && <SlotDrawBar shelf={shelf} />}
        {isShelf && <MissingBanner g={guard} />}
        {isShelf && <MovedBanner g={guard} />}

        {!running ? (
          <button onClick={start} disabled={!isShelf}>
            <Icon name="power" />
            監視スタート
          </button>
        ) : (
          <button className="secondary" onClick={stop}>
            <Icon name="power" />
            停止
          </button>
        )}
        {running && isShelf && guard.armed && (
          <p className="small warn" style={{ margin: 0 }}>
            警備中にカメラを止めると、約 1 分後に「応答なし」として記録・通知されます。止めるときは先に警備を OFF にしてください。
          </p>
        )}
        {isShelf && guard.armed && !model.saved && (
          <p className="small warn" style={{ margin: 0 }}>
            警備中ですが、まだ AI を学習していません。「AI 学習」タブで学習してください。
          </p>
        )}

        <div className="stats">
          <div>
            <span>状態</span>
            <b className={problem ? 'error' : running ? 'ok' : ''}>{statusLabel}</b>
          </div>
          <div>
            <span>明るさ</span>
            <b>{brightness ?? '—'}</b>
          </div>
          <div>
            <span>変化量</span>
            <b>{frameDiff ?? '—'}</b>
          </div>
          <div>
            <span>最終送信</span>
            <b>{lastSent || '—'}</b>
          </div>
        </div>

        {problem && (
          <p className="error" style={{ margin: 0 }}>
            <Icon name="alert" size={16} /> {problem}
          </p>
        )}
        {message && <p className="error">{message}</p>}
      </section>

      {isShelf && (
        <>
          <nav className="tabs" aria-label="設定">
            {TABS.map((t) => (
              <button key={t.id} className={'tab' + (tab === t.id ? ' on' : '')} aria-current={tab === t.id ? 'page' : undefined} onClick={() => setTab(t.id)}>
                <Icon name={t.icon} size={20} />
                {t.label}
              </button>
            ))}
          </nav>
          <div hidden={tab !== 'guard'}>
            <GuardPanel g={guard} slots={shelf.mine} hasModel={model.saved !== null} busy={busy} cameraOn={running} />
          </div>
          <div hidden={tab !== 'slots'}>
            <SlotPanel shelf={shelf} deviceId={userId} cameraOn={running} locked={guard.armed} />
          </div>
          <div hidden={tab !== 'ai'}>
            <AiModePanel y={finder} />
            <ModelPanel m={model} slots={shelf.mine} cameraOn={running} locked={guard.armed} />
          </div>
          <div hidden={tab !== 'yolo'}>
            <YoloPanel y={finder} slots={shelf.mine} presence={model.presence} movedIds={guard.movedIds} />
            <YoloDataPanel
              y={yolo}
              cameraOn={running}
              locked={guard.armed}
              slotCount={shelf.mine.length}
              train={train}
              onReload={finder.reload}
              usingMine={finder.from === 'mine'}
            />
          </div>
          <div hidden={tab !== 'eval'}>
            <EvalPanel g={guard} slots={shelf.mine} cameraOn={running} />
          </div>
          <AlarmOverlay g={guard} slots={shelf.mine} />
        </>
      )}

      <p className="muted small">テスト：レンズを手でふさぐと、約 1.5 秒で SABOTAGE になります。真っ暗な場所では見張れないので、常夜灯か人感センサーライトを付けてください。</p>
    </main>
  )
}
