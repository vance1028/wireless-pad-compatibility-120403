import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Lab } from '../src/lab.mjs'
import { DeviceSimulator, sampleCleanCurve } from '../src/simulator.mjs'
import { VERDICT } from '../src/domain.mjs'

const doc = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'))

function newLab(seed = 42) {
  return new Lab(doc, { seed })
}

test('模拟器干净居中摆放的测量落在 C21 参考包络内', () => {
  const sim = new DeviceSimulator(doc, { seed: 1 })
  sim.attach({ receiverId: 'R', kind: 'new', padId: 'P2', x: 1, y: 0 })
  const { tx, rx, physics } = sim.measure({ padId: 'P2', coilId: 'C21', levelW: 1.3, t: 10 })
  const band = doc.cleanReference.find((r) => r.coil === 'C21')
  assert.ok(tx.qualityFactor >= band.quality[0] - 1 && tx.qualityFactor <= band.quality[1] + 1)
  assert.ok(physics.lossW > 0 && physics.lossW < band.loss[1] + 0.25)
  assert.ok(rx.rxWatts > 0.8)
  assert.ok(Math.abs(rx.estimatedOffset.mm - 1) < 0.4)
})

test('sampleCleanCurve 对超出覆盖的偏移外推且单调恶化', () => {
  const bands = doc.cleanReference.filter((r) => r.coil === 'C21')
  const center = sampleCleanCurve(bands, 1, () => 0.5)
  const far = sampleCleanCurve(bands, 9, () => 0.5)
  assert.ok(far.lossBase > center.lossBase)
  assert.ok(far.quality < center.quality)
  assert.equal(far.extrapolated, true)
})

test('完整办理链：偏心试探→调整向量→对中通过→充电真实供能', () => {
  const lab = newLab()
  lab.attach({ receiverId: 'R9', kind: 'new', model: 'NX', padId: 'P2', x: 6, y: 2, at: 44 })

  const linkedView = lab.bench.traveler().find((p) => p.padId === 'P2').coils.find((c) => c.coilId === 'C21')
  assert.equal(linkedView.delivering, false)

  const p1 = lab.probe({ padId: 'P2', coilId: 'C21', levelW: 0.9, at: 45, duration: 6 })
  assert.equal(p1.decision.verdict, VERDICT.PROBE)
  assert.ok(p1.decision.reasons.some((r) => r.code === 'OFFSET_OUTSIDE_REFERENCE'))
  assert.deepEqual(p1.decision.guidance.actions.find((a) => a.type === 'recenter')?.dx, -6)

  lab.move('R9', 2, 1, { at: 55 })
  const p2 = lab.probe({ padId: 'P2', coilId: 'C21', levelW: 0.9, at: 56, duration: 6 })
  assert.equal(p2.decision.verdict, VERDICT.CONTINUE)

  const ch = lab.charge({ padId: 'P2', coilId: 'C21', levelW: 1.3, at: 63 })
  assert.equal(ch.ok, true)
  assert.equal(ch.decision.verdict, VERDICT.CONTINUE)
  assert.ok(ch.decision.metrics.rxWatts > 0.9)
  const view = lab.bench.traveler().find((p) => p.padId === 'P2').coils.find((c) => c.coilId === 'C21')
  assert.equal(view.deliveringNow, true)
})

test('冲突窗口内 C11 并发试探被拒并建议 C12；旧款 C12 可继续且不影响 P2', () => {
  const lab = newLab()
  lab.attach({ receiverId: 'R9', kind: 'new', padId: 'P2', x: 1, y: 0, at: 44 })
  lab.probe({ padId: 'P2', coilId: 'C21', at: 45, duration: 6 }) // 窗口 [45,51]

  lab.attach({ receiverId: 'R7', kind: 'old', model: 'OLD', padId: 'P1', x: 0.5, y: 0, at: 47 })
  const denied = lab.probe({ padId: 'P1', coilId: 'C11', at: 48, duration: 6 })
  assert.equal(denied.ok, false)
  assert.equal(denied.check.reason, 'conflict-window')
  assert.equal(denied.check.suggestion, 'C12')

  const c12 = lab.probe({ padId: 'P1', coilId: 'C12', levelW: 0.9, at: 49, duration: 6 })
  assert.equal(c12.ok, true)
  assert.equal(c12.decision.verdict, VERDICT.CONTINUE)
  assert.ok(c12.decision.boundedRx.rxLow > 0)
  // 旧接收器只有能量进入，没有 rxWatts
  const rxEvents = lab.bench.rx.filter((r) => r.receiver === 'R7')
  assert.ok(rxEvents.some((r) => r.energyEntering === true && r.rxWatts == null))
})

