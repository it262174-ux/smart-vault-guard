// ============================================================
// 顔認証の計算（DOM・ONNX Runtime を使わない部分）
//   YuNet（顔さがし・MIT）→ 5 点（両目・鼻・口の両端）で顔をまっすぐに → SFace（Apache-2.0）で 128 個の数字
//   OpenCV の FaceDetectorYN / FaceRecognizerSF と同じ計算になることをテストで確かめている
//   ※ ほかのファイルを import しない（Node のテストでもそのまま動くように）
// ============================================================

export const YUNET_SIZE = 640 // YuNet の入力は 640×640 で固定
export const FACE_SIZE = 112 // SFace の入力

export type Point = [number, number]
export type Face = {
  x: number
  y: number
  w: number
  h: number
  // 右目・左目・鼻・口の右端・口の左端（「右」は本人から見た右 = 画像の左）
  kps: [Point, Point, Point, Point, Point]
  score: number
}

// 画像を 640×640 の左上に縮めて置く（余白は右と下）
export function yunetScale(srcW: number, srcH: number, size = YUNET_SIZE) {
  const scale = Math.min(size / srcW, size / srcH)
  return { scale, newW: Math.round(srcW * scale), newH: Math.round(srcH * scale) }
}

// RGBA → YuNet の入力 [1, 3, 640, 640]（BGR の順・0〜255 のまま）
export function toYunetInput(rgba: Uint8ClampedArray, size = YUNET_SIZE): Float32Array {
  const n = size * size
  const out = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    out[i] = rgba[i * 4 + 2]! // B
    out[n + i] = rgba[i * 4 + 1]! // G
    out[2 * n + i] = rgba[i * 4]! // R
  }
  return out
}

// RGBA（112×112）→ SFace の入力 [1, 3, 112, 112]（RGB の順・0〜255 のまま）
export function toSfaceInput(rgba: Uint8ClampedArray, size = FACE_SIZE): Float32Array {
  const n = size * size
  const out = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    out[i] = rgba[i * 4]!
    out[n + i] = rgba[i * 4 + 1]!
    out[2 * n + i] = rgba[i * 4 + 2]!
  }
  return out
}

export type YunetOutputs = Record<string, Float32Array> // cls_8, obj_8, bbox_8, kps_8, … _16, _32

function iouFace(a: Face, b: Face): number {
  const w = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
  const h = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
  const inter = w * h
  const union = a.w * a.h + b.w * b.h - inter
  return union > 0 ? inter / union : 0
}

// YuNet の出力を顔のリストにする（640×640 の座標）
//   各マス (r, c) について：点数 = √(cls × obj)、中心 = (c + dx, r + dy) × stride、大きさ = e^(dw) × stride
export function decodeYunet(out: YunetOutputs, size = YUNET_SIZE, threshold = 0.6, nms = 0.3): Face[] {
  const faces: Face[] = []
  for (const stride of [8, 16, 32]) {
    const cls = out[`cls_${stride}`]
    const obj = out[`obj_${stride}`]
    const bbox = out[`bbox_${stride}`]
    const kps = out[`kps_${stride}`]
    if (!cls || !obj || !bbox || !kps) throw new Error(`YuNet の出力が足りません（stride ${stride}）`)
    const cols = size / stride
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls[i]!)) * Math.min(1, Math.max(0, obj[i]!)))
      if (score < threshold) continue
      const r = Math.floor(i / cols)
      const c = i % cols
      const cx = (c + bbox[i * 4]!) * stride
      const cy = (r + bbox[i * 4 + 1]!) * stride
      const w = Math.exp(bbox[i * 4 + 2]!) * stride
      const h = Math.exp(bbox[i * 4 + 3]!) * stride
      const p = (n: number): Point => [(kps[i * 10 + 2 * n]! + c) * stride, (kps[i * 10 + 2 * n + 1]! + r) * stride]
      faces.push({ x: cx - w / 2, y: cy - h / 2, w, h, kps: [p(0), p(1), p(2), p(3), p(4)], score })
    }
  }
  faces.sort((a, b) => b.score - a.score)
  const kept: Face[] = []
  for (const f of faces) if (kept.every((k) => iouFace(f, k) < nms)) kept.push(f)
  return kept
}

