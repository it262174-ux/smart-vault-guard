// ============================================================
// 自作の小さな CNN（ライブラリなし）
//   入力：枠の中を 32×32 に縮めたカラー画像（3×32×32）
//   出力：備品が「ある」確率（0〜1）
//
//   conv 3×3 (3→8) → ReLU → maxpool 2
//   conv 3×3 (8→16) → ReLU → maxpool 2
//   global average pool + global max pool（16+16）→ 全結合 (32→1) → sigmoid
//   ※ max pool は三脚の脚のような「細くて小さい物」を見逃さないため
//
// 学習は誤差逆伝播（backprop）と Adam を自分で実装している。
// DOM を使わないので、Web Worker でも Node のテストでも動く。
// ============================================================

export const SIZE = 32
const C0 = 3

export type Net = {
  size: number
  c1: number
  c2: number
  w1: Float32Array // c1 × C0 × 3 × 3
  b1: Float32Array // c1
  w2: Float32Array // c2 × c1 × 3 × 3
  b2: Float32Array // c2
  w3: Float32Array // 2 × c2（平均 16 個 + 最大 16 個）
  b3: Float32Array // 1
}

const KEYS = ['w1', 'b1', 'w2', 'b2', 'w3', 'b3'] as const
type Key = (typeof KEYS)[number]
export type Grads = Record<Key, Float32Array>

// ---------- 乱数（シード付きで、同じ結果を再現できる） ----------
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function gauss(r: () => number): number {
  const u = Math.max(r(), 1e-12)
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r())
}

// He の初期化
export function createNet(seed = 1, size = SIZE, c1 = 8, c2 = 16): Net {
  if (size % 4 !== 0) throw new Error('size must be a multiple of 4')
  const r = rng(seed)
  const he = (n: number, fanIn: number) => {
    const a = new Float32Array(n)
    const s = Math.sqrt(2 / fanIn)
    for (let i = 0; i < n; i++) a[i] = gauss(r) * s
    return a
  }
  return {
    size,
    c1,
    c2,
    w1: he(c1 * C0 * 9, C0 * 9),
    b1: new Float32Array(c1),
    w2: he(c2 * c1 * 9, c1 * 9),
    b2: new Float32Array(c2),
    w3: he(2 * c2, 2 * c2),
    b3: new Float32Array(1),
  }
}

export function paramCount(net: Net): number {
  return KEYS.reduce((n, k) => n + net[k].length, 0)
}

export function zeroGrads(net: Net): Grads {
  return {
    w1: new Float32Array(net.w1.length),
    b1: new Float32Array(net.b1.length),
    w2: new Float32Array(net.w2.length),
    b2: new Float32Array(net.b2.length),
    w3: new Float32Array(net.w3.length),
    b3: new Float32Array(net.b3.length),
  }
}

// ---------- 作業用メモリ（毎回作らずに使い回す） ----------
export type Work = {
  x: Float32Array
  z1: Float32Array
  p1: Float32Array
  i1: Int32Array
  z2: Float32Array
  p2: Float32Array
  i2: Int32Array
  g: Float32Array
  gi: Int32Array // 各チャンネルで最大だった位置
  dp2: Float32Array
  dz2: Float32Array
  dp1: Float32Array
  dz1: Float32Array
}

export function createWork(net: Net): Work {
  const s = net.size
  const h = s / 2
  const q = s / 4
  return {
    x: new Float32Array(C0 * s * s),
    z1: new Float32Array(net.c1 * s * s),
    p1: new Float32Array(net.c1 * h * h),
    i1: new Int32Array(net.c1 * h * h),
    z2: new Float32Array(net.c2 * h * h),
    p2: new Float32Array(net.c2 * q * q),
    i2: new Int32Array(net.c2 * q * q),
    g: new Float32Array(2 * net.c2),
    gi: new Int32Array(net.c2),
    dp2: new Float32Array(net.c2 * q * q),
    dz2: new Float32Array(net.c2 * h * h),
    dp1: new Float32Array(net.c1 * h * h),
    dz1: new Float32Array(net.c1 * s * s),
  }
}

