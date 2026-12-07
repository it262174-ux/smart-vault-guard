import { useEffect, useRef, useState, type RefObject } from 'react'
import { supabase } from '../lib/supabase'
import { meanEmbedding, yaw, type Face } from '../ml/face'
import type { FaceEngine } from '../ml/faceRuntime'
import { Icon } from './Icon'

// ---- 設定 ----
const TICK_MS = 250 // 顔を探す間隔
const MIN_FACE = 0.22 // 顔の幅が映像の 22% 以上（近くに立っている）
const FRONT = 0.12 // |向き| がこれ未満 = 正面
const TURNED = 0.35 // |向き| がこれ以上 = 横を向いた
const TURN_TIMEOUT_MS = 5000 // 横を向くまでの待ち時間
const MAX_TRIES = 2 // 2 回続けて横を向けなければ「写真・画面の疑い」
const SAMPLES = 3 // 正面の顔を 3 回測って平均
const RESULT_MS = 6000 // 結果を表示しておく時間

type Item = { id: string; display_name: string; class_name: string }
type Loan = { item: string; borrowed_at: string }
type Person = { display_name: string; role: string }
type BorrowResult = { item_id: string; display_name?: string; decision: string; reason: string }

export type Phase =
  | { kind: 'off' }
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'idle'; hint: string }
  | { kind: 'turn'; since: number }
  | { kind: 'front'; samples: Float32Array[] }
  | { kind: 'checking' }
  | { kind: 'ok'; ticket: string; person: Person; items: Item[]; loans: Loan[]; until: number }
  | { kind: 'borrowed'; person: Person; results: BorrowResult[] }
  | { kind: 'unknown' }
  | { kind: 'spoof' }
  | { kind: 'limit' }

const REASON: Record<string, string> = {
  ALLOW_LIST: '借りました',
  DENY_LIST: 'この備品は借りられません（明示的な拒否）',
  NOT_ALLOWED: 'この備品は借りられません',
  TIME: '今は借りられない時間です',
  MAX_ITEMS: '借りられる数の上限です',
  IN_USE: 'ほかの人が借りています',
  NO_POLICY: '貸出ルールがありません',
  NOT_FOUND: '備品が見つかりません',
}