// 640×640 の座標 → 元の画像の座標
export function unscaleFace(f: Face, scale: number): Face {
  const s = (p: Point): Point => [p[0] / scale, p[1] / scale]
  return {
    x: f.x / scale,
    y: f.y / scale,
    w: f.w / scale,
    h: f.h / scale,
    kps: [s(f.kps[0]), s(f.kps[1]), s(f.kps[2]), s(f.kps[3]), s(f.kps[4])],
    score: f.score,
  }
}

// SFace（ArcFace と同じ）が期待する、112×112 の中での 5 点の位置
export const FACE_TEMPLATE: Point[] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
]

// 5 点を型に合わせる「回転・拡大・平行移動」（最小二乗）
//   返り値 [a, b, tx, c, d, ty]：  x' = a·x + b·y + tx,  y' = c·x + d·y + ty
export function similarityTransform(src: readonly Point[], dst: readonly Point[] = FACE_TEMPLATE): number[] {
  const n = src.length
  let msx = 0
  let msy = 0
  let mdx = 0
  let mdy = 0
  for (let i = 0; i < n; i++) {
    msx += src[i]![0] / n
    msy += src[i]![1] / n
    mdx += dst[i]![0] / n
    mdy += dst[i]![1] / n
  }
  let num1 = 0 // Σ (sx·dx + sy·dy)
  let num2 = 0 // Σ (sx·dy − sy·dx)
  let den = 0 // Σ |s|²
  for (let i = 0; i < n; i++) {
    const sx = src[i]![0] - msx
    const sy = src[i]![1] - msy
    const dx = dst[i]![0] - mdx
    const dy = dst[i]![1] - mdy
    num1 += sx * dx + sy * dy
    num2 += sx * dy - sy * dx
    den += sx * sx + sy * sy
  }
  if (den < 1e-9) throw new Error('顔の点が重なっています')
  const a = num1 / den // = 拡大率 × cos
  const b = num2 / den // = 拡大率 × sin
  return [a, -b, mdx - (a * msx - b * msy), b, a, mdy - (b * msx + a * msy)]
}

// 顔の向き：鼻が両目の真ん中からどれだけずれているか（目と目の距離で割る）
//   0 付近 = 正面、+ = 画像の右へ、− = 画像の左へ
export function yaw(f: Face): number {
  const [re, le, nose] = f.kps
  const midX = (re[0] + le[0]) / 2
  const eye = Math.hypot(le[0] - re[0], le[1] - re[1])
  return eye > 1e-6 ? (nose[0] - midX) / eye : 0
}

export function normalize(v: ArrayLike<number>): Float32Array {
  let s = 0
  for (let i = 0; i < v.length; i++) s += v[i]! * v[i]!
  const norm = Math.sqrt(s)
  if (norm < 1e-9) throw new Error('顔の特徴が 0 です')
  const out = new Float32Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / norm
  return out
}

// 何枚かの平均（それぞれ長さ 1 にしてから平均し、もう一度長さ 1 に）
export function meanEmbedding(list: readonly ArrayLike<number>[]): Float32Array {
  const first = list[0]
  if (!first) throw new Error('顔の特徴がありません')
  const sum = new Float32Array(first.length)
  for (const v of list) {
    const u = normalize(v)
    for (let i = 0; i < sum.length; i++) sum[i]! += u[i]!
  }
  return normalize(sum)
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const x = normalize(a)
  const y = normalize(b)
  let s = 0
  for (let i = 0; i < x.length; i++) s += x[i]! * y[i]!
  return s
}
