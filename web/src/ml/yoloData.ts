// ============================================================
// YOLO 学習データを自動で作るための計算（DOM を使わない部分）
//   ① 「ある」写真と「ない」写真の差 → 備品の形（マスク）と箱（box）
//   ② 箱を YOLO 形式の 1 行（class cx cy w h、0〜1）にする
//   ③ 合成するときに、ほかの備品と重なりすぎない場所を選ぶ
// ============================================================

export type Box = { x: number; y: number; w: number; h: number } // ピクセル
export type RGBA = { data: Uint8ClampedArray; width: number; height: number }

// 「ない」写真を何枚か平均して、きれいな背景を作る（ノイズが減る）
export function meanImage(frames: RGBA[]): RGBA {
  const first = frames[0]
  if (!first) throw new Error('背景の写真がありません')
  const { width, height } = first
  const sum = new Float32Array(width * height * 4)
  for (const f of frames) {
    if (f.width !== width || f.height !== height) throw new Error('写真の大きさがそろっていません')
    for (let i = 0; i < sum.length; i++) sum[i]! += f.data[i]!
  }
  const data = new Uint8ClampedArray(sum.length)
  for (let i = 0; i < sum.length; i++) data[i] = sum[i]! / frames.length
  return { data, width, height }
}

// 範囲を少し広げて、画像の中に収める
export function expandBox(b: Box, ratio: number, W: number, H: number): Box {
  const dx = b.w * ratio
  const dy = b.h * ratio
  const x = Math.max(0, Math.floor(b.x - dx))
  const y = Math.max(0, Math.floor(b.y - dy))
  const x2 = Math.min(W, Math.ceil(b.x + b.w + dx))
  const y2 = Math.min(H, Math.ceil(b.y + b.h + dy))
  return { x, y, w: Math.max(0, x2 - x), h: Math.max(0, y2 - y) }
}

export type MaskResult = {
  mask: Uint8Array // region と同じ大きさ。1 = 物
  box: Box | null // 画像全体での物の箱
  ratio: number // region の中で物が占める割合
}

// 背景との差から「物のマスク」を作る
//   threshold：R・G・B の差の合計がこれより大きい点を「物」とみなす
export function diffMask(present: RGBA, empty: RGBA, region: Box, threshold = 60): MaskResult {
  const { width: W } = present
  const rw = region.w
  const rh = region.h
  const raw = new Uint8Array(rw * rh)
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const i = ((region.y + y) * W + (region.x + x)) * 4
      const d =
        Math.abs(present.data[i]! - empty.data[i]!) +
        Math.abs(present.data[i + 1]! - empty.data[i + 1]!) +
        Math.abs(present.data[i + 2]! - empty.data[i + 2]!)
      raw[y * rw + x] = d > threshold ? 1 : 0
    }
  }
  // ノイズ取り：まわり 3×3 のうち 5 点以上が「物」なら「物」
  const mask = new Uint8Array(rw * rh)
  for (let y = 1; y < rh - 1; y++) {
    for (let x = 1; x < rw - 1; x++) {
      let n = 0
      for (let yy = -1; yy <= 1; yy++) for (let xx = -1; xx <= 1; xx++) n += raw[(y + yy) * rw + x + xx]!
      mask[y * rw + x] = n >= 5 ? 1 : 0
    }
  }
  // 箱：物の点が 3 つ以上ある行・列だけを使う（ぽつんとした点を無視）
  const rows = new Uint32Array(rh)
  const cols = new Uint32Array(rw)
  let count = 0
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      if (mask[y * rw + x]) {
        rows[y]!++
        cols[x]!++
        count++
      }
    }
  }
  const first = (a: Uint32Array) => a.findIndex((v) => v >= 3)
  const last = (a: Uint32Array) => {
    for (let i = a.length - 1; i >= 0; i--) if (a[i]! >= 3) return i
    return -1
  }
  const x0 = first(cols)
  const x1 = last(cols)
  const y0 = first(rows)
  const y1 = last(rows)
  const box = x0 < 0 || y0 < 0 ? null : { x: region.x + x0, y: region.y + y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }
  return { mask, box, ratio: count / Math.max(1, rw * rh) }
}

// マスクを 1 ピクセル太らせる（切り抜きの縁が欠けないように）
export function dilate(mask: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(mask.length)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let on = 0
      for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1) && !on; yy++) {
        for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
          if (mask[yy * w + xx]) {
            on = 1
            break
          }
        }
      }
      out[y * w + x] = on
    }
  }
  return out
}

export function iou(a: Box, b: Box): number {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.w, b.x + b.w)
  const y2 = Math.min(a.y + a.h, b.y + b.h)
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  const union = a.w * a.h + b.w * b.h - inter
  return union > 0 ? inter / union : 0
}

// YOLO のラベル 1 行：「クラス番号 中心x 中心y 幅 高さ」（すべて 0〜1）
export function toYoloLine(cls: number, b: Box, W: number, H: number): string {
  const x1 = Math.max(0, Math.min(W, b.x))
  const y1 = Math.max(0, Math.min(H, b.y))
  const x2 = Math.max(0, Math.min(W, b.x + b.w))
  const y2 = Math.max(0, Math.min(H, b.y + b.h))
  const f = (v: number) => v.toFixed(6)
  return `${cls} ${f((x1 + x2) / 2 / W)} ${f((y1 + y2) / 2 / H)} ${f((x2 - x1) / W)} ${f((y2 - y1) / H)}`
}

// 合成画像で備品を置く場所を決める（画面からはみ出さず、ほかと重なりすぎない）
export function randomPlacement(
  w: number,
  h: number,
  W: number,
  H: number,
  placed: Box[],
  rnd: () => number,
  maxIou = 0.15,
  tries = 40,
): Box | null {
  if (w > W || h > H) return null
  for (let t = 0; t < tries; t++) {
    const b = { x: Math.floor(rnd() * (W - w + 1)), y: Math.floor(rnd() * (H - h + 1)), w, h }
    if (placed.every((p) => iou(p, b) <= maxIou)) return b
  }
  return null
}