// ---------- 部品 ----------
// 3×3 畳み込み（パディング 1）。out は O×H×W
function convForward(
  inp: Float32Array, C: number, H: number, W: number,
  w: Float32Array, b: Float32Array, O: number, out: Float32Array,
): void {
  const HW = H * W
  for (let o = 0; o < O; o++) {
    out.fill(b[o]!, o * HW, (o + 1) * HW)
    for (let c = 0; c < C; c++) {
      for (let ky = 0; ky < 3; ky++) {
        const y0 = Math.max(0, 1 - ky)
        const y1 = Math.min(H, H + 1 - ky)
        for (let kx = 0; kx < 3; kx++) {
          const wv = w[((o * C + c) * 3 + ky) * 3 + kx]!
          const x0 = Math.max(0, 1 - kx)
          const x1 = Math.min(W, W + 1 - kx)
          for (let y = y0; y < y1; y++) {
            const ro = o * HW + y * W
            const ri = c * HW + (y + ky - 1) * W + (kx - 1)
            for (let x = x0; x < x1; x++) out[ro + x]! += wv * inp[ri + x]!
          }
        }
      }
    }
  }
}

// 畳み込みの逆伝播：dw・db に足し込み、dinp（null でなければ）に入力側の勾配を入れる
function convBackward(
  inp: Float32Array, C: number, H: number, W: number,
  w: Float32Array, O: number, dout: Float32Array,
  dw: Float32Array, db: Float32Array, dinp: Float32Array | null,
): void {
  const HW = H * W
  if (dinp) dinp.fill(0)
  for (let o = 0; o < O; o++) {
    let s = 0
    for (let i = o * HW; i < (o + 1) * HW; i++) s += dout[i]!
    db[o]! += s
    for (let c = 0; c < C; c++) {
      for (let ky = 0; ky < 3; ky++) {
        const y0 = Math.max(0, 1 - ky)
        const y1 = Math.min(H, H + 1 - ky)
        for (let kx = 0; kx < 3; kx++) {
          const wi = ((o * C + c) * 3 + ky) * 3 + kx
          const wv = w[wi]!
          const x0 = Math.max(0, 1 - kx)
          const x1 = Math.min(W, W + 1 - kx)
          let acc = 0
          for (let y = y0; y < y1; y++) {
            const ro = o * HW + y * W
            const ri = c * HW + (y + ky - 1) * W + (kx - 1)
            for (let x = x0; x < x1; x++) acc += dout[ro + x]! * inp[ri + x]!
            if (dinp) for (let x = x0; x < x1; x++) dinp[ri + x]! += dout[ro + x]! * wv
          }
          dw[wi]! += acc
        }
      }
    }
  }
}

// ReLU と 2×2 maxpool を同時に行う（最大値の位置を idx に記録）
function reluPool(z: Float32Array, C: number, H: number, W: number, out: Float32Array, idx: Int32Array): void {
  const h = H / 2
  const w = W / 2
  for (let c = 0; c < C; c++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const base = c * H * W + 2 * y * W + 2 * x
        let best = base
        let bv = z[base]!
        if (z[base + 1]! > bv) {
          bv = z[base + 1]!
          best = base + 1
        }
        if (z[base + W]! > bv) {
          bv = z[base + W]!
          best = base + W
        }
        if (z[base + W + 1]! > bv) {
          bv = z[base + W + 1]!
          best = base + W + 1
        }
        const o = c * h * w + y * w + x
        out[o] = bv > 0 ? bv : 0
        idx[o] = best
      }
    }
  }
}

