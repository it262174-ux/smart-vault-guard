// 顔認証の計算のテスト
// fixtures/face-yunet.json：パブリックドメインの肖像写真 2 枚を YuNet に通した出力と、OpenCV（FaceDetectorYN）の答え
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  FACE_TEMPLATE, cosine, decodeYunet, meanEmbedding, normalize, similarityTransform, toSfaceInput, toYunetInput,
  unscaleFace, yaw, yunetScale, type Face, type Point, type YunetOutputs,
} from '../src/ml/face.ts'

type Sparse = { n: number; idx: number[]; cls: number[]; obj: number[]; bbox: number[]; kps: number[] }
const fx = JSON.parse(readFileSync(new URL('./fixtures/face-yunet.json', import.meta.url), 'utf8'))

// 点数の低いマスを 0 で埋めて、もとの出力の形に戻す
function dense(sparse: Record<string, Sparse>): YunetOutputs {
  const out: YunetOutputs = {}
  for (const [st, s] of Object.entries(sparse)) {
    const cls = new Float32Array(s.n)
    const obj = new Float32Array(s.n)
    const bbox = new Float32Array(s.n * 4)
    const kps = new Float32Array(s.n * 10)
    s.idx.forEach((i, k) => {
      cls[i] = s.cls[k]!
      obj[i] = s.obj[k]!
      bbox.set(s.bbox.slice(k * 4, k * 4 + 4), i * 4)
      kps.set(s.kps.slice(k * 10, k * 10 + 10), i * 10)
    })
    Object.assign(out, { [`cls_${st}`]: cls, [`obj_${st}`]: obj, [`bbox_${st}`]: bbox, [`kps_${st}`]: kps })
  }
  return out
}

test('YuNet の出力を OpenCV と同じ顔の箱・5 点に直せる', () => {
  for (const c of fx.cases) {
    const faces = decodeYunet(dense(c.sparse), 640, 0.6, 0.3)
    assert.equal(faces.length, c.faces.length, c.name)
    const f = faces[0]!
    const ref = c.faces[0]
    assert.ok(Math.abs(f.score - ref.score) < 1e-4, `${c.name} score`)
    ;[f.x, f.y, f.w, f.h].forEach((v, i) => assert.ok(Math.abs(v - ref.box[i]) < 1e-2, `${c.name} box ${i}: ${v} vs ${ref.box[i]}`))
    f.kps.forEach((p, i) => {
      assert.ok(Math.abs(p[0] - ref.kps[i][0]) < 1e-2 && Math.abs(p[1] - ref.kps[i][1]) < 1e-2, `${c.name} kps ${i}`)
    })
  }
})

test('顔をまっすぐにする変換が、OpenCV（Umeyama）と同じ', () => {
  for (const c of fx.cases) {
    const m = similarityTransform(c.faces[0].kps as Point[])
    m.forEach((v, i) => assert.ok(Math.abs(v - c.transform[i]) < 1e-6, `${c.name} M[${i}] ${v} vs ${c.transform[i]}`))
  }
})

test('型そのものを入れると、何も変わらない変換になる', () => {
  const m = similarityTransform(FACE_TEMPLATE)
  ;[1, 0, 0, 0, 1, 0].forEach((v, i) => assert.ok(Math.abs(m[i]! - v) < 1e-9))
})

test('左上に置く縮小と、元の座標への戻し', () => {
  const s = yunetScale(1280, 720)
  assert.deepEqual([s.newW, s.newH], [640, 360])
  const face: Face = { x: 100, y: 50, w: 64, h: 80, kps: [[1, 2], [3, 4], [5, 6], [7, 8], [9, 10]], score: 0.9 }
  const back = unscaleFace(face, s.scale)
  assert.deepEqual([back.x, back.y, back.w, back.h, back.kps[4][1]], [200, 100, 128, 160, 20])
})

test('入力の色の順番：YuNet は BGR、SFace は RGB', () => {
  const rgba = new Uint8ClampedArray([10, 20, 30, 255])
  assert.deepEqual(Array.from(toYunetInput(rgba, 1)), [30, 20, 10])
  assert.deepEqual(Array.from(toSfaceInput(rgba, 1)), [10, 20, 30])
})

test('顔の向き（鼻のずれ）', () => {
  const base: [Point, Point, Point, Point, Point] = [[40, 50], [80, 50], [60, 70], [45, 90], [75, 90]]
  const f = (noseX: number): Face => ({ x: 0, y: 0, w: 100, h: 100, kps: [base[0], base[1], [noseX, 70], base[3], base[4]], score: 1 })
  assert.equal(yaw(f(60)), 0)
  assert.ok(yaw(f(76)) > 0.35) // 画像の右へ
  assert.ok(yaw(f(44)) < -0.35) // 画像の左へ
})

test('特徴ベクトルの長さをそろえて平均する', () => {
  const a = [3, 4]
  assert.deepEqual(Array.from(normalize(a)).map((v) => Math.round(v * 10) / 10), [0.6, 0.8])
  const m = meanEmbedding([[1, 0], [0, 5]])
  assert.ok(Math.abs(m[0]! - Math.SQRT1_2) < 1e-6 && Math.abs(m[1]! - Math.SQRT1_2) < 1e-6)
  assert.ok(Math.abs(cosine([1, 0], [0, 1])) < 1e-9)
  assert.throws(() => normalize([0, 0]))
})
