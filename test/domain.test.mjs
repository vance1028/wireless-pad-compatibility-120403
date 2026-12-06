import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  classifyWitness, correlateRx, ConflictScheduler, Bench,
  VERDICT, probeTiers, estimateRxRange, bandsAtOffset,
} from '../src/domain.mjs'

const doc = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'))
const G = doc.guardUnits
const refs = doc.cleanReference

test('测试档阶梯顶档等于公开试探上限 1.4W', () => {
  const tiers = probeTiers(G)
  assert.equal(tiers.at(-1), 1.4)
  assert.ok(tiers.every((w, i) => i === 0 || w > tiers[i - 1]))
})

test('cycle15 干净耦合（loss=0.22W,Q=21）判定可继续并选中 [0,3] 带', () => {
  const c = classifyWitness({
    coilId: 'C11', guards: G, refs,
    tx: { pad: 'P1', coil: 'C11', cycle: 15, txWatts: 1.3, qualityFactor: 21, tempC: 32, at: 46 },
    rx: { receiver: 'R1', cycle: 15, rxWatts: 1.08, rxAt: 47, arrived: 62 },
    independent: true,
  })
  assert.equal(c.verdict, VERDICT.CONTINUE)
  assert.equal(c.matchedBand.offset[0], 0)
  assert.equal(c.matchedBand.offset[1], 3)
  assert.equal(c.guidance.headline, '核对通过，可以继续供能')
})

test('cycle16 损耗 0.95W 超过 0.82W 公开上限 → HALT 且原因可追溯', () => {
  const c = classifyWitness({
    coilId: 'C11', guards: G, refs,
    tx: { pad: 'P1', coil: 'C11', cycle: 16, txWatts: 1.34, qualityFactor: 11, tempC: 37, at: 58 },
    rx: { receiver: 'R4', cycle: 16, rxWatts: 0.39, rxAt: 59, arrived: 63 },
    independent: true,
  })
  assert.equal(c.verdict, VERDICT.HALT)
  assert.equal(c.recommendedOutput, 'stop')
  assert.ok(c.reasons.some((r) => r.code === 'LOSS_LIMIT_EXCEEDED'))
  assert.equal(c.metrics.lossW, 0.95)
  assert.ok(c.metrics.lossUpperWithSensorW > G.lossLimitW)
  assert.ok(c.guidance.actions.some((a) => a.type === 'remove-object'))
})

test('面板温度超过 42°C 直接 HALT（安全上限优先）', () => {
  const c = classifyWitness({
    coilId: 'C12', guards: G, refs,
    tx: { cycle: 1, txWatts: 1.2, qualityFactor: 24, tempC: 43.5, at: 1 },
    rx: { cycle: 1, rxWatts: 1.0, rxAt: 2, arrived: 2 },
  })
  assert.equal(c.verdict, VERDICT.HALT)
  assert.ok(c.reasons.some((r) => r.code === 'PAD_TEMP_LIMIT'))
})

test('没有干净参考曲线的 C22 → 仅可独立试探（PROBE）', () => {
  const c = classifyWitness({
    coilId: 'C22', guards: G, refs,
    tx: { cycle: 9, txWatts: 1.0, qualityFactor: 22, tempC: 33, at: 1 },
    rx: { cycle: 9, rxWatts: 0.8, rxAt: 2, arrived: 2 },
    position: { offsetMm: 1, source: 'receiver-estimate', confirmed: true, object: 'none' },
  })
  assert.equal(c.verdict, VERDICT.PROBE)
  assert.ok(c.reasons.some((r) => r.code === 'NO_REFERENCE_CURVE'))
})

test('已知偏移 6.3mm 超出 C21 参考覆盖 [0,5] → PROBE 并给出中心调整向量', () => {
  const c = classifyWitness({
    coilId: 'C21', guards: G, refs,
    tx: { cycle: 1, txWatts: 0.9, qualityFactor: 16, tempC: 32, at: 1 },
    rx: { cycle: 1, rxWatts: 0.6, estimatedOffset: { x: 6, y: 2, mm: 6.32 } },
    position: { offset: { x: 6, y: 2 }, offsetMm: 6.32, source: 'operator', confirmed: true, object: 'none' },
  })
  assert.equal(c.verdict, VERDICT.PROBE)
  assert.ok(c.reasons.some((r) => r.code === 'OFFSET_OUTSIDE_REFERENCE'))
  const recenter = c.guidance.actions.find((a) => a.type === 'recenter')
  assert.deepEqual([recenter.dx, recenter.dy], [-6, -2])
})

