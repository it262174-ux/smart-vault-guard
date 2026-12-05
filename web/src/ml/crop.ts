// カメラ映像から「枠の中」を切り出して、モデルの入力（3×32×32、0〜1）にする
import { SIZE } from './cnn'

export type Box = { x: number; y: number; w: number; h: number } // 0〜1 の割合

let ctx: CanvasRenderingContext2D | null = null

function getCtx(): CanvasRenderingContext2D | null {
  if (!ctx) {
    const canvas = document.createElement('canvas')
    canvas.width = SIZE
    canvas.height = SIZE
    ctx = canvas.getContext('2d', { willReadFrequently: true })
  }
  return ctx
}

// jitter > 0 のときは、枠を少しだけずらして切り出す（スマホが少し動いても当たるように）
export function cropSlot(video: HTMLVideoElement, box: Box, jitter = 0): Float32Array | null {
  const c = getCtx()
  const vw = video.videoWidth
  const vh = video.videoHeight
  if (!c || !vw || !vh || video.readyState < 2) return null

  const jx = (Math.random() * 2 - 1) * jitter * box.w
  const jy = (Math.random() * 2 - 1) * jitter * box.h
  const scale = 1 + (Math.random() * 2 - 1) * jitter
  const w = Math.min(1, box.w * scale)
  const h = Math.min(1, box.h * scale)
  const x = Math.min(1 - w, Math.max(0, box.x + jx - (w - box.w) / 2))
  const y = Math.min(1 - h, Math.max(0, box.y + jy - (h - box.h) / 2))

  c.drawImage(video, x * vw, y * vh, w * vw, h * vh, 0, 0, SIZE, SIZE)
  const px = c.getImageData(0, 0, SIZE, SIZE).data
  const n = SIZE * SIZE
  const out = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    out[i] = px[i * 4]! / 255
    out[n + i] = px[i * 4 + 1]! / 255
    out[2 * n + i] = px[i * 4 + 2]! / 255
  }
  return out
}