// reluPool の逆伝播
function reluPoolBackward(z: Float32Array, dout: Float32Array, idx: Int32Array, dz: Float32Array): void {
  dz.fill(0)
  for (let o = 0; o < dout.length; o++) {
    const k = idx[o]!
    if (z[k]! > 0) dz[k]! += dout[o]!
  }
}

const sigmoid = (v: number) => (v >= 0 ? 1 / (1 + Math.exp(-v)) : Math.exp(v) / (1 + Math.exp(v)))

// ---------- 順伝播 ----------
// img は 0〜1 の値（3×size×size）。戻り値は logit（sigmoid の前）
export function forward(net: Net, img: Float32Array, wk: Work): number {
  const s = net.size
  const h = s / 2
  const q = s / 4
  for (let i = 0; i < wk.x.length; i++) wk.x[i] = img[i]! - 0.5 // 真ん中を 0 にそろえる
  convForward(wk.x, C0, s, s, net.w1, net.b1, net.c1, wk.z1)
  reluPool(wk.z1, net.c1, s, s, wk.p1, wk.i1)
  convForward(wk.p1, net.c1, h, h, net.w2, net.b2, net.c2, wk.z2)
  reluPool(wk.z2, net.c2, h, h, wk.p2, wk.i2)
  const qq = q * q
  const c2 = net.c2
  let logit = net.b3[0]!
  for (let c = 0; c < c2; c++) {
    let sum = 0
    let best = c * qq
    for (let i = c * qq; i < (c + 1) * qq; i++) {
      const v = wk.p2[i]!
      sum += v
      if (v > wk.p2[best]!) best = i
    }
    wk.g[c] = sum / qq
    wk.g[c2 + c] = wk.p2[best]!
    wk.gi[c] = best
    logit += net.w3[c]! * wk.g[c]! + net.w3[c2 + c]! * wk.g[c2 + c]!
  }
  return logit
}

// 「ある」確率
export function predict(net: Net, img: Float32Array, wk: Work = createWork(net)): number {
  return sigmoid(forward(net, img, wk))
}

// 1 枚ぶんの損失（重み付き交差エントロピー）を計算し、勾配を grads に足し込む
export function lossAndGrad(net: Net, img: Float32Array, label: number, weight: number, grads: Grads, wk: Work): { loss: number; prob: number } {
  const s = net.size
  const h = s / 2
  const q = s / 4
  const logit = forward(net, img, wk)
  const p = sigmoid(logit)
  const eps = 1e-7
  const loss = -weight * (label * Math.log(p + eps) + (1 - label) * Math.log(1 - p + eps))
  const dlogit = weight * (p - label)

  // 全結合
  grads.b3[0]! += dlogit
  const qq = q * q
  const c2 = net.c2
  for (let c = 0; c < c2; c++) {
    grads.w3[c]! += dlogit * wk.g[c]!
    grads.w3[c2 + c]! += dlogit * wk.g[c2 + c]!
    const dg = (dlogit * net.w3[c]!) / qq // 平均プールは全体に均等に
    for (let i = c * qq; i < (c + 1) * qq; i++) wk.dp2[i] = dg
    wk.dp2[wk.gi[c]!]! += dlogit * net.w3[c2 + c]! // 最大プールは最大の 1 か所だけに
  }
  // 2 段目
  reluPoolBackward(wk.z2, wk.dp2, wk.i2, wk.dz2)
  convBackward(wk.p1, net.c1, h, h, net.w2, net.c2, wk.dz2, grads.w2, grads.b2, wk.dp1)
  // 1 段目（入力への勾配はいらない）
  reluPoolBackward(wk.z1, wk.dp1, wk.i1, wk.dz1)
  convBackward(wk.x, C0, s, s, net.w1, net.c1, wk.dz1, grads.w1, grads.b1, null)
  return { loss, prob: p }
}

