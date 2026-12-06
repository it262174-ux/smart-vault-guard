// YOLO 学習データ作り（ZIP・マスク・ラベル）のテスト
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crc32, makeZip } from '../src/ml/zip.ts'
import { diffMask, expandBox, iou, meanImage, randomPlacement, toYoloLine, type RGBA } from '../src/ml/yoloData.ts'
import { rng } from '../src/ml/cnn.ts'

// 灰色の棚（ノイズ入り）。present = true なら (60,40)〜(119,99) に黒い箱を置く
function shelf(present: boolean, seed: number): RGBA {
  const W = 200
  const H = 150
  const r = rng(seed)
  const data = new Uint8ClampedArray(W * H * 4)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      const inside = present && x >= 60 && x < 120 && y >= 40 && y < 100
      const base = inside ? 30 : 150
      for (let c = 0; c < 3; c++) data[i + c] = base + Math.floor((r() - 0.5) * 16)
      data[i + 3] = 255
    }
  }
  return { data, width: W, height: H }
}

test('CRC-32 が正しい（標準のテスト値）', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926)
})

test('ZIP の中身を読み戻せる', () => {
  const a = new TextEncoder().encode('hello')
  const b = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])
  const zip = makeZip([
    { name: 'data.yaml', data: a },
    { name: 'images/train/写真.jpg', data: b },
  ])
  const v = new DataView(zip.buffer)
  // 終わりの印から目次をたどる
  const end = zip.length - 22
  assert.equal(v.getUint32(end, true), 0x06054b50)
  assert.equal(v.getUint16(end + 10, true), 2)
  let p = v.getUint32(end + 16, true)
  const names: string[] = []
  for (let i = 0; i < 2; i++) {
    assert.equal(v.getUint32(p, true), 0x02014b50)
    const crc = v.getUint32(p + 16, true)
    const size = v.getUint32(p + 20, true)
    const nlen = v.getUint16(p + 28, true)
    const local = v.getUint32(p + 42, true)
    names.push(new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nlen)))
    // local header の後ろにある中身の CRC が一致する
    const lnlen = v.getUint16(local + 26, true)
    const body = zip.subarray(local + 30 + lnlen, local + 30 + lnlen + size)
    assert.equal(crc32(body), crc)
    p += 46 + nlen
  }
  assert.deepEqual(names, ['data.yaml', 'images/train/写真.jpg'])
})

test('「ある」と「ない」の差から箱を見つける', () => {
  const empty = meanImage([shelf(false, 1), shelf(false, 2), shelf(false, 3)])
  const present = shelf(true, 4)
  const region = expandBox({ x: 50, y: 30, w: 80, h: 80 }, 0.15, 200, 150)
  const m = diffMask(present, empty, region)
  assert.ok(m.box)
  const b = m.box!
  // 本当の箱は x 60〜119, y 40〜99（ノイズ取りで端が 1 ピクセル欠けることがある）
  assert.ok(Math.abs(b.x - 60) <= 2 && Math.abs(b.y - 40) <= 2, JSON.stringify(b))
  assert.ok(Math.abs(b.w - 60) <= 3 && Math.abs(b.h - 60) <= 3, JSON.stringify(b))
  assert.ok(iou(b, { x: 60, y: 40, w: 60, h: 60 }) > 0.9)
})

test('何もない所ではマスクが空', () => {
  const empty = meanImage([shelf(false, 1), shelf(false, 2)])
  const m = diffMask(shelf(false, 9), empty, { x: 0, y: 0, w: 200, h: 150 })
  assert.equal(m.box, null)
  assert.ok(m.ratio < 0.01)
})

test('YOLO のラベル行は 0〜1 に収まる', () => {
  assert.equal(toYoloLine(1, { x: 60, y: 40, w: 60, h: 60 }, 200, 150), '1 0.450000 0.466667 0.300000 0.400000')
  // はみ出した箱は切り詰める
  const parts = toYoloLine(0, { x: -10, y: 140, w: 30, h: 30 }, 200, 150).split(' ').slice(1).map(Number)
  assert.ok(parts.every((v) => v >= 0 && v <= 1))
})

test('合成の置き場所は画面内で、重なりすぎない', () => {
  const r = rng(5)
  const placed = [{ x: 0, y: 0, w: 80, h: 80 }]
  for (let i = 0; i < 50; i++) {
    const b = randomPlacement(60, 40, 200, 150, placed, r)
    if (!b) continue
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= 200 && b.y + b.h <= 150)
    assert.ok(iou(b, placed[0]!) <= 0.15)
  }
  assert.equal(randomPlacement(300, 10, 200, 150, [], r), null)
})
