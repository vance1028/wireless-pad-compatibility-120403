import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { replayDocument } from '../src/replay.mjs'
import { VERDICT } from '../src/domain.mjs'

const doc = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'))

test('回放合成资料：三条周期判定与台架事实一致', () => {
  const b = replayDocument(doc)
  const byCycle = new Map(b.decisions.map((d) => [d.cycle, d]))

  assert.equal(byCycle.get(15).verdict, VERDICT.CONTINUE)
  assert.equal(byCycle.get(15).pad, 'P1')
  assert.equal(byCycle.get(15).coil, 'C11')

  const bad = byCycle.get(16)
  assert.equal(bad.verdict, VERDICT.HALT)
  assert.ok(bad.reasons.some((r) => r.code === 'LOSS_LIMIT_EXCEEDED'))
  assert.equal(bad.metrics.lossW, 0.95)
  assert.equal(bad.receiverId, 'R4')
  assert.equal(bad.episodeId, 'E2')

  assert.equal(byCycle.get(17).verdict, VERDICT.CONTINUE)
  assert.equal(byCycle.get(17).coil, 'C12')
})

test('迟来 R1 功率归属 E1，替换后的 R4 不继承旧测量', () => {
  const b = replayDocument(doc)
  const review = b.review()
  const late = review.lateAttributions.find((l) => l.receiver === 'R1' && l.cycle === 15)
  assert.ok(late)
  assert.equal(late.episodeId, 'E1')
  const r4rx = b.rx.find((r) => r.receiver === 'R4')
  assert.equal(r4rx._episodeId, 'E2')
  const r1rx = b.rx.find((r) => r.receiver === 'R1')
  assert.equal(r1rx._episodeId, 'E1')
  assert.equal(r1rx._late, true)
  assert.equal(b.quarantine.length, 0)
})

test('C11 禁止升档、请求/实际停止事实链与维护复查范围完整', () => {
  const b = replayDocument(doc)
  const c11 = b.coil('P1', 'C11')
  assert.equal(c11.blocked, true)
  assert.equal(c11.blockDecisionId, 'D2')
  assert.equal(c11.stopRequestedAt, 64)
  assert.equal(c11.stoppedAt, 74)
  assert.equal(c11.output, 'stopped')

  const p = b.review().prohibitions.find((x) => x.coilId === 'C11')
  assert.ok(p)
  assert.equal(p.currentlyBlocked, true)
  assert.equal(p.controlFacts.requestToActualTicks, 10)
  assert.equal(p.cause.witness.measuredLossW, 0.95)
  assert.equal(p.cause.witness.rx.receiver, 'R4')
  assert.deepEqual(p.nextAllowed.preferredOffsetBand, [0, 3])
  assert.equal(p.nextAllowed.maxProbeLevelW, 1.4)
  assert.ok(p.nextAllowed.conflictConstraints.some((c) => c.partnerCoil === 'C21' && c.window[0] === 40))
})

test('影响范围隔离：C12 与 P2/C21 窗口不受 C11 停止影响', () => {
  const b = replayDocument(doc)
  assert.equal(b.coil('P1', 'C12').blocked, false)
  const c12View = b.traveler().find((p) => p.padId === 'P1').coils.find((c) => c.coilId === 'C12')
  assert.equal(c12View.blocked, false)
  assert.equal(c12View.lastCycle.cycle, 17)

  const c21 = b.coil('P2', 'C21')
  assert.equal(c21.probeWindow.start, 61)
  assert.equal(c21.probeWindow.end, 75)
  // 资料没有 P2 遥测，台架不得编造 P2 判定
  assert.equal(b.decisions.some((d) => d.pad === 'P2'), false)
})

test('旅客视图：C11 停止后不送能；连接/历史实测被严格区分', () => {
  const b = replayDocument(doc)
  const p1 = b.traveler().find((p) => p.padId === 'P1')
  const c11 = p1.coils.find((c) => c.coilId === 'C11')
  assert.equal(c11.delivering, false)
  assert.equal(c11.status, 'halted')
  // 所有视图与复查结果可 JSON 序列化（供 HTTP API）
  assert.doesNotThrow(() => JSON.stringify(b.snapshot()))
})