// ---------- 学習用のデータ水増し（明るさ・色・ずれ・左右反転・ノイズ） ----------
export function augment(src: Float32Array, dst: Float32Array, size: number, r: () => number): void {
  const n = size * size
  const contrast = 0.75 + r() * 0.5
  const bias = (r() - 0.5) * 0.24
  const dx = Math.floor(r() * 5) - 2
  const dy = Math.floor(r() * 5) - 2
  const flip = r() < 0.5
  for (let c = 0; c < C0; c++) {
    const tint = (r() - 0.5) * 0.06
    for (let y = 0; y < size; y++) {
      const sy = Math.min(size - 1, Math.max(0, y + dy))
      for (let x = 0; x < size; x++) {
        let sx = Math.min(size - 1, Math.max(0, x + dx))
        if (flip) sx = size - 1 - sx
        const v = (src[c * n + sy * size + sx]! - 0.5) * contrast + 0.5 + bias + tint + (r() - 0.5) * 0.04
        dst[c * n + y * size + x] = v < 0 ? 0 : v > 1 ? 1 : v
      }
    }
  }
}

// ---------- 学習 ----------
export type EpochStats = {
  epoch: number
  epochs: number
  loss: number
  trainAcc: number
  valAcc: number
  valLoss: number
}

export type TrainOptions = {
  epochs?: number
  batch?: number
  lr?: number
  seed?: number
  valRatio?: number
  maxPerEpoch?: number
  augment?: boolean
  onEpoch?: (s: EpochStats) => void
}

export type TrainResult = {
  history: EpochStats[]
  best: EpochStats
  trainCount: number
  valCount: number
}

function shuffle(a: number[], r: () => number): void {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1))
    const t = a[i]!
    a[i] = a[j]!
    a[j] = t
  }
}

