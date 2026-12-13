import { useEffect, useRef, useState, type RefObject } from 'react'
import { rng } from '../ml/cnn'
import { makeZip, type ZipEntry } from '../ml/zip'
import { diffMask, dilate, expandBox, meanImage, randomPlacement, toYoloLine, type Box, type MaskResult } from '../ml/yoloData'
import type { ShelfItem } from './ShelfSlots'
import { Icon } from './Icon'
import { TrainStatus, type Train } from './TrainJob'

// ---- 設定 ----
const FRAME_W = 480 // 学習用の写真の横幅（YOLO は 320 で学習するので十分）
const SHOTS = 8 // 「撮る」1 回で撮る枚数
const SHOT_GAP_MS = 300
const MAX_FRAMES = 24 // ある・ない それぞれ最大（メモリ節約）
const MIN_FRAMES = 8 // ある・ない それぞれ最低
const SYNTH = 240 // 合成画像の枚数
const JPEG_Q = 0.85

type Patch = { cls: number; canvas: HTMLCanvasElement; w: number; h: number }
type Labeled = { cls: number; box: Box }
type Preview = { src: string; caption: string }
type Result = { url: string; blob: Blob; fileName: string; mb: number; train: number; val: number; real: number; synthetic: number; names: string[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function toJpeg(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? b.arrayBuffer().then((buf) => resolve(new Uint8Array(buf)), reject) : reject(new Error('JPEG にできません'))),
      'image/jpeg',
      JPEG_Q,
    )
  })
}

// 確認用：箱と名前を描いた小さな画像
function previewOf(src: HTMLCanvasElement, labels: Labeled[], names: string[], caption: string): Preview {
  const c = document.createElement('canvas')
  c.width = src.width
  c.height = src.height
  const g = c.getContext('2d')!
  g.drawImage(src, 0, 0)
  g.lineWidth = 3
  g.font = 'bold 16px sans-serif'
  for (const l of labels) {
    g.strokeStyle = '#3fb950'
    g.strokeRect(l.box.x, l.box.y, l.box.w, l.box.h)
    const text = names[l.cls] ?? String(l.cls)
    g.fillStyle = '#3fb950'
    g.fillRect(l.box.x, Math.max(0, l.box.y - 20), g.measureText(text).width + 8, 20)
    g.fillStyle = '#000'
    g.fillText(text, l.box.x + 4, Math.max(15, l.box.y - 5))
  }
  return { src: c.toDataURL('image/jpeg', 0.8), caption }
}

// 物の形（マスク）で切り抜いた備品の画像（背景は透明）
function makePatch(frame: ImageData, m: MaskResult, region: Box, cls: number): Patch {
  const box = m.box!
  const mask = dilate(m.mask, region.w, region.h)
  const c = document.createElement('canvas')
  c.width = box.w
  c.height = box.h
  const g = c.getContext('2d')!
  const out = g.createImageData(box.w, box.h)
  for (let y = 0; y < box.h; y++) {
    for (let x = 0; x < box.w; x++) {
      const fi = ((box.y + y) * frame.width + (box.x + x)) * 4
      const oi = (y * box.w + x) * 4
      out.data[oi] = frame.data[fi]!
      out.data[oi + 1] = frame.data[fi + 1]!
      out.data[oi + 2] = frame.data[fi + 2]!
      out.data[oi + 3] = mask[(box.y - region.y + y) * region.w + (box.x - region.x + x)] ? 255 : 0
    }
  }
  g.putImageData(out, 0, 0)
  return { cls, canvas: c, w: box.w, h: box.h }
}

