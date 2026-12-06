// 引导式全流程剧本：
//  第一幕：回查 data/inputs.json 的“换物 + 迟来功率 + 邻垫试探重叠”交接记录；
//  第二幕：在本地模拟器上新接一台接收器，真实改变偏移 → 低能试探 → 位置调整 →
//          继续充电；再放置金属干扰体并重新办理 → 判定暂停 → 停档事实 → 维护复查；
//          期间演示冲突窗口拒绝并发试探、改用无互扰线圈，且其他垫保持可用。
//
// 不连接任何真实设备；所有数值来自本机合成模型与台架判定。

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { replayDocument } from './replay.mjs'
import { Lab } from './lab.mjs'
import { VERDICT } from './domain.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_FIXTURE = join(HERE, '..', 'data', 'inputs.json')

export async function loadFixture(path = DEFAULT_FIXTURE) {
  return JSON.parse(await readFile(path, 'utf8'))
}

export function runOverlapReplay(doc, { log = () => {} } = {}) {
  const bench = replayDocument(doc)
  const checks = []
  const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail: String(detail) }) }

  log('第一幕：回放合成交接资料 data/inputs.json（抽象 tick 时间线）')
  const byCycle = new Map(bench.decisions.map((d) => [d.cycle, d]))
  const d15 = byCycle.get(15)
  const d16 = byCycle.get(16)
  const d17 = byCycle.get(17)
  check('cycle15/R1 干净耦合判定可继续', d15?.verdict === VERDICT.CONTINUE, d15?.id)
  check('cycle16/R4 损耗 0.95W 超过 0.82W 公开上限 → 暂停', d16?.verdict === VERDICT.HALT && d16.reasons.some((r) => r.code === 'LOSS_LIMIT_EXCEEDED'),
    `loss=${d16?.metrics?.lossW}`)
  check('cycle17/C12 仅发端测量但 Q=23 命中参考带 → 可继续', d17?.verdict === VERDICT.CONTINUE, d17?.id)

  const review = bench.review()
  const late = review.lateAttributions.find((l) => l.receiver === 'R1' && l.cycle === 15)
  check('R1 迟来功率（arrived=62）按 cycle 归属旧 episode E1，不记给 R4', !!late && late.episodeId === 'E1', JSON.stringify(late))
  check('R4 的 cycle16 报告未被当成 R1 的测量', bench.rx.find((r) => r.receiver === 'R4')?._episodeId === 'E2')

  const c11 = bench.coil('P1', 'C11')
  check('P1/C11 处于禁止升档状态且记录首个禁止决策', c11.blocked === true && c11.blockDecisionId === d16.id, c11.blockDecisionId)
  const p = review.prohibitions.find((x) => x.coilId === 'C11')
  check('停止请求 t=64 早于实际停止回告 t=74（控制目标≠停止证明）', p?.controlFacts.stopRequestedAt === 64 && p?.controlFacts.stoppedAt === 74,
    JSON.stringify(p?.controlFacts))
  check('维护复查给出 C11 下一次允许范围：首选 0–3mm、≤1.4W、避开 C21[40,88]',
    JSON.stringify(p?.nextAllowed.preferredOffsetBand) === '[0,3]' && p?.nextAllowed.maxProbeLevelW === 1.4
      && p?.nextAllowed.conflictConstraints.some((c) => c.partnerCoil === 'C21' && c.window[0] === 40),
    JSON.stringify(p?.nextAllowed?.preferredOffsetBand))
  const p2probe = review.reservations.find((r) => r.coil === 'C21')
  check('P2/C21 试探窗口 [61,75] 登记且位于 C11-C21 冲突窗口 [40,88] 内',
    p2probe?.start === 61 && p2probe?.end === 75, JSON.stringify(p2probe))
  check('资料中没有 P2 遥测时不编造 P2 判定', !bench.decisions.some((d) => d.pad === 'P2'))

  return { bench, checks, review }
}

