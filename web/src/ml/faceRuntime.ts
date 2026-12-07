// ============================================================
// ブラウザの中で顔認証のモデル（YuNet・SFace）を動かす
//   このファイルは必要になったときだけ読み込む（最初の画面を重くしない）
// ============================================================
import { ort } from './ort'
import {
  FACE_SIZE, YUNET_SIZE, decodeYunet, normalize, similarityTransform, toSfaceInput, toYunetInput, unscaleFace, yunetScale,
  type Face, type YunetOutputs,
} from './face'

export type FaceEngine = {
  // 今の絵で顔を探す（前の処理がまだなら null）。座標は映像そのもののピクセル
  detect: (video: HTMLVideoElement) => Promise<{ faces: Face[]; width: number; height: number; ms: number } | null>
  // 顔をまっすぐにして 128 個の数字（長さ 1）にする
  embed: (video: HTMLVideoElement, face: Face) => Promise<Float32Array>
}

// 640×640 の左上に縮めて置き（余白は黒）、YuNet の入力にする
export function drawYunetInput(g: CanvasRenderingContext2D, source: CanvasImageSource, W: number, H: number) {
  const { scale, newW, newH } = yunetScale(W, H)
  g.setTransform(1, 0, 0, 1, 0, 0)
  g.fillStyle = '#000'
  g.fillRect(0, 0, YUNET_SIZE, YUNET_SIZE)
  g.drawImage(source, 0, 0, newW, newH)
  return { input: toYunetInput(g.getImageData(0, 0, YUNET_SIZE, YUNET_SIZE).data), scale }
}

// 5 点が型の位置に来るように、回転・拡大・移動して 112×112 に切り出し、SFace の入力にする
//   キャンバスの setTransform(a, b, c, d, e, f) は x' = a·x + c·y + e, y' = b·x + d·y + f
export function drawAligned(g: CanvasRenderingContext2D, source: CanvasImageSource, kps: Face['kps']) {
  const m = similarityTransform(kps)
  g.setTransform(1, 0, 0, 1, 0, 0)
  g.fillStyle = '#000'
  g.fillRect(0, 0, FACE_SIZE, FACE_SIZE)
  g.setTransform(m[0]!, m[3]!, m[1]!, m[4]!, m[2]!, m[5]!)
  g.drawImage(source, 0, 0)
  g.setTransform(1, 0, 0, 1, 0, 0)
  return toSfaceInput(g.getImageData(0, 0, FACE_SIZE, FACE_SIZE).data)
}

export async function loadFace(base = '/models/face'): Promise<FaceEngine> {
  const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' as const }
  let det: Awaited<ReturnType<typeof ort.InferenceSession.create>>
  let rec: Awaited<ReturnType<typeof ort.InferenceSession.create>>
  try {
    ;[det, rec] = await Promise.all([
      ort.InferenceSession.create(`${base}/yunet.onnx`, opts),
      ort.InferenceSession.create(`${base}/sface.onnx`, opts),
    ])
  } catch {
    throw new Error('顔認証のモデル（/models/face/yunet.onnx・sface.onnx）を読み込めません')
  }
  const detIn = det.inputNames[0]
  const recIn = rec.inputNames[0]
  const recOut = rec.outputNames[0]
  if (!detIn || !recIn || !recOut) throw new Error('顔認証のモデルの入出力が見つかりません')

  const dc = document.createElement('canvas')
  dc.width = YUNET_SIZE
  dc.height = YUNET_SIZE
  const dg = dc.getContext('2d', { willReadFrequently: true })
  const fc = document.createElement('canvas')
  fc.width = FACE_SIZE
  fc.height = FACE_SIZE
  const fg = fc.getContext('2d', { willReadFrequently: true })
  if (!dg || !fg) throw new Error('キャンバスが使えません')

  // 同じモデルを同時に 2 回動かさないように、順番に並べる
  let chain: Promise<unknown> = Promise.resolve()
  const inOrder = <T,>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn)
    chain = p.catch(() => undefined)
    return p
  }
  let detecting = false

  return {
    async detect(video) {
      const W = video.videoWidth
      const H = video.videoHeight
      if (detecting || !W || !H) return null
      detecting = true
      try {
        return await inOrder(async () => {
          const t0 = performance.now()
          const { input: data, scale } = drawYunetInput(dg, video, W, H)
          const input = new ort.Tensor('float32', data, [1, 3, YUNET_SIZE, YUNET_SIZE])
          const out = await det.run({ [detIn]: input })
          input.dispose()
          const outputs: YunetOutputs = {}
          for (const [name, t] of Object.entries(out)) {
            outputs[name] = t.data as Float32Array
          }
          const faces = decodeYunet(outputs, YUNET_SIZE, 0.6, 0.3).map((f) => unscaleFace(f, scale))
          for (const t of Object.values(out)) t.dispose()
          return { faces, width: W, height: H, ms: performance.now() - t0 }
        })
      } finally {
        detecting = false
      }
    },

    embed(video, face) {
      return inOrder(async () => {
        const input = new ort.Tensor('float32', drawAligned(fg, video, face.kps), [1, 3, FACE_SIZE, FACE_SIZE])
        const out = await rec.run({ [recIn]: input })
        input.dispose()
        const t = out[recOut]
        if (!t) throw new Error('顔の特徴が出力されませんでした')
        const v = normalize(t.data as Float32Array)
        t.dispose()
        return v
      })
    },
  }
}
