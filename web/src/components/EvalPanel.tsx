import { useEffect, useRef, useState } from 'react'
import type { ShelfItem } from './ShelfSlots'
import type { ItemGuard } from './ShelfGuard'
import { PLAN, TOTAL, judge, summarize, toCSV, trialAt, type Result } from '../lib/evaluation'
import { Icon } from './Icon'

// 5e 評価：50 回テスト（棚スマホの画面で、1 回ずつ「開始」を押して結果を自動で記録する）
const KEY = 'svg-eval-v1'

function load(): Result[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}
function save(rs: Result[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(rs))
  } catch {
    /* 保存できなくても画面の結果は残る */
  }
}
const sec = (ms: number | null) => (ms === null ? '—' : (ms / 1000).toFixed(1) + ' 秒')
const pct = (a: number, b: number) => (b === 0 ? '—' : Math.round((a / b) * 100) + '%')

type Run = { t0: number; i: number; target: ShelfItem | null }

export function EvalPanel({ g, slots, cameraOn }: { g: ItemGuard; slots: ShelfItem[]; cameraOn: boolean }) {
  const [results, setResults] = useState<Result[]>(load)
  const [run, setRun] = useState<Run | null>(null)
  const [now, setNow] = useState(Date.now())
  const [quiet, setQuiet] = useState(true)
  const [msg, setMsg] = useState('')
  const gRef = useRef(g)
  gRef.current = g

  const next = results.length
  const trial = trialAt(next)
  const target = trial && trial.plan.needsItem && slots.length > 0 ? (slots[trial.nth % slots.length] ?? null) : null

  // 観察中：0.25 秒ごとに見張りの出来事を調べて、結果が決まったら記録する
  useEffect(() => {
    if (!run) return
    const plan = trialAt(run.i)!.plan
    const timer = setInterval(() => {
      const t = Date.now()
      setNow(t)
      const gg = gRef.current
      if (quiet && gg.sounding) gg.mute() // 評価中はサイレンを止める（記録はそのまま）
      const v = judge(plan, gg.events.current, run.t0, t, run.target?.id ?? null)
      if (!v.done) return
      const r: Result = { i: run.i, kind: plan.kind, item: run.target?.display_name ?? null, ok: v.ok, note: v.note, latencyMs: v.latencyMs, at: t }
      setResults((rs) => {
        const out = [...rs.filter((x) => x.i !== r.i), r].sort((a, b) => a.i - b.i)
        save(out)
        return out
      })
      setRun(null)
    }, 250)
    return () => clearInterval(timer)
  }, [run, quiet])

  // 次のテストを始められるか（全部の備品が定位置に「ある」こと）
  const notBack = slots.filter((it) => g.statusOf(it) !== 'PRESENT' || g.alarmIds.includes(it.id) || g.movedIds.includes(it.id))
  const why = !cameraOn
    ? 'カメラを開始してください'
    : !g.armed
      ? '警備モードを ON にしてください'
      : slots.length === 0
        ? '先に備品の枠を作ってください'
        : notBack.length > 0
          ? `「${notBack.map((x) => x.display_name).join('」「')}」を元の場所に戻してください（「ある」に戻るまで数秒かかります）`
          : ''

  function start() {
    setMsg('')
    setRun({ t0: Date.now(), i: next, target })
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(toCSV(results))
      setMsg('CSV をコピーしました。スプレッドシートに貼り付けてください。')
    } catch {
      setMsg('コピーできませんでした')
    }
  }
  function undo() {
    const out = results.slice(0, -1)
    setResults(out)
    save(out)
  }
  function clearAll() {
    if (!window.confirm('評価の結果を全部消しますか？')) return
    setResults([])
    save([])
  }

  const s = summarize(results)
  const last = results[results.length - 1]
  const left = run ? Math.max(0, Math.ceil((trialAt(run.i)!.plan.windowMs - (now - run.t0)) / 1000)) : 0
  const how = (t: NonNullable<ReturnType<typeof trialAt>>, item: ShelfItem | null) => t.plan.how.replace('{item}', item?.display_name ?? '備品')

  return (
    <section className="card stack">
      <div className="row spread">
        <h2 style={{ margin: 0 }}>
          <Icon name="flask" />
          評価（50 回テスト）
        </h2>
        <span className="badge present">
          {results.length} / {TOTAL}
        </span>
      </div>
      <p className="muted small">
        1 回ずつ「開始」を押してから、書いてあるとおりに動いてください。アラームが鳴ったか・鳴らなかったかを自動で記録します。結果はこのスマホに保存されます。
      </p>

      {trial ? (
        <div className="stack" style={{ padding: 12, borderRadius: 12, border: '2px solid var(--line)' }}>
          <p style={{ margin: 0 }}>
            <b>
              第 {next + 1} 回：{trial.plan.title}
            </b>
            <span className="muted small">（{trial.nth + 1} / {trial.plan.n}）</span>
          </p>
          <p style={{ margin: 0, fontSize: 18 }}>{how(trial, run ? run.target : target)}</p>
          <p className="small" style={{ margin: 0 }}>
            期待する結果：{trial.plan.expect}
          </p>
          {run ? (
            <div className="row spread">
              <span className="badge borrowed">観察中… あと {left} 秒</span>
              <button className="secondary" onClick={() => setRun(null)}>
                中止
              </button>
            </div>
          ) : (
            <button onClick={start} disabled={why !== ''}>
              開始
            </button>
          )}
          {!run && why && <p className="small error" style={{ margin: 0 }}>{why}</p>}
        </div>
      ) : (
        <p>
          <b>50 回すべて終わりました。</b>下の結果をコピーしてください。
        </p>
      )}

      {last && !run && (
        <p className="small" style={{ margin: 0 }}>
          前回（第 {last.i + 1} 回）：
          <span className={'badge ' + (last.ok ? 'present' : 'missing')}>{last.ok ? '成功' : '失敗'}</span> {last.note}
          {last.latencyMs !== null && `（${sec(last.latencyMs)}）`}
        </p>
      )}

      <table>
        <thead>
          <tr>
            <th>テスト</th>
            <th>回数</th>
            <th>成功</th>
            <th>率</th>
          </tr>
        </thead>
        <tbody>
          {s.rows.map((r) => (
            <tr key={r.kind}>
              <td>{r.title}</td>
              <td>
                {r.done} / {r.n}
              </td>
              <td>{r.ok}</td>
              <td>{pct(r.ok, r.done)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="stats">
        <div>
          <span>盗難の検知率</span>
          <b>{pct(s.theft.detected, s.theft.n)}</b>
        </div>
        <div>
          <span>誤報</span>
          <b>
            {s.others.falseAlarms} / {s.others.n} 回
          </b>
        </div>
        <div>
          <span>アラームまで（平均）</span>
          <b>{sec(s.theft.avgMs)}</b>
        </div>
        <div>
          <span>アラームまで（最大）</span>
          <b>{sec(s.theft.maxMs)}</b>
        </div>
      </div>
      <p className="muted small" style={{ margin: 0 }}>
        「アラームまで」＝ AI が「ない」と気づいてから、サーバーに盗難を記録するまで。場所違いと判定できた回数：{s.movedFlagged} / {PLAN.find((p) => p.kind === 'MOVE')?.n ?? 0}
      </p>

      <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
        <input type="checkbox" checked={quiet} onChange={(e) => setQuiet(e.target.checked)} /> 評価中はサイレンを鳴らさない（記録・写真はふだんどおり）
      </label>
      <div className="row">
        <button className="secondary" onClick={() => void copy()} disabled={results.length === 0}>
          結果をコピー（CSV）
        </button>
        <button className="secondary" onClick={undo} disabled={results.length === 0 || run !== null}>
          最後の 1 回を消す
        </button>
        <button className="secondary" onClick={clearAll} disabled={results.length === 0 || run !== null}>
          全部消す
        </button>
      </div>
      {msg && <p className="small">{msg}</p>}
      <p className="muted small" style={{ margin: 0 }}>
        盗難テストでは本物と同じように写真 3 枚を記録します（1 時間に 60 枚まで。超えた分は写真なしで記録）。管理画面の「アラームの記録」にも残ります。
      </p>
    </section>
  )
}
