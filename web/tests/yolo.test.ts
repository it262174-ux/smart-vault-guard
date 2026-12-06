// YOLO の前処理・後処理のテスト
// fixtures/yolo-real.json は、本物の棚の写真を学習済みモデルに通した出力（Python の onnxruntime で作成）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decodeYolo, letterbox, parseMeta, toInput } from '../src/ml/yolo.ts'

const fx = JSON.parse(readFileSync(new URL('./fixtures/yolo-real.json', import.meta.url), 'utf8'))
const raw = Buffer.from(fx.output_f32_base64, 'base64')
const output = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4)

test('レターボックスは Ultralytics と同じ', () => {
  const lb = letterbox(432, 558, 320)
  assert.equal(lb.newH, 320)
  assert.equal(lb.newW, 248)
  assert.equal(lb.padX, 36)
  assert.equal(lb.padY, 0)
  const wide = letterbox(480, 360, 320)
  assert.deepEqual([wide.newW, wide.newH, wide.padX, wide.padY], [320, 240, 0, 40])
})

test('RGBA → [3, 320, 320] の 0〜1', () => {
  const rgba = new Uint8ClampedArray([255, 0, 51, 255, 0, 102, 255, 255, 10, 20, 30, 255, 0, 0, 0, 255])
  const x = toInput(rgba, 2)
  assert.deepEqual(Array.from(x.slice(0, 4)).map((v) => Math.round(v * 255)), [255, 0, 10, 0]) // R
  assert.deepEqual(Array.from(x.slice(4, 8)).map((v) => Math.round(v * 255)), [0, 102, 20, 0]) // G
})

test('本物のモデル出力を Python と同じ箱に直せる', () => {
  assert.deepEqual(fx.dims, [1, 6, 2100])
  const dets = decodeYolo(output, fx.dims, letterbox(fx.srcW, fx.srcH, 320), { conf: 0.4, iou: 0.45 })
  assert.equal(dets.length, fx.expected.length)
  dets.forEach((d, i) => {
    const e = fx.expected[i]
    assert.equal(d.cls, e.cls)
    assert.ok(Math.abs(d.score - e.score) < 1e-4, `score ${d.score} vs ${e.score}`)
    for (const k of ['x', 'y', 'w', 'h'] as const) assert.ok(Math.abs(d[k] - e[k]) < 1e-3, `${k} ${d[k]} vs ${e[k]}`)
  })
})

test('しきい値を上げると箱が減る', () => {
  const lb = letterbox(fx.srcW, fx.srcH, 320)
  const all = decodeYolo(output, fx.dims, lb, { conf: 0.4 })
  const strict = decodeYolo(output, fx.dims, lb, { conf: 0.955 })
  assert.ok(strict.length < all.length)
  assert.ok(strict.every((d) => d.score >= 0.955))
})

test('NMS 込みの出力 [1, N, 6] も読める', () => {
  const lb = letterbox(320, 320, 320)
  const data = new Float32Array([10, 20, 110, 220, 0.9, 1, 12, 22, 112, 222, 0.8, 1, 0, 0, 0, 0, 0, 0])
  const dets = decodeYolo(data, [1, 3, 6], lb, { conf: 0.5 })
  assert.equal(dets.length, 1) // 重なった 2 個目は NMS で消える
  assert.equal(dets[0]!.cls, 1)
  assert.ok(Math.abs(dets[0]!.x - 10 / 320) < 1e-6 && Math.abs(dets[0]!.h - 200 / 320) < 1e-6)
})

test('設定ファイルの確認', () => {
  assert.deepEqual(parseMeta({ names: ['cable_box', 'projector'], imgsz: 320 }).names, ['cable_box', 'projector'])
  assert.throws(() => parseMeta({ names: [], imgsz: 320 }))
  assert.throws(() => parseMeta({ names: ['a'], imgsz: 333 }))
  assert.throws(() => parseMeta('<!doctype html>'))
})
