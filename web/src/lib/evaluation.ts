// 5e 評価：50 回テストの「判定」と「集計」（画面から切り離した純粋な関数。npm test で確かめる）

export type Kind = 'THEFT' | 'MOVE' | 'TOUCH' | 'PASS' | 'LIGHT'

// 棚スマホの見張り（useItemGuard）が記録する出来事
export type GuardEvent = {
  t: number
  type: 'absent' | 'present' | 'alarm' | 'moved' | 'recovered'
  id: string
}

export type Plan = {
  kind: Kind
  n: number
  title: string
  expect: string
  how: string // {item} は備品名に置きかえる
  windowMs: number // この時間だけ様子を見る
  needsItem: boolean
}

export const PLAN: Plan[] = [
  { kind: 'THEFT', n: 20, title: '盗難', expect: 'アラームが鳴る', how: '「{item}」を手に取って、カメラに映らない所まで持って行く', windowMs: 20_000, needsItem: true },
  { kind: 'MOVE', n: 10, title: '場所違い', expect: 'アラームは鳴らない（場所違いと判定）', how: '「{item}」を、同じ棚の別の場所（カメラに映る所）に置く', windowMs: 20_000, needsItem: true },
  { kind: 'TOUCH', n: 10, title: '手でさわる', expect: 'アラームは鳴らない', how: '「{item}」に 2 秒ほど手を置いてから離す（動かさない）', windowMs: 15_000, needsItem: true },
  { kind: 'PASS', n: 5, title: '前を通る', expect: 'アラームは鳴らない', how: 'カメラと棚の間を、ふつうの速さで 1 回通り過ぎる', windowMs: 15_000, needsItem: false },
  { kind: 'LIGHT', n: 5, title: '明るさの変化', expect: '盗難アラームは鳴らない', how: '部屋の電気を 3 秒消して、またつける', windowMs: 20_000, needsItem: false },
]
export const TOTAL = PLAN.reduce((s, p) => s + p.n, 0)

// 通し番号（0 から）→ どのテストの何回目か
export function trialAt(i: number): { plan: Plan; nth: number } | null {
  let rest = i
  for (const plan of PLAN) {
    if (rest < plan.n) return { plan, nth: rest }
    rest -= plan.n
  }
  return null
}

export type Result = {
  i: number
  kind: Kind
  item: string | null
  ok: boolean
  note: string
  latencyMs: number | null // 「ない」と気づいてから、アラーム（または場所違い）まで
  at: number
}

export type Verdict = { done: false } | { done: true; ok: boolean; note: string; latencyMs: number | null }

// 開始（t0）からの出来事を見て、結果が決まったかどうか
export function judge(plan: Plan, events: GuardEvent[], t0: number, now: number, targetId: string | null): Verdict {
  const ev = events.filter((e) => e.t >= t0)
  const alarms = ev.filter((e) => e.type === 'alarm')
  const firstAbsent = (id: string | null, before: number) => ev.find((e) => e.type === 'absent' && e.id === id && e.t <= before)
  const timeUp = now - t0 >= plan.windowMs

  if (plan.kind === 'THEFT') {
    const hit = alarms.find((e) => e.id === targetId)
    if (hit) {
      const a = firstAbsent(targetId, hit.t)
      return { done: true, ok: true, note: '検知', latencyMs: a ? hit.t - a.t : null }
    }
    if (alarms.length > 0) return { done: true, ok: false, note: '別の備品でアラーム', latencyMs: null }
    if (timeUp) return { done: true, ok: false, note: '見逃し（鳴らなかった）', latencyMs: null }
    return { done: false }
  }

  // 盗難以外：アラームが 1 回でも鳴ったら誤報
  if (alarms.length > 0) return { done: true, ok: false, note: '誤報（盗難アラーム）', latencyMs: null }
  if (!timeUp) return { done: false }
  if (plan.kind === 'MOVE') {
    const m = ev.find((e) => e.type === 'moved' && e.id === targetId)
    if (m) {
      const a = firstAbsent(targetId, m.t)
      return { done: true, ok: true, note: '場所違いと判定', latencyMs: a ? m.t - a.t : null }
    }
    return { done: true, ok: true, note: 'アラームなし（場所違いの表示はなし）', latencyMs: null }
  }
  return { done: true, ok: true, note: 'アラームなし', latencyMs: null }
}

export type Summary = {
  rows: { kind: Kind; title: string; n: number; done: number; ok: number }[]
  theft: { n: number; detected: number; avgMs: number | null; maxMs: number | null }
  others: { n: number; falseAlarms: number }
  movedFlagged: number
  total: number
  ok: number
}

export function summarize(results: Result[]): Summary {
  const rows = PLAN.map((p) => {
    const rs = results.filter((r) => r.kind === p.kind)
    return { kind: p.kind, title: p.title, n: p.n, done: rs.length, ok: rs.filter((r) => r.ok).length }
  })
  const theft = results.filter((r) => r.kind === 'THEFT')
  const times = theft.map((r) => r.latencyMs).filter((x): x is number => x !== null)
  const others = results.filter((r) => r.kind !== 'THEFT')
  return {
    rows,
    theft: {
      n: theft.length,
      detected: theft.filter((r) => r.ok).length,
      avgMs: times.length ? Math.round(times.reduce((s, x) => s + x, 0) / times.length) : null,
      maxMs: times.length ? Math.max(...times) : null,
    },
    others: { n: others.length, falseAlarms: others.filter((r) => !r.ok).length },
    movedFlagged: results.filter((r) => r.kind === 'MOVE' && r.note === '場所違いと判定').length,
    total: results.length,
    ok: results.filter((r) => r.ok).length,
  }
}

const TITLE: Record<Kind, string> = Object.fromEntries(PLAN.map((p) => [p.kind, p.title])) as Record<Kind, string>

// 表計算ソフトに貼れる形（備品名などにカンマや " があっても崩れないように）
export function toCSV(results: Result[]): string {
  const q = (s: string) => (/[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s)
  const head = '回,テスト,備品,結果,内容,アラームまで(秒),日時'
  const lines = results.map((r) =>
    [
      String(r.i + 1),
      TITLE[r.kind],
      r.item ?? '',
      r.ok ? '成功' : '失敗',
      r.note,
      r.latencyMs === null ? '' : (r.latencyMs / 1000).toFixed(1),
      new Date(r.at).toLocaleString('ja-JP'),
    ].map(q).join(','),
  )
  return [head, ...lines].join('\n')
}