test('放置金属物后重新办理 → HALT、闭环停档事实、维护范围与影响隔离', () => {
  const lab = newLab()
  lab.attach({ receiverId: 'R9', kind: 'new', padId: 'P2', x: 2, y: 1, at: 44 })
  lab.probe({ padId: 'P2', coilId: 'C21', at: 45, duration: 6 })
  lab.charge({ padId: 'P2', coilId: 'C21', levelW: 1.3, at: 50 })
  // P1/C12 同时确认并保持供能
  lab.attach({ receiverId: 'R7', kind: 'old', padId: 'P1', x: 0, y: 0, at: 47 })
  lab.probe({ padId: 'P1', coilId: 'C12', at: 49, duration: 6 })
  lab.charge({ padId: 'P1', coilId: 'C12', levelW: 1.3, at: 52 })

  lab.setObject('R9', 'metal', { at: 66 })
  const rp = lab.reprocess('P2', 'C21', { receiverId: 'R9', levelW: 0.9, at: 67 })
  assert.equal(rp.decision.verdict, VERDICT.HALT)
  assert.ok(rp.decision.reasons.some((r) =>
    ['REF_EXCEEDED_AT_POSITION', 'LOSS_LIMIT_EXCEEDED', 'REFERENCE_NOT_EXPLAINED'].includes(r.code)))

  const review = lab.bench.review()
  const p = review.prohibitions.find((x) => x.padId === 'P2' && x.coilId === 'C21')
  assert.ok(p)
  assert.ok(p.cause.witness.tx && p.cause.witness.rx)
  assert.ok(p.controlFacts.stoppedAt > p.controlFacts.stopRequestedAt)
  assert.equal(p.nextAllowed.maxProbeLevelW, 1.4)
  assert.deepEqual(p.nextAllowed.referenceOffsetBands[0].offset, [0, 5])
  assert.ok(p.nextAllowed.requiresBeforeRetry.some((s) => s.includes('金属')))

  const c21 = lab.bench.traveler().find((x) => x.padId === 'P2').coils.find((c) => c.coilId === 'C21')
  assert.equal(c21.delivering, false)
  assert.equal(c21.blocked, true)
  // 其他确认无干扰的垫/线圈仍可用
  const c12 = lab.bench.traveler().find((x) => x.padId === 'P1').coils.find((c) => c.coilId === 'C12')
  assert.equal(c12.blocked, false)
  assert.equal(c12.deliveringNow, true)
})

test('位置变化使旧办理单绑定失效（换位置不沿用确认）', () => {
  const lab = newLab()
  lab.attach({ receiverId: 'R1', kind: 'new', padId: 'P2', x: 1, y: 0, at: 1 })
  const c = lab.openCase('P2', 'R1', 'C21', { at: 2 })
  lab.probe({ padId: 'P2', coilId: 'C21', at: 3, duration: 6, caseId: c.id })
  assert.equal(c.status, 'confirmed')
  lab.move('R1', 8, 0, { at: 20 })
  assert.equal(c.status, 'stale')
})

test('未知垫/线圈/无接收器的操作返回结构化错误', () => {
  const lab = newLab()
  assert.equal(lab.probe({ padId: 'PX', coilId: 'C1' }).ok, false)
  lab.attach({ receiverId: 'R1', kind: 'new', padId: 'P1', x: 0, y: 0 })
  assert.equal(lab.probe({ padId: 'P1', coilId: 'C99' }).ok, false)
})
