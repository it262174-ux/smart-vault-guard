// ============================================================
// ブラウザの中で YOLO（ONNX）を動かす
//   ・ONNX Runtime Web の WebAssembly 版を使う（GPU なしのスマホでも動く）
//   ・.wasm は Vite が assets/ に入れる → 自分のサイトから配信（CSP 'self' のまま）
//   ・このファイルは必要になったときだけ読み込む（最初の画面を重くしない）
// ============================================================
import * as ort from 'onnxruntime-web/wasm'
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'
import mjsUrl from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url'
import { decodeYolo, letterbox, parseMeta, toInput, type Detection, type YoloMeta } from './yolo'

ort.env.wasm.wasmPaths = { wasm: wasmUrl, mjs: mjsUrl }
ort.env.wasm.numThreads = 1 // マルチスレッドには特別なヘッダー（COOP/COEP）が必要なので 1 本で動かす

export type YoloEngine = {
  meta: YoloMeta
  // カメラの今の絵で 1 回探す。前の処理がまだ終わっていなければ null
  detect: (video: HTMLVideoElement) => Promise<{ dets: Detection[]; ms: number } | null>
}

export async function loadYolo(base = '/models/svg-yolo'): Promise<YoloEngine> {
  // ① 設定ファイル（クラス名など）。無いと Firebase は index.html を返すので、JSON として読めるかで判断
  let meta: YoloMeta
  try {
    const res = await fetch(base + '.json', { cache: 'no-cache' })
    meta = parseMeta(await res.json())
  } catch {
    throw new Error('モデルの設定ファイル（svg-yolo.json）が見つかりません')
  }

  // ② モデル本体
  const session = await ort.InferenceSession.create(base + '.onnx', {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  })
  const inputName = session.inputNames[0]
  const outputName = session.outputNames[0]
  if (!inputName || !outputName) throw new Error('モデルの入出力が見つかりません')

  const size = meta.imgsz
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const g = canvas.getContext('2d', { willReadFrequently: true })
  if (!g) throw new Error('キャンバスが使えません')
  let busy = false

  return {
    meta,
    async detect(video) {
      if (busy || !video.videoWidth || !video.videoHeight) return null
      busy = true
      try {
        const t0 = performance.now()
        // レターボックス：縦横比を保って縮め、余白は灰色（Ultralytics と同じ 114）
        const lb = letterbox(video.videoWidth, video.videoHeight, size)
        g.fillStyle = 'rgb(114, 114, 114)'
        g.fillRect(0, 0, size, size)
        g.drawImage(video, lb.padX, lb.padY, lb.newW, lb.newH)
        const input = new ort.Tensor('float32', toInput(g.getImageData(0, 0, size, size).data, size), [1, 3, size, size])
        const out = await session.run({ [inputName]: input })
        const o = out[outputName]
        if (!o) throw new Error('モデルの出力がありません')
        const dets = decodeYolo(o.data as Float32Array, o.dims, lb, { conf: 0.5 })
        input.dispose()
        o.dispose()
        return { dets, ms: performance.now() - t0 }
      } finally {
        busy = false
      }
    },
  }
}