test('已确认对中位置但损耗/Q 超出参考包络（金属物）→ HALT', () => {
  const c = classifyWitness({
    coilId: 'C21', guards: G, refs,
    tx: { cycle: 2, txWatts: 0.9, qualityFactor: 10, tempC: 40, at: 1 },
    rx: { cycle: 2, rxWatts: 0.25 },
    position: { offset: { x: 2, y: 1 }, offsetMm: 2.24, source: 'operator', confirmed: true, object: 'metal' },
    independent: true,
  })
  assert.equal(c.verdict, VERDICT.HALT)
  assert.ok(c.reasons.some((r) => r.code === 'REF_EXCEEDED_AT_POSITION'))
})

test('被互扰窗口污染的见证不能支持继续，降级为 PROBE', () => {
  const c = classifyWitness({
    coilId: 'C11', guards: G, refs,
    tx: { cycle: 3, txWatts: 1.3, qualityFactor: 24, tempC: 33, at: 64 },
    rx: { cycle: 3, rxWatts: 1.1 },
    independent: false,
    blockers: [{ coilId: 'C21', start: 61, end: 75 }],
  })
  assert.equal(c.verdict, VERDICT.PROBE)
  assert.ok(c.reasons.some((r) => r.code === 'CONFLICT_NOT_INDEPENDENT'))
  assert.equal(c.recommendedOutput, 'probe')
})

test('旧款 C12 仅 Q=23 时按唯一参考带有界估计接收功率', () => {
  const bands = bandsAtOffset(refs.filter((r) => r.coil === 'C12'), 1)
  const est = estimateRxRange(refs.filter((r) => r.coil === 'C12'), 1.27, 23, 1)
  assert.equal(est.explained, true)
  assert.equal(est.bands.length, 1)
  assert.ok(est.rxLow > 0 && est.rxHigh >= est.rxLow)
})

test('迟来 R1 报告按 cycle+rxAt 归属旧 episode E1，并标记 late/superseded', () => {
  const txs = doc.tx
  const episodes = doc.episodes
  const link = correlateRx(doc.rx[0], txs, episodes)
  assert.equal(link.tx.cycle, 15)
  assert.equal(link.episode.id, 'E1')
  assert.equal(link.episode.receiver, 'R1')
  assert.equal(link.late, true)
  assert.equal(link.superseded, true)
  const link2 = correlateRx(doc.rx[1], txs, episodes)
  assert.equal(link2.episode.id, 'E2')
  assert.equal(link2.late, false)
})

test('冲突调度：窗口重叠拒绝 C11 并发试探并建议 C12；测量独立性按区间判定', () => {
  const sched = new ConflictScheduler(doc.conflicts)
  sched.setPadCoils(new Map([['P1', ['C11', 'C12']], ['P2', ['C21', 'C22']]]))
  const first = sched.reserve({ pad: 'P2', coil: 'C21', start: 61, end: 75 })
  assert.equal(first.ok, true)
  const denied = sched.checkReservation({ pad: 'P1', coil: 'C11', start: 65, end: 75 })
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'conflict-window')
  assert.equal(denied.partner, 'C21')
  assert.equal(denied.suggestion, 'C12')
  // cycle16 的功率施加区间 [58,59] 早于 C21 窗口 [61,75] → 独立见证
  assert.equal(sched.measurementIndependence('C11', 58, 59).independent, true)
  assert.equal(sched.measurementIndependence('C11', 64, 66).independent, false)
  // C12 与 C21 无冲突关系 → 可预约
  assert.equal(sched.checkReservation({ pad: 'P1', coil: 'C12', start: 49, end: 55 }).ok, true)
})

test('Bench：仅链路连接的接收器旅客视图不显示供能；孤儿 rx 被隔离', () => {
  const b = new Bench({ guards: G, references: refs, conflicts: doc.conflicts })
  b.addPad(doc.pads[0])
  b.handle({ kind: 'receiver', receiver: { id: 'R-X', kind: 'new', linked: true }, t: 1 })
  b.handle({ kind: 'episode-start', episode: { id: 'EX', pad: 'P1', receiver: 'R-X', start: 1 }, t: 1 })
  const view = b.traveler().find((p) => p.padId === 'P1')
  assert.equal(view.receiver.id, 'R-X')
  assert.equal(view.coils.every((c) => c.delivering === false), true)
  b.handle({ kind: 'rx', rx: { receiver: 'R-GHOST', cycle: 999, rxWatts: 5, rxAt: 2, arrived: 2 }, t: 2 })
  assert.equal(b.quarantine.length, 1)
  assert.equal(b.review().quarantinedRx[0].receiver, 'R-GHOST')
})
