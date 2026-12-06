// サイレンと通知音（Web Audio API）
// ブラウザは「ユーザーが画面を押したとき」でないと音を出せないので、
// 「監視スタート」などのボタンで unlockAudio() を先に呼んでおく。

let ctx: AudioContext | null = null
let osc: OscillatorNode | null = null
let gain: GainNode | null = null
let sweep: ReturnType<typeof setInterval> | null = null

export function unlockAudio(): void {
  try {
    // iPhone のマナーモードでも鳴るようにする（Safari 16.4 以降）
    const nav = navigator as Navigator & { audioSession?: { type: string } }
    if (nav.audioSession) nav.audioSession.type = 'playback'
    ctx ??= new AudioContext()
    if (ctx.state === 'suspended') void ctx.resume()
  } catch {
    // 音を出せない端末では何もしない
  }
}

export function audioReady(): boolean {
  return ctx?.state === 'running'
}

// 「ウーウー」と上がり下がりする音を、止めるまで鳴らし続ける
export function startSiren(): void {
  unlockAudio()
  if (!ctx || osc) return
  const c = ctx
  const o = c.createOscillator()
  const g = c.createGain()
  o.type = 'sawtooth'
  g.gain.value = 0.5
  o.connect(g)
  g.connect(c.destination)
  const wave = () => {
    const t = c.currentTime
    o.frequency.cancelScheduledValues(t)
    o.frequency.setValueAtTime(650, t)
    o.frequency.linearRampToValueAtTime(1300, t + 0.45)
    o.frequency.linearRampToValueAtTime(650, t + 0.9)
  }
  wave()
  o.start()
  sweep = setInterval(wave, 900)
  osc = o
  gain = g
}

export function stopSiren(): void {
  if (sweep) clearInterval(sweep)
  sweep = null
  try {
    osc?.stop()
  } catch {
    // すでに止まっている
  }
  osc?.disconnect()
  gain?.disconnect()
  osc = null
  gain = null
}

export function sirenPlaying(): boolean {
  return osc !== null
}

// 管理画面用の短い「ピピピッ」
export function beep(times = 3): void {
  unlockAudio()
  const c = ctx
  if (!c) return
  for (let i = 0; i < times; i++) {
    const o = c.createOscillator()
    const g = c.createGain()
    o.type = 'square'
    o.frequency.value = 880
    g.gain.value = 0.25
    o.connect(g)
    g.connect(c.destination)
    const t = c.currentTime + i * 0.3
    o.start(t)
    o.stop(t + 0.15)
  }
}