// 入口スマホの顔認証：正面 → 横を向く（生体チェック）→ 正面 → 本人確認 → 借りる
export function useEntranceFace(videoRef: RefObject<HTMLVideoElement | null>, running: boolean, enabled: boolean) {
  const engineRef = useRef<FaceEngine | null>(null)
  const [phase, setPhaseState] = useState<Phase>({ kind: 'off' })
  const phaseRef = useRef<Phase>(phase)
  const [face, setFace] = useState<{ f: Face; W: number; H: number } | null>(null)
  const [ms, setMs] = useState<number | null>(null)
  const [picked, setPicked] = useState<string[]>([])
  const tries = useRef(0)
  const lostAt = useRef<number | null>(null)

  const setPhase = (p: Phase) => {
    phaseRef.current = p
    setPhaseState(p)
  }
  const toIdle = (hint = '顔をカメラに向けてください') => setPhase({ kind: 'idle', hint })

  // モデルを読み込む（約 10MB・最初の 1 回だけ）
  useEffect(() => {
    if (!enabled || !running || engineRef.current || phaseRef.current.kind === 'loading') return
    setPhase({ kind: 'loading' })
    import('../ml/faceRuntime')
      .then((m) => m.loadFace())
      .then((engine) => {
        engineRef.current = engine
        toIdle()
      })
      .catch((e: unknown) => setPhase({ kind: 'error', message: e instanceof Error ? e.message : String(e) }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, running])

  // 結果の画面は、しばらくしたら最初に戻す
  useEffect(() => {
    const k = phase.kind
    if (k !== 'borrowed' && k !== 'unknown' && k !== 'spoof' && k !== 'limit' && k !== 'ok') return
    const wait = k === 'ok' ? Math.max(0, phase.until - Date.now()) : RESULT_MS
    const timer = setTimeout(() => {
      setPicked([])
      toIdle()
    }, wait)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase])

  async function identify(samples: Float32Array[], liveness: boolean) {
    setPhase({ kind: 'checking' })
    const embedding = Array.from(meanEmbedding(samples))
    const { data, error } = await supabase.rpc('identify_face', { p_embedding: embedding, p_liveness: liveness })
    tries.current = 0
    if (error) {
      if (error.code === '54000') setPhase({ kind: 'limit' })
      else setPhase({ kind: 'error', message: '本人確認に失敗しました：' + error.message })
      return
    }
    const r = data as { result: string; ticket?: string; person?: Person; items?: Item[]; loans?: Loan[] }
    if (r.result === 'OK' && r.ticket && r.person) {
      setPicked([])
      setPhase({ kind: 'ok', ticket: r.ticket, person: r.person, items: r.items ?? [], loans: r.loans ?? [], until: Date.now() + 85_000 })
    } else if (r.result === 'SPOOF') {
      setPhase({ kind: 'spoof' })
    } else {
      setPhase({ kind: 'unknown' })
    }
  }

  // ---- 顔を探すループ ----
  useEffect(() => {
    if (!enabled || !running) return
    let ticking = false // 前の回の処理（顔の特徴の計算など）が終わるまで次を始めない
    const tick = async () => {
      const engine = engineRef.current
      const video = videoRef.current
      const p = phaseRef.current
      if (!engine || !video || (p.kind !== 'idle' && p.kind !== 'turn' && p.kind !== 'front')) return
      const r = await engine.detect(video)
      if (!r) return
      setMs(Math.round(r.ms))
      // いちばん大きい顔
      const big = r.faces.filter((f) => f.w >= r.width * MIN_FACE)
      const f = [...r.faces].sort((a, b) => b.w * b.h - a.w * a.h)[0]
      setFace(f ? { f, W: r.width, H: r.height } : null)
      const now = Date.now()
      const cur = phaseRef.current // await のあいだに変わっているかもしれない

      if (!f || big.length === 0) {
        lostAt.current ??= now
        if (cur.kind !== 'idle' && now - lostAt.current > 1500) toIdle()
        else if (cur.kind === 'idle') toIdle(f ? 'もう少し近づいてください' : '顔をカメラに向けてください')
        return
      }
      lostAt.current = null
      if (big.length > 1) {
        toIdle('1 人ずつお願いします')
        return
      }
      const y = yaw(f)

      if (cur.kind === 'idle') {
        if (Math.abs(y) >= FRONT) toIdle('正面を向いてください')
        else setPhase({ kind: 'turn', since: now })
      } else if (cur.kind === 'turn') {
        if (Math.abs(y) >= TURNED) {
          tries.current = 0
          setPhase({ kind: 'front', samples: [] }) // 生体チェック OK → 正面に戻ってもらう
        } else if (now - cur.since > TURN_TIMEOUT_MS) {
          tries.current++
          if (tries.current >= MAX_TRIES) {
            // 何度言っても横を向かない → 写真や画面の疑い（記録する）
            const v = await engine.embed(video, f)
            await identify([v], false)
          } else {
            toIdle('顔を左右どちらかに向けてから、正面に戻してください')
          }
        }
      } else if (cur.kind === 'front') {
        if (Math.abs(y) >= FRONT) return // まだ横を向いている
        const v = await engine.embed(video, f)
        const samples = [...cur.samples, v]
        if (samples.length >= SAMPLES) await identify(samples, true)
        else setPhase({ kind: 'front', samples })
      }
    }
    const timer = setInterval(() => {
      if (ticking) return
      ticking = true
      tick()
        .catch((e: unknown) => setPhase({ kind: 'error', message: e instanceof Error ? e.message : String(e) }))
        .finally(() => {
          ticking = false
        })
    }, TICK_MS)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, running, videoRef])

  async function borrow() {
    const p = phaseRef.current
    if (p.kind !== 'ok' || picked.length === 0) return
    setPhase({ kind: 'checking' })
    const { data, error } = await supabase.rpc('borrow_items', { p_ticket: p.ticket, p_item_ids: picked })
    setPicked([])
    if (error) {
      setPhase({ kind: 'error', message: error.code === '42501' ? '時間切れです。もう一度顔を見せてください' : error.message })
      setTimeout(() => toIdle(), RESULT_MS)
      return
    }
    const r = data as { results: BorrowResult[] }
    setPhase({ kind: 'borrowed', person: p.person, results: r.results })
  }

  return {
    phase,
    face,
    ms,
    picked,
    toggle: (id: string) => setPicked((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id])),
    borrow,
    cancel: () => {
      setPicked([])
      toIdle()
    },
    retry: () => {
      engineRef.current = null
      setPhase({ kind: 'off' })
    },
  }
}

export type EntranceFace = ReturnType<typeof useEntranceFace>

// 映像の上：楕円のガイドと、見つけた顔の枠（映像を鏡のように反転しているので枠も反転）
export function FaceOverlay({ e }: { e: EntranceFace }) {
  const f = e.face
  const k = e.phase.kind
  const color = k === 'turn' || k === 'front' ? ' active' : ''
  return (
    <div className="face-overlay">
      <div className={'face-guide' + color} />
      {f && (
        <div
          className={'face-box' + color}
          style={{
            left: `${(1 - (f.f.x + f.f.w) / f.W) * 100}%`,
            top: `${(f.f.y / f.H) * 100}%`,
            width: `${(f.f.w / f.W) * 100}%`,
            height: `${(f.f.h / f.H) * 100}%`,
          }}
        />
      )}
    </div>
  )
}

// 映像のすぐ下の、大きな案内
export function FaceInstruction({ e }: { e: EntranceFace }) {
  const p = e.phase
  const text =
    p.kind === 'loading' ? '顔認証の準備中…（初回は約 10MB 読み込みます）'
    : p.kind === 'idle' ? p.hint
    : p.kind === 'turn' ? '← 顔を左か右に向けてください →'
    : p.kind === 'front' ? 'そのまま正面を向いてください'
    : p.kind === 'checking' ? '確認中…'
    : p.kind === 'unknown' ? '登録されていない顔です。マスク・帽子を外して、もう一度お願いします'
    : p.kind === 'spoof' ? '写真や画面では認証できません（記録しました）'
    : p.kind === 'limit' ? '試行回数が多すぎます。1 分待ってください'
    : p.kind === 'error' ? p.message
    : ''
  if (!text) return null
  const tone = p.kind === 'unknown' || p.kind === 'spoof' || p.kind === 'limit' || p.kind === 'error' ? ' bad' : p.kind === 'turn' ? ' go' : ''
  return <div className={'face-instruction' + tone}>{text}</div>
}

// 本人確認のあとの画面（借りる）
export function EntrancePanel({ e }: { e: EntranceFace }) {
  const p = e.phase
  const ref = useRef<HTMLElement>(null)
  // 本人確認が終わったら、この画面までスクロール（終わったらカメラに戻る）
  useEffect(() => {
    if (p.kind === 'ok' || p.kind === 'borrowed') ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    else if (p.kind === 'idle') window.scrollTo({ top: 0, behavior: 'smooth' })
  }, [p.kind])
  return (
    <section className="card stack" ref={ref}>
      <h2>
        <Icon name="scanFace" />
        入口（顔認証で貸出）
      </h2>
      <p className="muted small">
        <Icon name="lock" size={14} /> 顔の写真は保存しません。顔の特徴（128 個の数字）だけで本人確認します。登録・削除は管理者に申し出てください。
      </p>
      {e.ms !== null && <p className="muted small">顔の検出 1 回 {e.ms} ms</p>}
      {p.kind === 'error' && (
        <button className="secondary" onClick={e.retry}>
          もう一度読み込む
        </button>
      )}

      {p.kind === 'ok' && (
        <>
          <p className="greeting">
            {p.person.display_name} さん、こんにちは（{p.person.role === 'TEACHER' ? '先生' : p.person.role === 'ADMIN' ? '管理者' : '学生'}）
          </p>
          {p.loans.length > 0 && (
            <p className="small">
              借りている物：{p.loans.map((l) => l.item).join('、')}（返すときは棚の定位置に戻すだけ）
            </p>
          )}
          {p.items.length === 0 ? (
            <p className="muted">今借りられる備品はありません。</p>
          ) : (
            <>
              <p className="small">借りる備品を選んでください</p>
              <div className="pick-grid">
                {p.items.map((it) => (
                  <button key={it.id} className={e.picked.includes(it.id) ? 'pick on' : 'pick'} onClick={() => e.toggle(it.id)}>
                    {e.picked.includes(it.id) ? '✓ ' : ''}
                    {it.display_name}
                  </button>
                ))}
              </div>
            </>
          )}
          <div className="row">
            <button onClick={() => void e.borrow()} disabled={e.picked.length === 0}>
              借りる
            </button>
            <button className="secondary" onClick={e.cancel}>
              やめる
            </button>
          </div>
        </>
      )}

      {p.kind === 'borrowed' && (
        <>
          <p className="greeting">{p.person.display_name} さん</p>
          <ul className="result-list">
            {p.results.map((r) => (
              <li key={r.item_id} className={r.decision === 'ALLOW' ? 'ok' : 'error'}>
                {r.decision === 'ALLOW' ? '✓' : '✗'} {r.display_name ?? '備品'}：{REASON[r.reason] ?? r.reason}
              </li>
            ))}
          </ul>
          <p className="muted small">返すときは、棚の定位置に戻すだけで自動で返却されます。</p>
        </>
      )}
    </section>
  )
}