// xs は N 枚ぶんの画像をつなげたもの（N × 3 × size × size）、ys は 0/1
// 検証データで一番よかった時点の重みを net に残す
export function train(net: Net, xs: Float32Array, ys: Uint8Array, opts: TrainOptions = {}): TrainResult {
  const epochs = opts.epochs ?? 15
  const batch = opts.batch ?? 16
  const lr = opts.lr ?? 0.005
  const valRatio = opts.valRatio ?? 0.2
  const maxPerEpoch = opts.maxPerEpoch ?? 400
  const useAug = opts.augment ?? true
  const r = rng(opts.seed ?? 7)
  const len = C0 * net.size * net.size
  const n = ys.length
  if (xs.length !== n * len) throw new Error('xs と ys の数が合いません')

  // クラスごとに検証用を取り分ける（あり・なしの割合をそろえる）
  const pos: number[] = []
  const neg: number[] = []
  for (let i = 0; i < n; i++) (ys[i] ? pos : neg).push(i)
  if (pos.length < 2 || neg.length < 2) throw new Error('「ある」と「ない」の画像が両方必要です')
  shuffle(pos, r)
  shuffle(neg, r)
  const nvp = Math.max(1, Math.round(pos.length * valRatio))
  const nvn = Math.max(1, Math.round(neg.length * valRatio))
  const val = [...pos.slice(0, nvp), ...neg.slice(0, nvn)]
  const tr = [...pos.slice(nvp), ...neg.slice(nvn)]
  const trPos = pos.length - nvp
  const trNeg = neg.length - nvn
  // 少ない方のクラスを重くする
  const wPos = tr.length / (2 * trPos)
  const wNeg = tr.length / (2 * trNeg)

  const wk = createWork(net)
  const grads = zeroGrads(net)
  const m = zeroGrads(net)
  const v = zeroGrads(net)
  const buf = new Float32Array(len)
  const b1 = 0.9
  const b2 = 0.999
  let t = 0

  const evalSet = (idx: number[]) => {
    let correct = 0
    let loss = 0
    for (const i of idx) {
      const p = predict(net, xs.subarray(i * len, (i + 1) * len), wk)
      const y = ys[i]!
      if ((p >= 0.5 ? 1 : 0) === y) correct++
      loss += -(y * Math.log(p + 1e-7) + (1 - y) * Math.log(1 - p + 1e-7))
    }
    return { acc: correct / idx.length, loss: loss / idx.length }
  }

  const history: EpochStats[] = []
  let best: EpochStats | null = null
  let bestParams: Grads | null = null

  for (let e = 1; e <= epochs; e++) {
    shuffle(tr, r)
    const order = tr.slice(0, Math.min(tr.length, maxPerEpoch))
    let lossSum = 0
    let correct = 0
    for (let s = 0; s < order.length; s += batch) {
      const part = order.slice(s, s + batch)
      for (const k of KEYS) grads[k].fill(0)
      for (const i of part) {
        const img = xs.subarray(i * len, (i + 1) * len)
        if (useAug) augment(img, buf, net.size, r)
        else buf.set(img)
        const y = ys[i]!
        const res = lossAndGrad(net, buf, y, y ? wPos : wNeg, grads, wk)
        lossSum += res.loss
        if ((res.prob >= 0.5 ? 1 : 0) === y) correct++
      }
      // Adam で重みを更新
      t++
      const c1 = 1 - Math.pow(b1, t)
      const c2 = 1 - Math.pow(b2, t)
      for (const k of KEYS) {
        const p = net[k]
        const g = grads[k]
        const mk = m[k]
        const vk = v[k]
        for (let j = 0; j < p.length; j++) {
          const gj = g[j]! / part.length
          mk[j] = b1 * mk[j]! + (1 - b1) * gj
          vk[j] = b2 * vk[j]! + (1 - b2) * gj * gj
          p[j]! -= (lr * (mk[j]! / c1)) / (Math.sqrt(vk[j]! / c2) + 1e-8)
        }
      }
    }
    const ev = evalSet(val)
    const stats: EpochStats = {
      epoch: e,
      epochs,
      loss: lossSum / order.length,
      trainAcc: correct / order.length,
      valAcc: ev.acc,
      valLoss: ev.loss,
    }
    history.push(stats)
    if (!best || stats.valAcc > best.valAcc || (stats.valAcc === best.valAcc && stats.valLoss < best.valLoss)) {
      best = stats
      bestParams = copyParams(net)
    }
    opts.onEpoch?.(stats)
  }
  if (bestParams) for (const k of KEYS) net[k].set(bestParams[k])
  return { history, best: best!, trainCount: tr.length, valCount: val.length }
}

function copyParams(net: Net): Grads {
  return {
    w1: net.w1.slice(),
    b1: net.b1.slice(),
    w2: net.w2.slice(),
    b2: net.b2.slice(),
    w3: net.w3.slice(),
    b3: net.b3.slice(),
  }
}

// ---------- 保存・読み込み（JSON） ----------
export type NetJSON = {
  v: 1
  size: number
  c1: number
  c2: number
  w1: number[]
  b1: number[]
  w2: number[]
  b2: number[]
  w3: number[]
  b3: number[]
}

const round = (a: Float32Array) => Array.from(a, (x) => Math.round(x * 1e5) / 1e5)

export function toJSON(net: Net): NetJSON {
  return {
    v: 1,
    size: net.size,
    c1: net.c1,
    c2: net.c2,
    w1: round(net.w1),
    b1: round(net.b1),
    w2: round(net.w2),
    b2: round(net.b2),
    w3: round(net.w3),
    b3: round(net.b3),
  }
}

export function fromJSON(j: NetJSON): Net {
  if (j.v !== 1) throw new Error('モデルの形式が違います')
  const net = createNet(1, j.size, j.c1, j.c2)
  for (const k of KEYS) {
    const src = j[k]
    if (!Array.isArray(src) || src.length !== net[k].length || !src.every((x) => Number.isFinite(x))) {
      throw new Error('モデルが壊れています：' + k)
    }
    net[k].set(src)
  }
  return net
}