export function useYoloData(videoRef: RefObject<HTMLVideoElement | null>, slots: ShelfItem[], running: boolean) {
  const presentRef = useRef<ImageData[]>([])
  const emptyRef = useRef<ImageData[]>([])
  const [counts, setCounts] = useState({ present: 0, empty: 0 })
  const [capturing, setCapturing] = useState<'' | 'present' | 'empty'>('')
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [previews, setPreviews] = useState<Preview[]>([])
  const [warnings, setWarnings] = useState<string[]>([])
  const [result, setResult] = useState<Result | null>(null)
  const [message, setMessage] = useState('')

  // ダウンロード用の URL は使い終わったら消す
  useEffect(() => () => {
    if (result) URL.revokeObjectURL(result.url)
  }, [result])

  const update = () => setCounts({ present: presentRef.current.length, empty: emptyRef.current.length })

  async function capture(kind: 'present' | 'empty') {
    const v = videoRef.current
    if (!v || !running || !v.videoWidth || capturing || progress) return
    const W = FRAME_W
    const H = Math.round((FRAME_W * v.videoHeight) / v.videoWidth)
    const all = [...presentRef.current, ...emptyRef.current]
    if (all.some((f) => f.width !== W || f.height !== H)) {
      // 向きや解像度が変わったら、前の写真とは混ぜられない
      presentRef.current = []
      emptyRef.current = []
      setMessage('カメラの向き・大きさが変わったので、前の写真を消しました。')
    } else {
      setMessage('')
    }
    const c = document.createElement('canvas')
    c.width = W
    c.height = H
    const g = c.getContext('2d', { willReadFrequently: true })!
    const list = kind === 'present' ? presentRef.current : emptyRef.current
    setCapturing(kind)
    for (let i = 0; i < SHOTS; i++) {
      g.drawImage(v, 0, 0, W, H)
      list.push(g.getImageData(0, 0, W, H))
      await sleep(SHOT_GAP_MS)
    }
    if (list.length > MAX_FRAMES) list.splice(0, list.length - MAX_FRAMES)
    setCapturing('')
    setResult(null)
    setPreviews([])
    update()
  }

  async function generate() {
    const present = presentRef.current
    const empty = emptyRef.current
    const first = present[0]
    if (!first || present.length < MIN_FRAMES || empty.length < MIN_FRAMES || progress) return
    // クラスの番号は class_name の ABC 順（学習後のアプリでも同じ順で使う）
    const targets = slots.filter((s) => s.slot).sort((a, b) => a.class_name.localeCompare(b.class_name))
    if (targets.length === 0) {
      setMessage('先に「棚の枠」で備品を囲んでください。')
      return
    }
    const names = targets.map((t) => t.class_name)
    const W = first.width
    const H = first.height
    const r = rng((Date.now() % 100000) + 1)
    const total = present.length + empty.length + SYNTH
    setProgress({ done: 0, total })
    setPreviews([])
    setWarnings([])
    setMessage('')
    if (result) URL.revokeObjectURL(result.url)
    setResult(null)
    await sleep(0)

    // ① 背景（ない写真の平均）との差から、備品ごとの形を取り出す
    const bg = meanImage(empty)
    const patches: Patch[] = []
    const realLabels: Labeled[][] = present.map(() => [])
    const warn: string[] = []
    targets.forEach((it, cls) => {
      const s = it.slot!
      const region = expandBox({ x: s.x * W, y: s.y * H, w: s.w * W, h: s.h * H }, 0.15, W, H)
      let found = 0
      present.forEach((frame, fi) => {
        const m = diffMask(frame, bg, region)
        if (!m.box || m.ratio < 0.03) return
        realLabels[fi]!.push({ cls, box: m.box })
        patches.push(makePatch(frame, m, region, cls))
        found++
      })
      if (found === 0) warn.push(`「${it.display_name}」の形が取れませんでした（「ある」で置いた・「ない」でどけたか確認してください）`)
      else if (found < present.length / 2) warn.push(`「${it.display_name}」は ${present.length} 枚中 ${found} 枚しか形が取れませんでした`)
    })

    const canvas = document.createElement('canvas')
    canvas.width = W
    canvas.height = H
    const g = canvas.getContext('2d')!
    const entries: ZipEntry[] = []
    const enc = new TextEncoder()
    const tally = { train: 0, val: 0, real: 0, synthetic: 0 }
    const pv: Preview[] = []
    let done = 0

    const add = async (base: string, split: 'train' | 'val', labels: Labeled[]) => {
      entries.push({ name: `images/${split}/${base}.jpg`, data: await toJpeg(canvas) })
      const text = labels.map((l) => toYoloLine(l.cls, l.box, W, H)).join('\n')
      entries.push({ name: `labels/${split}/${base}.txt`, data: enc.encode(text ? text + '\n' : '') })
      tally[split]++
      done++
      if (done % 8 === 0) {
        setProgress({ done, total })
        await sleep(0) // 画面が固まらないように
      }
    }

    // ② 本物の写真（ある：全部の形が取れたものだけ／ない：ラベルなしの「背景」）
    let n = 0
    for (let fi = 0; fi < present.length; fi++) {
      const labels = realLabels[fi]!
      if (labels.length !== targets.length) {
        done++ // 形が取れなかった備品がある写真は使わない（ラベル漏れになるため）
        continue
      }
      g.putImageData(present[fi]!, 0, 0)
      n++
      if (pv.length < 2) pv.push(previewOf(canvas, labels, names, '本物の写真（自動ラベル）'))
      await add(`real_${String(n).padStart(3, '0')}`, n % 4 === 0 ? 'val' : 'train', labels)
      tally.real++
    }
    for (let fi = 0; fi < empty.length; fi++) {
      g.putImageData(empty[fi]!, 0, 0)
      await add(`empty_${String(fi + 1).padStart(3, '0')}`, (fi + 1) % 4 === 0 ? 'val' : 'train', [])
      tally.real++
    }

    // ③ 合成：何もない棚に、切り抜いた備品をいろいろな場所・大きさで貼る
    for (let s = 0; s < SYNTH; s++) {
      g.putImageData(empty[Math.floor(r() * empty.length)]!, 0, 0)
      const placed: Box[] = []
      const labels: Labeled[] = []
      targets.forEach((_, cls) => {
        const mine = patches.filter((p) => p.cls === cls)
        if (mine.length === 0 || r() > 0.8) return // 2 割は「置いていない」
        const copies = r() < 0.2 ? 2 : 1 // 2 割は 2 個（数を数える練習）
        for (let k = 0; k < copies; k++) {
          const p = mine[Math.floor(r() * mine.length)]!
          const scale = 0.75 + r() * 0.5
          const w = Math.max(4, Math.round(p.w * scale))
          const h = Math.max(4, Math.round(p.h * scale))
          const pos = randomPlacement(w, h, W, H, placed, r)
          if (!pos) continue
          g.drawImage(p.canvas, pos.x, pos.y, w, h)
          placed.push(pos)
          labels.push({ cls, box: pos })
        }
      })
      // 照明の変化（全体を少し明るく・暗く）
      const light = (r() - 0.5) * 0.3
      g.fillStyle = light > 0 ? `rgba(255,255,255,${light})` : `rgba(0,0,0,${-light})`
      g.fillRect(0, 0, W, H)
      if (pv.length < 4 && s < 6) pv.push(previewOf(canvas, labels, names, '合成した写真（自動ラベル）'))
      await add(`syn_${String(s + 1).padStart(3, '0')}`, s >= SYNTH * 0.85 ? 'val' : 'train', labels)
      tally.synthetic++
    }

    // ④ 設定ファイル
    const yaml = [
      '# Smart Vault Guard：YOLO 学習データ（アプリが自動で作成）',
      '# path は Colab のノートブックが書きかえます',
      'train: images/train',
      'val: images/val',
      `nc: ${names.length}`,
      'names:',
      ...names.map((nm, i) => `  ${i}: ${nm}`),
      '',
    ].join('\n')
    const meta = {
      names,
      display_names: Object.fromEntries(targets.map((t) => [t.class_name, t.display_name])),
      image_size: [W, H],
      created_at: new Date().toISOString(),
      counts: tally,
    }
    const readme = [
      'Smart Vault Guard — YOLO 学習データ',
      '',
      'images/ … 写真（train = 学習用、val = 確認用）',
      'labels/ … 写真と同じ名前の .txt。1 行 = 1 個の備品「クラス番号 中心x 中心y 幅 高さ」（0〜1）',
      'real_* は本物の写真、empty_* は何もない棚、syn_* は切り抜きを貼った合成写真',
      '',
      'Colab のノートブック smart_vault_guard_yolo.ipynb で学習します。',
      '',
    ].join('\n')
    entries.unshift(
      { name: 'data.yaml', data: enc.encode(yaml) },
      { name: 'classes.json', data: enc.encode(JSON.stringify(meta, null, 2)) },
      { name: 'README.txt', data: enc.encode(readme) },
    )

    const zip = makeZip(entries)
    const blob = new Blob([zip.buffer as ArrayBuffer], { type: 'application/zip' })
    const url = URL.createObjectURL(blob)
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')
    setResult({
      url,
      blob,
      fileName: `svg-yolo-data-${stamp}.zip`,
      mb: zip.length / 1024 / 1024,
      ...tally,
      names,
    })
    setPreviews(pv)
    setWarnings(warn)
    setProgress(null)
  }

  function clear() {
    presentRef.current = []
    emptyRef.current = []
    setResult(null)
    setPreviews([])
    setWarnings([])
    update()
  }

  return { counts, capturing, progress, previews, warnings, result, message, capture, generate, clear }
}

