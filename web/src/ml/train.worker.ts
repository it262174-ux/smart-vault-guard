// 学習は重いので、画面とは別のスレッド（Web Worker）で行う
// → 学習中もカメラの見張り（heartbeat）が止まらない
import { createNet, paramCount, toJSON, train, type EpochStats, type NetJSON } from './cnn'

export type TrainRequest = {
  xs: Float32Array // N × 3 × 32 × 32
  ys: Uint8Array // 1 = ある, 0 = ない
  seed: number
}

export type TrainMessage =
  | { type: 'progress'; stats: EpochStats }
  | {
      type: 'done'
      model: NetJSON
      best: EpochStats
      params: number
      trainCount: number
      valCount: number
      ms: number
    }
  | { type: 'error'; message: string }

const send = (m: TrainMessage) => self.postMessage(m)

self.onmessage = (e: MessageEvent<TrainRequest>) => {
  const t0 = performance.now()
  try {
    const { xs, ys, seed } = e.data
    const net = createNet(seed)
    const res = train(net, xs, ys, {
      seed,
      onEpoch: (stats) => send({ type: 'progress', stats }),
    })
    send({
      type: 'done',
      model: toJSON(net),
      best: res.best,
      params: paramCount(net),
      trainCount: res.trainCount,
      valCount: res.valCount,
      ms: Math.round(performance.now() - t0),
    })
  } catch (err) {
    send({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}