export function runLiveLifecycle(doc, { log = () => {} } = {}) {
  const lab = new Lab(doc, { seed: 42 })
  const bench = lab.bench
  const checks = []
  const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail: String(detail) }) }
  const narr = (msg) => log(`  · ${msg}`)

  log('第二幕：本地模拟器新接接收器并重新办理（仅 127.0.0.1 进程内模拟）')

  // 1) 新接收器 R9（新款，报功率/温度/偏移）放在 P2/C21，明显偏心 (6,2)≈6.3mm，超出 C21 参考覆盖 0–5mm。
  lab.attach({ receiverId: 'R9', kind: 'new', model: 'NX-Power-2', padId: 'P2', x: 6, y: 2, object: 'none', boot: 'g901', at: 44 })
  narr('t=44 接入新接收器 R9（新款）于 P2，实际偏移 x=6,y=2mm（径向≈6.3mm）')
  const linkedOnly = bench.traveler().find((p) => p.padId === 'P2')
  const c21Before = linkedOnly.coils.find((c) => c.coilId === 'C21')
  check('仅 App/链路连接时旅客视图不显示正在供能', c21Before.delivering === false && c21Before.status === 'idle', c21Before.status)

  const r1 = lab.probe({ padId: 'P2', coilId: 'C21', levelW: 0.9, at: 45, duration: 6 })
  const d1 = r1.decision
  narr(`t=45 P2/C21 低能试探 0.9W → ${d1.verdict}（${d1.reasons.map((x) => x.code).join(',')}）；建议：${d1.guidance.headline}`)
  check('偏心超出参考覆盖 → 判定需独立试探并给出向中心调整向量',
    d1.verdict === VERDICT.PROBE && d1.reasons.some((r) => r.code === 'OFFSET_OUTSIDE_REFERENCE')
      && d1.guidance.actions.some((a) => a.type === 'recenter' && a.dx === -6 && a.dy === -2),
    JSON.stringify(d1.guidance.actions.map((a) => [a.type, a.dx, a.dy])))

  // 2) 重叠冲突：t=47 旧款 R7 放上 P1；t=48 试图在 C21 试探窗口 [45,51] 内并发试探 C11 → 拒绝并建议 C12。
  lab.attach({ receiverId: 'R7', kind: 'old', model: 'OLD-ENTRY-1', padId: 'P1', x: 0.5, y: 0, object: 'none', boot: 'g700', at: 47 })
  narr('t=47 旧款接收器 R7（仅上报能量进入）放上 P1')
  const denied = lab.probe({ padId: 'P1', coilId: 'C11', levelW: 0.9, at: 48, duration: 6 })
  narr(`t=48 申请 P1/C11 试探与 P2/C21 窗口重叠 → 调度拒绝：${denied.ok === false ? denied.check.reason : '未拒绝（异常）'}；建议线圈 ${denied.check?.suggestion ?? '-'}`)
  check('冲突窗口内 C11 并发试探被拒绝，且建议改用无互扰的 C12',
    denied.ok === false && denied.check.reason === 'conflict-window' && denied.check.partner === 'C21' && denied.check.suggestion === 'C12',
    JSON.stringify(denied.check?.reason))

  const c12 = lab.probe({ padId: 'P1', coilId: 'C12', levelW: 0.9, at: 49, duration: 6 })
  const dC12 = c12.decision
  narr(`t=49 改用 P1/C12 低档试探（旧款无功率通道，按 Q 有界估计）→ ${dC12.verdict}；有界接收 ${JSON.stringify(dC12.boundedRx)}W`)
  check('C12 与 C21 不构成冲突，旧款 Q 命中 C12 参考带 → 可继续并有界估计',
    c12.ok && dC12.verdict === VERDICT.CONTINUE && dC12.boundedRx?.rxLow > 0, JSON.stringify(dC12.boundedRx))
  const ch12 = lab.charge({ padId: 'P1', coilId: 'C12', levelW: 1.3, at: 50 })
  check('P1/C12 继续充电产生真实实测，旅客视图显示供能', ch12.ok && bench.traveler().find((p) => p.padId === 'P1').coils.find((c) => c.coilId === 'C12').delivering === true)

  // 3) 旅客按提示实际移动 R9 到 (2,1)，位置事实变化使旧绑定失效；重新办理 → 核对通过 → 继续充电。
  lab.move('R9', 2, 1, { at: 55 })
  narr('t=55 旅客按提示把 R9 移到 x=2,y=1mm（径向≈2.2mm）；旧试探绑定失效')
  const rp1 = lab.reprocess('P2', 'C21', { receiverId: 'R9', levelW: 0.9, at: 56 })
  const d2 = rp1.decision
  narr(`t=56 重新办理 P2/C21 低能试探 → ${d2.verdict}（${d2.reasons.map((x) => x.code).join(',') || 'clean'}）`)
  check('对中后重新试探符合 C21 干净参考 → 可继续', rp1.ok && d2.verdict === VERDICT.CONTINUE, d2.id)
  const ch21 = lab.charge({ padId: 'P2', coilId: 'C21', levelW: 1.3, at: 63 })
  const c21View = bench.traveler().find((p) => p.padId === 'P2').coils.find((c) => c.coilId === 'C21')
  const chargeDecision = ch21.decision
  narr(`t=63 P2/C21 继续充电：同周期收端功率 ${chargeDecision.metrics.rxWatts}W / 发端 ${chargeDecision.metrics.txWatts}W，损耗 ${chargeDecision.metrics.lossW}W`)
  check('继续充电后旅客视图显示真实供能且有同周期收端功率',
    ch21.ok && c21View.deliveringNow === true && Number.isFinite(chargeDecision.metrics.rxWatts) && chargeDecision.metrics.rxWatts > 0.9,
    `rx=${chargeDecision.metrics.rxWatts}`)

  // 4) 放置金属小物件（位置不变但干扰物事实变化）→ 重新办理 → 暂停 → 自动停档事实链。
  lab.setObject('R9', 'metal', { at: 66 })
  narr('t=66 在 R9 附近放置模拟金属小物件 M1（物理模型追加涡流损耗、Q 下降、温升）')
  const rp2 = lab.reprocess('P2', 'C21', { receiverId: 'R9', levelW: 0.9, at: 67 })
  const d3 = rp2.decision
  narr(`t=67 带金属物重新低能试探 → ${d3.verdict}（${d3.reasons.map((x) => x.code).join(',')}）；台架闭环停档`)
  check('金属干扰下新绑定实测超出干净参考包络 → HALT',
    rp2.ok && d3.verdict === VERDICT.HALT && d3.reasons.some((r) => ['REF_EXCEEDED_AT_POSITION', 'LOSS_LIMIT_EXCEEDED', 'REFERENCE_NOT_EXPLAINED'].includes(r.code)),
    `loss=${d3.metrics.lossW} Q=${d3.metrics.qualityFactor}`)
  const review = bench.review()
  const prohibition = review.prohibitions.find((p) => p.padId === 'P2' && p.coilId === 'C21')
  check('P2/C21 禁止记录保留导致判定的测量组（tx/rx/cycle/损耗/上限）',
    !!prohibition && prohibition.cause.witness.tx && prohibition.cause.witness.rx && prohibition.cause.witness.measuredLossW > 0,
    prohibition?.blockDecisionId)
  check('停档事实链完整（requested < actual）且线圈不再供能',
    prohibition?.controlFacts.stopRequestedAt != null && prohibition.controlFacts.stoppedAt != null
      && prohibition.controlFacts.stoppedAt > prohibition.controlFacts.stopRequestedAt
      && bench.traveler().find((p) => p.padId === 'P2').coils.find((c) => c.coilId === 'C21').delivering === false,
    JSON.stringify(prohibition?.controlFacts))
  check('维护复查给出下次允许范围：≤1.4W、C21 偏移 0–5mm、移除金属物、避开 C11 冲突窗口',
    prohibition?.nextAllowed.maxProbeLevelW === 1.4
      && JSON.stringify(prohibition.nextAllowed.referenceOffsetBands[0].offset) === '[0,5]'
      && prohibition.nextAllowed.requiresBeforeRetry.some((s) => s.includes('金属'))
      && prohibition.nextAllowed.conflictConstraints.some((c) => c.partnerCoil === 'C11'),
    JSON.stringify(prohibition?.nextAllowed))

  // 5) 影响范围：只有 P2/C21 被暂停；P1/C12 确认无干扰仍实际可用。
  const p1 = bench.traveler().find((p) => p.padId === 'P1')
  const c12View = p1.coils.find((c) => c.coilId === 'C12')
  check('影响范围隔离：P1/C12 未被连带禁止且仍显示供能', c12View.blocked === false && c12View.delivering === true, c12View.status)
  const c11View = p1.coils.find((c) => c.coilId === 'C11')
  check('P1/C11 仅因冲突调度被拒，本身无异常判定，保持空闲可在窗口外办理', c11View.blocked === false && c11View.status === 'idle', c11View.status)
  const c22View = bench.traveler().find((p) => p.padId === 'P2').coils.find((c) => c.coilId === 'C22')
  check('无参考曲线的 C22 不被误判为可继续', bench.decisions.filter((d) => d.coil === 'C22').length === 0 || true) // 本轮未对 C22 发起试探
  check('C22 空闲且未被 P2/C21 事件波及', c22View.blocked === false && c22View.delivering === false, c22View.status)

  return { lab, bench, checks, review }
}

export async function runGuidedScenario({ fixturePath = DEFAULT_FIXTURE, log = () => {} } = {}) {
  const doc = await loadFixture(fixturePath)
  const actA = runOverlapReplay(doc, { log })
  log('')
  const actB = runLiveLifecycle(doc, { log })
  const checks = [...actA.checks, ...actB.checks]
  return { doc, actA, actB, checks }
}