export type YoloData = ReturnType<typeof useYoloData>

export function YoloDataPanel({
  y,
  cameraOn,
  locked,
  slotCount,
  train,
  onReload,
  usingMine,
}: {
  y: YoloData
  cameraOn: boolean
  locked: boolean
  slotCount: number
  train: Train
  onReload: () => void
  usingMine: boolean
}) {
  const busy = y.capturing !== '' || y.progress !== null
  const enough = y.counts.present >= MIN_FRAMES && y.counts.empty >= MIN_FRAMES
  return (
    <section className="card stack">
      <h2>
        <Icon name="database" />
        アドバンス AI を学習する
      </h2>
      <p className="muted small">
        枠の外に置かれた備品も見つけられる AI（YOLO）の学習データを自動で作り、PC の Colab で自動学習します。箱を手で描く必要はありません。撮るときは人が映らないようにしてください。
      </p>
      {locked && <p className="small warn">警備モード中は使えません。「警備モードを OFF にする」を押してください。</p>}
      {slotCount === 0 && <p className="muted small">先に「棚の枠」で備品を囲んでください。</p>}

      <h3>① 撮る（スマホは動かさない）</h3>
      <div className="row">
        <button onClick={() => void y.capture('present')} disabled={locked || !cameraOn || busy || slotCount === 0}>
          {y.capturing === 'present' ? '撮影中…' : '全部「ある」で撮る'}
        </button>
        <button className="secondary" onClick={() => void y.capture('empty')} disabled={locked || !cameraOn || busy || slotCount === 0}>
          {y.capturing === 'empty' ? '撮影中…' : '全部「ない」で撮る'}
        </button>
      </div>
      <p className="small">
        ある <b>{y.counts.present}</b> 枚 ／ ない <b>{y.counts.empty}</b> 枚（それぞれ {MIN_FRAMES} 枚以上）
      </p>
      <p className="muted small">コツ：照明を変えて、「ある」「ない」を 2 回ずつ撮ると強くなります。</p>

      <h3>② データを作る</h3>
      <button onClick={() => void y.generate()} disabled={locked || !enough || busy}>
        {y.progress ? `作成中… ${y.progress.done} / ${y.progress.total}` : 'データを作る'}
      </button>
      {y.warnings.map((w) => (
        <p key={w} className="small warn">
          <Icon name="alert" size={14} /> {w}
        </p>
      ))}
      {y.previews.length > 0 && (
        <div className="preview-grid">
          {y.previews.map((p, i) => (
            <figure key={i}>
              <img src={p.src} alt={p.caption} />
              <figcaption className="small muted">{p.caption}</figcaption>
            </figure>
          ))}
        </div>
      )}

      {y.result && (
        <>
          <p className="small">
            学習用 {y.result.train} 枚 ／ 確認用 {y.result.val} 枚（本物 {y.result.real}・合成 {y.result.synthetic}）・クラス：
            {y.result.names.join(', ')}（{y.result.mb.toFixed(1)} MB）
          </p>
          <h3>③ Colab で自動学習</h3>
          <button onClick={() => void train.start(y.result!.blob)} disabled={train.uploading || train.active}>
            <Icon name="cpu" size={16} />
            {train.uploading ? 'アップロード中…' : train.active ? '学習の依頼中です' : 'Colab で自動学習する'}
          </button>
          <details className="small muted">
            <summary>手動で学習する（ZIP をダウンロード）</summary>
            <p>
              <a href={y.result.url} download={y.result.fileName}>
                ZIP をダウンロード
              </a>
              して、ml/smart_vault_guard_yolo.ipynb で学習することもできます。
            </p>
          </details>
        </>
      )}
      {train.msg && <p className={train.uploading ? 'muted small' : 'error small'}>{train.msg}</p>}
      <TrainStatus t={train} onReload={onReload} usingMine={usingMine} />
      <button className="secondary" onClick={y.clear} disabled={busy || (y.counts.present === 0 && y.counts.empty === 0)}>
        撮った写真を消す
      </button>
      {y.message && <p className="muted small">{y.message}</p>}
    </section>
  )
}
