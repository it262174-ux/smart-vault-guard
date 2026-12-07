// 5e 評価の判定と集計のテスト（npm test）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PLAN, TOTAL, judge, summarize, toCSV, trialAt, type GuardEvent, type Result } from '../src/lib/evaluation.ts'

const plan = (k: string) => PLAN.find((p) => p.kind === k)!
const ev = (t: number, type: GuardEvent['type'], id = 'a'): GuardEvent => ({ t, type, id })

test('50 回の内訳と通し番号', () => {
  assert.equal(TOTAL, 50)
  assert.equal(trialAt(0)!.plan.kind, 'THEFT')
  assert.equal(trialAt(19)!.nth, 19)
  assert.equal(trialAt(20)!.plan.kind, 'MOVE')
  assert.equal(trialAt(49)!.plan.kind, 'LIGHT')
  assert.equal(trialAt(50), null)
})

test('盗難：アラームが鳴れば検知、時間は「ない」からアラームまで', () => {
  const v = judge(plan('THEFT'), [ev(500, 'absent'), ev(1000, 'absent', 'b'), ev(5200, 'alarm')], 0, 6000, 'a')
  assert.deepEqual(v, { done: true, ok: true, note: '検知', latencyMs: 4700 })
})

test('盗難：時間内に鳴らなければ見逃し、鳴る前はまだ決まらない', () => {
  assert.deepEqual(judge(plan('THEFT'), [ev(500, 'absent')], 0, 10_000, 'a'), { done: false })
  const v = judge(plan('THEFT'), [ev(500, 'absent')], 0, 20_000, 'a')
  assert.equal(v.done && v.ok, false)
  assert.equal(v.done && v.note, '見逃し（鳴らなかった）')
})

test('盗難：別の備品で鳴ったら失敗。開始より前の出来事は数えない', () => {
  const v = judge(plan('THEFT'), [ev(3000, 'alarm', 'b')], 1000, 4000, 'a')
  assert.equal(v.done && v.note, '別の備品でアラーム')
  assert.deepEqual(judge(plan('THEFT'), [ev(500, 'alarm', 'a')], 1000, 4000, 'a'), { done: false })
})

test('場所違い：アラームなしで最後まで見て、場所違いの判定と時間を記録', () => {
  const evs = [ev(1000, 'absent'), ev(5500, 'moved'), ev(8500, 'moved')]
  assert.deepEqual(judge(plan('MOVE'), evs, 0, 10_000, 'a'), { done: false }) // 途中では決めない
  assert.deepEqual(judge(plan('MOVE'), evs, 0, 20_000, 'a'), { done: true, ok: true, note: '場所違いと判定', latencyMs: 4500 })
})

test('場所違い・さわる・通る・明るさ：アラームが鳴ったら誤報', () => {
  for (const k of ['MOVE', 'TOUCH', 'PASS', 'LIGHT']) {
    const v = judge(plan(k), [ev(4000, 'alarm', 'z')], 0, 5000, 'a')
    assert.equal(v.done && v.ok, false, k)
    assert.equal(v.done && v.note, '誤報（盗難アラーム）', k)
  }
  const ok = judge(plan('TOUCH'), [ev(1000, 'absent'), ev(3000, 'present')], 0, 15_000, 'a')
  assert.deepEqual(ok, { done: true, ok: true, note: 'アラームなし', latencyMs: null })
})

test('集計と CSV', () => {
  const r = (i: number, kind: Result['kind'], ok: boolean, note: string, ms: number | null): Result => ({ i, kind, item: 'カップ, 青', ok, note, latencyMs: ms, at: 0 })
  const results = [r(0, 'THEFT', true, '検知', 4200), r(1, 'THEFT', true, '検知', 5000), r(2, 'THEFT', false, '見逃し（鳴らなかった）', null),
    r(20, 'MOVE', true, '場所違いと判定', 4500), r(30, 'TOUCH', false, '誤報（盗難アラーム）', null)]
  const s = summarize(results)
  assert.deepEqual(s.theft, { n: 3, detected: 2, avgMs: 4600, maxMs: 5000 })
  assert.deepEqual(s.others, { n: 2, falseAlarms: 1 })
  assert.equal(s.movedFlagged, 1)
  assert.equal(s.rows[0]?.done, 3)
  const csv = toCSV(results).split('\n')
  assert.equal(csv.length, 6)
  assert.match(csv[1] ?? '', /^1,盗難,"カップ, 青",成功,検知,4\.2,/)
})
