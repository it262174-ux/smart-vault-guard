// 自作 CNN のテスト（Node の組み込みテストで動く：npm test）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SIZE, augment, createNet, createWork, fromJSON, lossAndGrad, paramCount, predict, rng, toJSON, train, zeroGrads,
  type Net,
} from '../src/ml/cnn.ts'

const LEN = 3 * SIZE * SIZE

// 棚の写真の代わりに作る、にせの画像
// 背景（棚板）3 種類と備品 3 種類を、明るさ・位置・ノイズを変えて作る
type Scene = { bg: [number, number, number]; obj: [number, number, number]; box: [number, number, number, number] }
const SCENES: Scene[] = [
  { bg: [0.55, 0.45, 0.35], obj: [0.2, 0.2, 0.22], box: [0.15, 0.2, 0.7, 0.6] }, // 木の棚 + 黒いプロジェクター
  { bg: [0.7, 0.7, 0.72], obj: [0.85, 0.35, 0.2], box: [0.3, 0.1, 0.4, 0.8] }, // 白い棚 + オレンジの三脚
  { bg: [0.35, 0.38, 0.4], obj: [0.3, 0.45, 0.75], box: [0.1, 0.3, 0.8, 0.5] }, // 灰色の棚 + 青い箱
]

function makeImage(scene: Scene, present: boolean, r: () => number): Float32Array {
  const img = new Float32Array(LEN)
  const light = 0.8 + r() * 0.4
  const ox = (r() - 0.5) * 0.1
  const oy = (r() - 0.5) * 0.1
  const [bx, by, bw, bh] = scene.box
  for (let c = 0; c < 3; c++) {
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const u = x / SIZE
        const v = y / SIZE
        // 棚板の木目のような縞模様
        let val = scene.bg[c]! + 0.05 * Math.sin(u * 20 + c)
        const inside = u >= bx + ox && u <= bx + bw + ox && v >= by + oy && v <= by + bh + oy
        if (present && inside) val = scene.obj[c]! + 0.06 * Math.sin(v * 30)
        val = val * light + (r() - 0.5) * 0.08
        img[c * SIZE * SIZE + y * SIZE + x] = Math.min(1, Math.max(0, val))
      }
    }
  }
  return img
}

function makeDataset(n: number, seed: number) {
  const r = rng(seed)
  const xs = new Float32Array(n * LEN)
  const ys = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const present = i % 2 === 0
    xs.set(makeImage(SCENES[i % 3]!, present, r), i * LEN)
    ys[i] = present ? 1 : 0
  }
  return { xs, ys }
}

test('パラメータ数が設計どおり', () => {
  const net = createNet()
  // conv1: 8×3×9 + 8, conv2: 16×8×9 + 16, fc: (16 平均 + 16 最大) + 1
  assert.equal(paramCount(net), 8 * 27 + 8 + 16 * 72 + 16 + 32 + 1)
})

test('出力は 0〜1 の確率', () => {
  const net = createNet(3)
  const r = rng(1)
  for (let i = 0; i < 5; i++) {
    const p = predict(net, makeImage(SCENES[i % 3]!, i % 2 === 0, r))
    assert.ok(p > 0 && p < 1, `p=${p}`)
  }
})

// 誤差逆伝播の計算が正しいかを、数値微分と比べて確かめる
test('勾配チェック（backprop と数値微分が一致する）', () => {
  const net = createNet(5, 8, 2, 3) // 小さいネットで調べる
  const len = 3 * 8 * 8
  const r = rng(9)
  const img = new Float32Array(len).map(() => r())
  const wk = createWork(net)
  const grads = zeroGrads(net)
  lossAndGrad(net, img, 1, 1, grads, wk)

  const loss = () => {
    const g = zeroGrads(net)
    return lossAndGrad(net, img, 1, 1, g, wk).loss
  }
  const h = 1e-3 // 小さくずらす（ReLU の折れ目をまたがないように）
  let checked = 0
  for (const k of ['w1', 'b1', 'w2', 'b2', 'w3', 'b3'] as const) {
    const p = net[k]
    for (let t = 0; t < Math.min(6, p.length); t++) {
      const j = Math.floor(r() * p.length)
      const old = p[j]!
      p[j] = old + h
      const up = loss()
      p[j] = old - h
      const down = loss()
      p[j] = old
      const numeric = (up - down) / (2 * h)
      const analytic = grads[k][j]!
      const err = Math.abs(numeric - analytic) / Math.max(1e-3, Math.abs(numeric) + Math.abs(analytic))
      assert.ok(err < 0.05, `${k}[${j}] numeric=${numeric} analytic=${analytic}`)
      checked++
    }
  }
  assert.ok(checked >= 15)
})

test('水増しは値を 0〜1 に保つ', () => {
  const r = rng(2)
  const src = makeImage(SCENES[0]!, true, r)
  const dst = new Float32Array(LEN)
  augment(src, dst, SIZE, r)
  assert.ok(dst.every((v) => v >= 0 && v <= 1))
})

test('「ある／ない」を学習できる（検証精度 95% 以上）', () => {
  const { xs, ys } = makeDataset(240, 11)
  const net = createNet(1)
  const epochsSeen: number[] = []
  const t0 = Date.now()
  const res = train(net, xs, ys, { epochs: 12, seed: 3, onEpoch: (s) => epochsSeen.push(s.epoch) })
  const ms = Date.now() - t0
  console.log(`  best epoch ${res.best.epoch}: valAcc=${res.best.valAcc.toFixed(3)} loss=${res.best.loss.toFixed(3)} (${ms} ms)`)
  assert.deepEqual(epochsSeen, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
  assert.equal(res.trainCount + res.valCount, 240)
  assert.ok(res.best.valAcc >= 0.95, `valAcc=${res.best.valAcc}`)

  // 学習に使っていない新しい画像でも当たる
  const test2 = makeDataset(60, 99)
  let ok = 0
  for (let i = 0; i < 60; i++) {
    const p = predict(net, test2.xs.subarray(i * LEN, (i + 1) * LEN))
    if ((p >= 0.5 ? 1 : 0) === test2.ys[i]) ok++
  }
  assert.ok(ok / 60 >= 0.95, `test acc=${ok / 60}`)
})

test('保存して読み込んでも同じ答えになる', () => {
  const net: Net = createNet(4)
  const again = fromJSON(JSON.parse(JSON.stringify(toJSON(net))))
  const img = makeImage(SCENES[1]!, true, rng(4))
  assert.ok(Math.abs(predict(net, img) - predict(again, img)) < 1e-3)
})

test('壊れたモデルは読み込まない', () => {
  const j = toJSON(createNet(4))
  j.w2 = j.w2.slice(1)
  assert.throws(() => fromJSON(j))
})
