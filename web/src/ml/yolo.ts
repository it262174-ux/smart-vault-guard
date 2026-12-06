// ============================================================
// YOLO の前処理と後処理（DOM・ONNX Runtime を使わない部分）
//   前処理：カメラの絵を 320×320 に「レターボックス」（縦横比を保って灰色で埋める）
//   後処理：出力 [1, 4+クラス数, 2100] → 箱に直す → 重なった箱を 1 つにする（NMS）
//   ※ ほかのファイルを import しない（Node のテストでもそのまま動くように）
// ============================================================

type XYXY = { x1: number; y1: number; x2: number; y2: number }
function iouXYXY(a: XYXY, b: XYXY): number {
  const w = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1))
  const h = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1))
  const inter = w * h
  const union = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter
  return union > 0 ? inter / union : 0
}

export type Letterbox = {
  size: number // モデルの入力（320）
  scale: number // 元の画像 → 入力 の倍率
  newW: number
  newH: number
  padX: number
  padY: number
  srcW: number
  srcH: number
}

// Ultralytics と同じ計算（縦横比を保って縮め、余白を上下・左右に半分ずつ）
export function letterbox(srcW: number, srcH: number, size = 320): Letterbox {
  const scale = Math.min(size / srcW, size / srcH)
  const newW = Math.round(srcW * scale)
  const newH = Math.round(srcH * scale)
  return {
    size,
    scale,
    newW,
    newH,
    padX: Math.floor((size - newW) / 2),
    padY: Math.floor((size - newH) / 2),
    srcW,
    srcH,
  }
}

// キャンバスの RGBA（size×size）→ モデルの入力 [1, 3, size, size]（0〜1、RGB の順）
export function toInput(rgba: Uint8ClampedArray, size: number): Float32Array {
  const n = size * size
  const out = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    out[i] = rgba[i * 4]! / 255
    out[n + i] = rgba[i * 4 + 1]! / 255
    out[2 * n + i] = rgba[i * 4 + 2]! / 255
  }
  return out
}

// 見つかった備品。x, y, w, h は「元の画像」に対する 0〜1 の割合
export type Detection = { cls: number; score: number; x: number; y: number; w: number; h: number }

export type DecodeOptions = { conf?: number; iou?: number; maxDet?: number }

// モデルの出力を箱のリストにする
//   ・通常の出力 [1, 4+nc, N]：各候補 = 中心x, 中心y, 幅, 高さ, クラスごとの点数
//   ・NMS 込みの出力 [1, N, 6]：x1, y1, x2, y2, 点数, クラス
export function decodeYolo(data: Float32Array, dims: readonly number[], lb: Letterbox, opts: DecodeOptions = {}): Detection[] {
  const conf = opts.conf ?? 0.4
  const iouThr = opts.iou ?? 0.45
  const maxDet = opts.maxDet ?? 50
  const cands: (XYXY & { cls: number; score: number })[] = []

  if (dims.length !== 3) throw new Error('YOLO の出力の形が想定外です：' + dims.join('×'))
  const [, a, b] = dims as [number, number, number]
  const endToEnd = b === 6 && a !== 6
  if (endToEnd) {
    for (let i = 0; i < a; i++) {
      const o = i * 6
      const score = data[o + 4]!
      if (score < conf) continue
      cands.push({ x1: data[o]!, y1: data[o + 1]!, x2: data[o + 2]!, y2: data[o + 3]!, score, cls: Math.round(data[o + 5]!) })
    }
  } else {
    const ch = a
    const N = b
    const nc = ch - 4
    if (nc < 1) throw new Error('クラスの数が 0 です')
    for (let i = 0; i < N; i++) {
      let best = 0
      let cls = 0
      for (let c = 0; c < nc; c++) {
        const s = data[(4 + c) * N + i]!
        if (s > best) {
          best = s
          cls = c
        }
      }
      if (best < conf) continue
      const cx = data[i]!
      const cy = data[N + i]!
      const w = data[2 * N + i]!
      const h = data[3 * N + i]!
      cands.push({ cls, score: best, x1: cx - w / 2, y1: cy - h / 2, x2: cx + w / 2, y2: cy + h / 2 })
    }
  }

  // クラスごとに NMS（同じ物への重なった箱は、点数の高い 1 つだけ残す）
  cands.sort((p, q) => q.score - p.score)
  const kept: typeof cands = []
  for (const c of cands) {
    const dup = kept.some((k) => k.cls === c.cls && iouXYXY(c, k) >= iouThr)
    if (!dup) kept.push(c)
    if (kept.length >= maxDet) break
  }

  // レターボックスを元に戻して、元の画像に対する割合にする
  return kept.map((c) => {
    const x1 = Math.max(0, Math.min(lb.srcW, (c.x1 - lb.padX) / lb.scale))
    const y1 = Math.max(0, Math.min(lb.srcH, (c.y1 - lb.padY) / lb.scale))
    const x2 = Math.max(0, Math.min(lb.srcW, (c.x2 - lb.padX) / lb.scale))
    const y2 = Math.max(0, Math.min(lb.srcH, (c.y2 - lb.padY) / lb.scale))
    return { cls: c.cls, score: c.score, x: x1 / lb.srcW, y: y1 / lb.srcH, w: (x2 - x1) / lb.srcW, h: (y2 - y1) / lb.srcH }
  })
}

// モデルと一緒に置く設定ファイル（Colab が作る svg-yolo.json）
export type YoloMeta = {
  names: string[]
  display_names?: Record<string, string>
  imgsz: number
  model?: string
  map50?: number
  created_at?: string
}

export function parseMeta(raw: unknown): YoloMeta {
  const m = raw as Partial<YoloMeta> | null
  if (!m || !Array.isArray(m.names) || m.names.length === 0 || !m.names.every((n) => typeof n === 'string')) {
    throw new Error('svg-yolo.json の names が正しくありません')
  }
  const imgsz = Number(m.imgsz ?? 320)
  if (!Number.isInteger(imgsz) || imgsz < 32 || imgsz > 1280 || imgsz % 32 !== 0) {
    throw new Error('svg-yolo.json の imgsz が正しくありません')
  }
  return { ...m, names: m.names, imgsz } as YoloMeta
}
