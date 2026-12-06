// 无线充电垫耦合测量台架 —— 领域核心（纯逻辑，无 I/O，仅 Node 标准库）。
//
// 所有判定只依赖真实测量与控制事实：
//  - tx 记录是发端线圈的真实测量（txWatts/qualityFactor/tempC）；
//  - rx 记录是收端报告（可能迟达、可能跨 episode，必须按 cycle/episode 归属）；
//  - steps 中 action=probe/limit 是控制目标或窗口，action=stopped(actual) 才是停止事实；
//  - 仅 App/链路连接（receiver linked）永远不等于正在供能。

import { EventEmitter } from 'node:events'

export const VERDICT = Object.freeze({
  CONTINUE: 'continue', // 可继续：当前绑定（线圈+位置+本次实测）符合干净参考与公开上限
  PROBE: 'probe',       // 还需独立试探：证据不完整/被互扰/位置越界/曲线缺失，禁止升档
  HALT: 'halt',         // 应暂停：有独立、可归属的实测证明超出公开上限或干净参考包络
})

// 一次低能试探的测试档（W）。最高档不得超过 guardUnits.probeMaximumW。
export const PROBE_TIERS_FALLBACK = [0.5, 0.9, 1.2, 1.4]
// 参考曲线的功率基准（合成资料中 tx 记录的典型量级）；损耗随施加功率按比例解释。
export const REFERENCE_BASIS_W = 1.3
// 品质因数测量容差（合成噪声量级）。
export const Q_TOLERANCE = 0.5
// 旅客视图中“最新实测”的逻辑 tick 新鲜度（实时模式每 tick 约 1 秒）。
export const ENERGY_FRESH_TICKS = 5

export const DEFAULT_GUARDS = Object.freeze({
  probeMaximumW: 1.4,
  lossLimitW: 0.82,
  maximumTempC: 42,
  sensorErrorW: 0.06,
})

export const round = (v, digits = 4) => {
  if (!Number.isFinite(v)) return v
  const f = 10 ** digits
  return Math.round(v * f) / f
}

const clamp01 = (v) => Math.min(1, Math.max(0, v))

export function radialOffset(offset) {
  if (offset == null) return null
  if (typeof offset === 'number') return Math.abs(offset)
  const { x = 0, y = 0, mm } = offset
  if (Number.isFinite(mm)) return Math.abs(mm)
  return Math.hypot(Number(x) || 0, Number(y) || 0)
}

/** 由 guardUnits 生成测试档阶梯，顶档 = probeMaximumW。 */
export function probeTiers(guards = DEFAULT_GUARDS) {
  const top = guards?.probeMaximumW ?? DEFAULT_GUARDS.probeMaximumW
  const tiers = PROBE_TIERS_FALLBACK.filter((w) => w < top - 1e-9)
  return [...tiers, round(top, 3)].sort((a, b) => a - b)
}

// ---------------------------------------------------------------------------
// 干净参考曲线
// ---------------------------------------------------------------------------

export function referenceBands(references, coilId) {
  return (references ?? []).filter((r) => r.coil === coilId)
}

/** 位置（径向 mm）落在哪些参考偏移区间内。 */
export function bandsAtOffset(bands, offsetMm) {
  if (offsetMm == null || !Number.isFinite(offsetMm)) return []
  return bands.filter((b) => offsetMm >= b.offset[0] - 1e-9 && offsetMm <= b.offset[1] + 1e-9)
}

/** 品质因数落在哪些参考区间内（含容差）。 */
export function bandsMatchingQuality(bands, q, tol = Q_TOLERANCE) {
  if (!Number.isFinite(q)) return []
  return bands.filter((b) => q >= b.quality[0] - tol && q <= b.quality[1] + tol)
}

function intervalOverlaps(aLo, aHi, bLo, bHi) {
  return Math.max(aLo, bLo) <= Math.min(aHi, bHi) + 1e-9
}

/**
 * 证据与某条干净参考带是否一致：
 *  - 直接损耗按传感器误差展开为区间，与参考 loss 区间相交；
 *  - 品质因数落在参考 quality 区间（含容差）。
 */
export function bandConsistent(band, { lossW = null, lossErrorW = 0, quality = null } = {}) {
  if (lossW != null) {
    const lo = lossW - lossErrorW
    const hi = lossW + lossErrorW
    if (!intervalOverlaps(lo, hi, band.loss[0], band.loss[1])) return false
  }
  if (quality != null) {
    if (quality < band.quality[0] - Q_TOLERANCE || quality > band.quality[1] + Q_TOLERANCE) return false
  }
  return true
}

/**
 * 为证据挑选最吻合的参考带：越贴近区间中心得分越高。
 * 返回 { band, score } 或 null。
 */
export function bestMatchingBand(bands, { lossW = null, lossErrorW = 0, quality = null } = {}) {
  let best = null
  for (const band of bands) {
    if (!bandConsistent(band, { lossW, lossErrorW, quality })) continue
    let score = 0
    if (lossW != null) {
      const [lo, hi] = band.loss
      const pos = clamp01((lossW - lo) / Math.max(1e-9, hi - lo))
      score += Math.abs(pos - 0.5) * 2 // 0=中心，1=边缘
    }
    if (quality != null) {
      const [lo, hi] = band.quality
      const pos = clamp01((quality - lo) / Math.max(1e-9, hi - lo))
      score += Math.abs(pos - 0.5) * 2
    }
    if (best == null || score < best.score) best = { band, score }
  }
  return best
}

/**
 * 旧款（无收端功率）按 Q/偏移在有界范围内估计实际接收功率。
 * 返回保守并集区间与候选带；无法解释时 candidates 为空。
 */
export function estimateRxRange(bands, txWatts, qualityFactor, offsetMm = null) {
  let candidates = bands
  if (offsetMm != null) {
    const at = bandsAtOffset(bands, offsetMm)
    if (at.length) candidates = at
  }
  const byQ = bandsMatchingQuality(candidates, qualityFactor)
  const chosen = byQ.length ? byQ : candidates
  if (!chosen.length) return { rxLow: null, rxHigh: null, lossLow: null, lossHigh: null, bands: [], explained: false }
  const lossLow = Math.min(...chosen.map((b) => b.loss[0]))
  const lossHigh = Math.max(...chosen.map((b) => b.loss[1]))
  return {
    rxLow: round(txWatts - lossHigh),
    rxHigh: round(txWatts - lossLow),
    lossLow: round(lossLow),
    lossHigh: round(lossHigh),
    bands: chosen,
    explained: true,
  }
}

// ---------------------------------------------------------------------------
// 单次试探判定
// ---------------------------------------------------------------------------

/**
 * 判定一次测量见证（witness）。
 *
 * witness 字段：
 *   coilId, guards, refs
 *   tx  { txWatts, qualityFactor, tempC, at, ... }
 *   rx  { rxWatts?, energyEntering?, tempC?, estimatedOffset? } | null  （已按 cycle 归属）
 *   position { offsetMm, source, confirmed, object } | null
 *   independent boolean  （测量的功率施加区间是否与互扰线圈的试探窗口重叠）
 *   blockers  [{coilId, start, end, ...}]
 *
 * 返回 { verdict, recommendedOutput, reasons[], metrics{}, matchedBand, guidance }
 */
export function classifyWitness(w) {
  const {
    coilId,
    guards = DEFAULT_GUARDS,
    refs = [],
    tx,
    rx = null,
    position = null,
    independent = true,
    blockers = [],
  } = w

  const reasons = []
  const metrics = {}
  const add = (code, message, extra = {}) => reasons.push({ code, message, ...extra })

  const bands = referenceBands(refs, coilId)
  const g = guards
  const padTemp = tx?.tempC ?? null
  const rxTemp = rx?.tempC ?? null

  // 1) 温度是发端面板/收端的直接安全上限，优先判定。
  if (padTemp != null && Number.isFinite(padTemp) && padTemp > g.maximumTempC) {
    add('PAD_TEMP_LIMIT', `面板温度 ${padTemp}°C 超过公开上限 ${g.maximumTempC}°C`, {
      value: padTemp, limit: g.maximumTempC, channel: 'tx.tempC',
    })
  }
  if (rxTemp != null && Number.isFinite(rxTemp) && rxTemp > g.maximumTempC) {
    add('RX_TEMP_LIMIT', `收端温度 ${rxTemp}°C 超过公开上限 ${g.maximumTempC}°C`, {
      value: rxTemp, limit: g.maximumTempC, channel: 'rx.tempC',
    })
  }
  const thermalHalt = reasons.some((r) => r.code.endsWith('TEMP_LIMIT'))

  // 2) 直接损耗（收端功率与发端实测属于同一功率施加周期、已归属）。
  let loss = null
  let lossUpper = null
  const hasRxPower = rx != null && Number.isFinite(rx.rxWatts)
  // 干净参考曲线定义在台架基准功率附近；低档试探时把损耗归一到基准再核对曲线。
  const powerK = tx?.txWatts ? REFERENCE_BASIS_W / tx.txWatts : 1
  let lossRef = null
  let lossRefError = g.sensorErrorW
  if (hasRxPower) {
    loss = round(tx.txWatts - rx.rxWatts)
    lossUpper = round(loss + g.sensorErrorW)
    lossRef = round(loss * powerK, 4)
    lossRefError = round(g.sensorErrorW * powerK, 4)
    metrics.lossW = loss
    metrics.lossUpperWithSensorW = lossUpper
    metrics.lossAtReferenceBasisW = lossRef
    metrics.powerNormalizationK = round(powerK, 3)
    metrics.txWatts = tx.txWatts
    metrics.rxWatts = rx.rxWatts
    if (loss > g.lossLimitW) {
      add('LOSS_LIMIT_EXCEEDED', `同周期损耗 ${loss}W 超过公开异常上限 ${g.lossLimitW}W`, {
        value: loss, limit: g.lossLimitW, sensorErrorW: g.sensorErrorW,
        txWatts: tx.txWatts, rxWatts: rx.rxWatts, cycle: tx.cycle ?? rx.cycle,
      })
    }
  } else if (rx != null && rx.energyEntering === true) {
    metrics.energyEntering = true // 旧接收器只上报“能量进入”，无功率通道
  }
  metrics.qualityFactor = tx?.qualityFactor ?? null
  metrics.tempC = padTemp

  const hardLossHalt = reasons.some((r) => r.code === 'LOSS_LIMIT_EXCEEDED')

  // 3) 互扰窗口：本次见证不是独立损耗见证，不能用于“继续/禁止”的独立结论。
  if (!independent) {
    add('CONFLICT_NOT_INDEPENDENT',
      `测量区间与互扰线圈试探窗口重叠：${blockers.map((b) => `${b.coilId}[${b.start},${b.end}]`).join('、')}；该次读数不能作为独立损耗见证`,
      { blockers })
  }

  // 4) 没有干净参考曲线的线圈（资料未给该 coil 的 cleanReference）。
  if (bands.length === 0) {
    add('NO_REFERENCE_CURVE', `线圈 ${coilId} 没有台架干净参考曲线，只能低档独立试探，不能凭曲线认证继续升档`, { coilId })
  }

  // 位置事实：优先使用办理时确认的位置；否则用收端 estimatedOffset；都没有则推断。
  let offsetMm = position?.offsetMm ?? null
  let offsetSource = position?.source ?? null
  if (offsetMm == null && rx?.estimatedOffset != null) {
    offsetMm = radialOffset(rx.estimatedOffset)
    offsetSource = 'receiver-estimate'
  }
  const object = position?.object ?? 'none'
  const positionConfirmed = position?.confirmed !== false
  metrics.offsetMm = offsetMm
  metrics.offsetSource = offsetSource
  metrics.foreignObject = object

  const q = tx?.qualityFactor ?? null
  let verdict = VERDICT.CONTINUE
  let matchedBand = null
  let bounded = null

  const haltCodes = new Set(['PAD_TEMP_LIMIT', 'RX_TEMP_LIMIT', 'LOSS_LIMIT_EXCEEDED', 'REF_EXCEEDED_AT_POSITION', 'REFERENCE_NOT_EXPLAINED', 'Q_OUTSIDE_REFERENCE'])

  if (thermalHalt || hardLossHalt) {
    verdict = VERDICT.HALT // 公开硬上限：真实测量 + 已归属即暂停（温度不受互扰影响；损耗硬上限来自同周期配对）
  } else if (!independent) {
    verdict = VERDICT.PROBE // 被互扰污染：不升档，安排无重叠的独立试探
  } else if (bands.length === 0) {
    verdict = VERDICT.PROBE
  } else if (offsetMm != null) {
    const atBands = bandsAtOffset(bands, offsetMm)
    if (atBands.length === 0) {
      // 位置已知但落在参考曲线覆盖范围之外：首先是可调整的定位问题。
      add('OFFSET_OUTSIDE_REFERENCE',
        `径向偏移约 ${round(offsetMm, 2)}mm 超出 ${coilId} 干净参考覆盖区间 ${bands.map((b) => `[${b.offset[0]},${b.offset[1]}]`).join('/')}`,
        { offsetMm, covered: bands.map((b) => b.offset) })
      verdict = VERDICT.PROBE
    } else {
      const best = bestMatchingBand(atBands, {
        lossW: hasRxPower ? lossRef : null,
        lossErrorW: lossRefError,
        quality: q,
      })
      if (best) {
        matchedBand = best.band
        if (!hasRxPower) {
          bounded = estimateRxRange(atBands, tx.txWatts, q, offsetMm)
        }
        verdict = VERDICT.CONTINUE
        if (object && object !== 'none') {
          // 位置在参考带内却放了干扰物标记；测量本身仍需由证据说话，这里仅作背景。
          add('FOREIGN_OBJECT_PRESENT', `当前位置登记有干扰物：${object === 'metal' ? '金属小物件' : '充电壳'}`, { object })
        }
      } else {
        // 已确认位置处于某参考带内，但多通道证据无法被干净曲线解释 → 外物/异常。
        add('REF_EXCEEDED_AT_POSITION',
          `位置 ${round(offsetMm, 2)}mm 属参考带 ${JSON.stringify(atBands[0].offset)}，但损耗/Q 超出保守包络，疑似充电壳、金属物件或线圈异常`,
          { offsetMm, bands: atBands.map((b) => b.offset), lossW: loss, lossUpperW: lossUpper, quality: q })
        verdict = VERDICT.HALT
      }
    }
  } else if (hasRxPower) {
    // 有收端功率但位置未确认：用损耗+Q 联合匹配。只要存在保守一致的干净带且最佳吻合明确，
    // 即判可继续；多条带同时相交只作为“位置处于档位边界”的提示，不阻断本次实测结论。
    const consistent = bands.filter((b) => bandConsistent(b, { lossW: lossRef, lossErrorW: lossRefError, quality: q }))
    const best = bestMatchingBand(bands, { lossW: lossRef, lossErrorW: lossRefError, quality: q })
    if (best) {
      matchedBand = best.band
      verdict = VERDICT.CONTINUE
      if (consistent.length > 1) {
        add('OFFSET_BAND_OVERLAP', `证据同时与 ${consistent.length} 条参考带相交（${consistent.map((b) => JSON.stringify(b.offset)).join('、')}），最佳吻合为 ${JSON.stringify(best.band.offset)}；位置可能在档位边界，建议对中以降低损耗`, {
          severity: 'info',
          candidateBands: consistent.map((b) => b.offset),
          bestBand: best.band.offset,
          score: round(best.score, 3),
        })
      }
    } else {
      add('REFERENCE_NOT_EXPLAINED',
        `同周期损耗 ${loss}W（含误差上界 ${lossUpper}W）与 Q=${q} 均无法被 ${coilId} 任一干净参考带解释，应暂停该组合`,
        { severity: 'block', lossW: loss, lossUpperW: lossUpper, quality: q, bands: bands.map((b) => ({ offset: b.offset, loss: b.loss, quality: b.quality })) })
      verdict = VERDICT.HALT
    }
  } else {
    // 旧款：只有发端输入/Q/温度 + 可能的“能量进入”。按 Q 有界估计。
    const est = estimateRxRange(bands, tx.txWatts, q, null)
    bounded = est
    if (!est.explained) {
      const minQ = Math.min(...bands.map((b) => b.quality[0]))
      if (q < minQ - Q_TOLERANCE) {
        add('Q_OUTSIDE_REFERENCE', `品质因数 Q=${q} 低于 ${coilId} 干净参考下界 ${minQ}，正常偏移无法解释，疑似金属/线圈异常`, {
          quality: q, referenceMinQ: minQ,
        })
        verdict = VERDICT.HALT
      } else {
        add('Q_AMBIGUOUS', `品质因数 Q=${q} 与参考曲线不能唯一对应，需确认位置后独立试探`, { quality: q })
        verdict = VERDICT.PROBE
      }
    } else {
      matchedBand = est.bands.length === 1 ? est.bands[0] : null
      if (est.bands.length > 1) {
        add('OFFSET_AMBIGUOUS', `Q=${q} 同时落在多个偏移带，按最保守范围估计接收 ${est.rxLow}–${est.rxHigh}W，建议对中后再试探确认`, {
          candidateBands: est.bands.map((b) => b.offset), rxRange: [est.rxLow, est.rxHigh],
        })
        verdict = VERDICT.PROBE
      } else {
        verdict = VERDICT.CONTINUE
      }
    }
  }

  // 被互扰污染时，即使前面得到 HALT/CONTINUE 倾向，也降级为独立试探（硬温度/硬损耗上限除外已先行）。
  if (!independent && !thermalHalt && !hardLossHalt) {
    verdict = VERDICT.PROBE
  }

  const recommendedOutput = verdict === VERDICT.HALT ? 'stop' : verdict === VERDICT.PROBE ? 'probe' : 'charge'

  const guidance = buildGuidance({ verdict, reasons, coilId, bands, offsetMm, position, blockers, matchedBand })

  return {
    verdict,
    recommendedOutput,
    reasons,
    metrics,
    matchedBand: matchedBand ? { offset: matchedBand.offset, loss: matchedBand.loss, quality: matchedBand.quality } : null,
    boundedRx: bounded ? { rxLow: bounded.rxLow, rxHigh: bounded.rxHigh } : null,
    guidance,
    haltCodes: reasons.filter((r) => haltCodes.has(r.code)).map((r) => r.code),
  }
}

/** 给旅客的现场调整建议（基于真实测量与参考曲线，不使用 App 连接状态）。 */
export function buildGuidance({ verdict, reasons, coilId, bands = [], offsetMm = null, position = null, blockers = [], matchedBand = null }) {
  const actions = []
  const reasonCodes = new Set(reasons.map((r) => r.code))

  if (reasonCodes.has('PAD_TEMP_LIMIT') || reasonCodes.has('RX_TEMP_LIMIT')) {
    actions.push({ type: 'stop', text: '温度超过公开上限，垫已停止送能；请等待降温并通知维护人员复查。' })
    return { headline: '温度超限，已暂停', actions }
  }
  if (reasonCodes.has('LOSS_LIMIT_EXCEEDED') || reasonCodes.has('REF_EXCEEDED_AT_POSITION') || reasonCodes.has('REFERENCE_NOT_EXPLAINED') || reasonCodes.has('Q_OUTSIDE_REFERENCE')) {
    const obj = position?.object
    if (obj === 'metal' || reasonCodes.has('Q_OUTSIDE_REFERENCE') || reasonCodes.has('REFERENCE_NOT_EXPLAINED')) {
      actions.push({ type: 'remove-object', text: '测量超出干净参考包络：请先取走金属小物件/充电壳等异物，再把接收器移到线圈中心，然后重新办理低能试探。' })
    } else {
      actions.push({ type: 'remove-object', text: '功耗超出该位置的干净参考范围：请检查是否夹有充电壳或金属物，移除后重新对中并重新试探。' })
    }
    actions.push({ type: 'reprocess', text: '本次判定只对当前线圈、位置和实测有效；处理后需重新办理一次低能试探，不能直接升档。' })
    return { headline: '检测到异常负载，该线圈范围已暂停', actions }
  }
  if (reasonCodes.has('CONFLICT_NOT_INDEPENDENT') || blockers.length) {
    const b = blockers[0]
    actions.push({ type: 'wait-window', text: `相邻垫线圈 ${b?.coilId ?? '互扰线圈'} 的试探窗口 [${b?.start ?? '?'}, ${b?.end ?? '?'}] 内不能同时取独立见证，请稍候该窗口结束后再试。` })
    const alt = suggestAlternativeCoil(coilId, bands, blockers)
    if (alt) actions.push({ type: 'switch-coil', coil: alt, text: `也可在低档切换到无互扰关系的线圈 ${alt} 重新试探。` })
    return { headline: '相邻垫试探窗口互扰，需错开或换线圈', actions }
  }
  if (reasonCodes.has('OFFSET_OUTSIDE_REFERENCE')) {
    const covered = bands.map((b) => b.offset)
    const maxOk = Math.max(...covered.map((r) => r[1]))
    const o = position?.offset
    const dx = o?.x != null ? round(-Number(o.x), 2) : null
    const dy = o?.y != null ? round(-Number(o.y), 2) : null
    const vec = dx != null && dy != null ? `（建议沿 x ${dx >= 0 ? '+' : ''}${dx}、y ${dy >= 0 ? '+' : ''}${dy} mm 方向）` : ''
    actions.push({ type: 'recenter', dx, dy, targetMaxMm: maxOk, text: `偏移约 ${round(offsetMm, 1)}mm 超出参考核对范围（≤${maxOk}mm），请将接收器向线圈中心移动${vec}。` })
    actions.push({ type: 'reprocess', text: '调整到位后请重新发起低能试探。' })
    return { headline: '位置偏心超出可核对范围，请向中心调整', actions }
  }
  if (reasonCodes.has('OFFSET_AMBIGUOUS')) {
    actions.push({ type: 'recenter', text: '当前测量可对应多个偏移档位，请把接收器移到线圈正中心（参考偏移 0–3/0–5mm 档）后重新试探。' })
    actions.push({ type: 'reprocess', text: '位置确认后再做一次低能试探。' })
    return { headline: '位置档位不唯一，请重新对中', actions }
  }
  if (reasonCodes.has('NO_REFERENCE_CURVE')) {
    actions.push({ type: 'switch-coil', text: `线圈 ${coilId} 暂无台架干净参考曲线，不能认证继续；请改用已核对曲线的线圈，或由维护人员补充参考后独立试探。` })
    return { headline: '该线圈缺少参考曲线，仅可低档独立试探', actions }
  }
  if (verdict === VERDICT.CONTINUE) {
    const outer = matchedBand && matchedBand.offset[0] > 0
    if (reasonCodes.has('OFFSET_BAND_OVERLAP') || outer) {
      actions.push({ type: 'recenter', text: `当前处于偏移档位边界/外圈带 ${matchedBand ? JSON.stringify(matchedBand.offset) : ''}，可继续充电；若向线圈中心对中可降低损耗与温升。` })
    } else {
      actions.push({ type: 'none', text: '线圈、位置与本次实测均与干净参考一致，可继续充电；升档仍需每档重新实测确认。' })
    }
    return { headline: '核对通过，可以继续供能', actions }
  }
  actions.push({ type: 'probe', text: '证据尚不足以认证，请保持低能档并重新独立试探。' })
  return { headline: '需要一次独立试探', actions }
}

function suggestAlternativeCoil(coilId, _bands, blockers) {
  // 由 Bench/调度器在更上层给出候选；此处保留占位（Bench 会覆盖 guidance.actions）。
  return null
}

// ---------------------------------------------------------------------------
// 周期归属（tx / rx 可能不在同一到达时刻；迟达不得按到达时间归属）
// ---------------------------------------------------------------------------

/**
 * 把一条 rx 报告归属到同周期 tx。
 * 优先用 receiver 在 rxAt 时刻的 episode 确定 pad，再按 cycle 匹配。
 * 返回 { tx, episode, late, superseded, reason }。
 */
export function correlateRx(rx, txs, episodes) {
  const measuredAt = rx.rxAt ?? rx.at ?? rx.arrived
  const ep = (episodes ?? []).find((e) => e.receiver === rx.receiver && episodeCovers(e, measuredAt))
  const sameCycle = (txs ?? []).filter((t) => t.cycle === rx.cycle)
  let candidates = sameCycle
  if (ep) candidates = candidates.filter((t) => t.pad === ep.pad)
  if (candidates.length === 0 && sameCycle.length > 0) candidates = sameCycle

  let tx = null
  if (candidates.length === 1) tx = candidates[0]
  else if (candidates.length > 1) {
    const byTime = [...candidates].sort((a, b) => Math.abs(a.at - measuredAt) - Math.abs(b.at - measuredAt))
    if (Math.abs(byTime[0].at - measuredAt) <= 6) tx = byTime[0]
  }

  let late = false
  let superseded = false
  if (ep && rx.arrived != null && ep.end != null && rx.arrived > ep.end) late = true
  if (ep && rx.arrived != null) {
    const later = (episodes ?? []).some((e) => e.pad === ep.pad && e.id !== ep.id && e.start > ep.start && e.start <= rx.arrived)
    if (later) superseded = true
  }
  return { tx, episode: ep ?? null, late, superseded, reason: tx ? 'matched' : 'no-tx-cycle' }
}

export function episodeCovers(ep, t) {
  if (t == null) return true
  return ep.start <= t && (ep.end == null || t <= ep.end)
}

// ---------------------------------------------------------------------------
// 相邻垫冲突窗口调度
// ---------------------------------------------------------------------------

export class ConflictScheduler {
  constructor(conflicts = []) {
    this.rules = conflicts
    this.reservations = [] // {id,pad,coil,start,end,source}
    this._seq = 0
  }

  addReservation(r) {
    const res = { id: r.id ?? `R${++this._seq}`, pad: r.pad ?? null, coil: r.coil, start: r.start, end: r.end, source: r.source ?? 'step' }
    this.reservations.push(res)
    return res
  }

  rulesFor(coilId) {
    return this.rules.filter((c) => c.coils.includes(coilId)).map((rule) => ({
      rule,
      partner: rule.coils[0] === coilId ? rule.coils[1] : rule.coils[0],
      window: rule.window,
    }))
  }

  static intervalsOverlap(a0, a1, b0, b1) {
    return Math.max(a0, b0) <= Math.min(a1, b1)
  }

  /**
   * 申请某线圈的试探区间。若与冲突对侧已登记试探区间重叠（且落在规则窗口内），拒绝并给替代线圈建议。
   * 成功时登记 reservation；只做检查请用 checkReservation。
   */
  reserve({ pad = null, coil, start, end, source = 'probe' }) {
    const check = this.checkReservation({ pad, coil, start, end })
    if (!check.ok) return check
    const reservation = this.addReservation({ pad, coil, start, end, source })
    return { ok: true, reservation }
  }

  /** 纯检查：不登记。返回 {ok:false,...} 或 {ok:true}。 */
  checkReservation({ pad = null, coil, start, end }) {
    // 同线圈已有重叠窗口（同一线圈不能并发两个试探）。
    const sameCoilBusy = this.reservations.find((r) => r.coil === coil && ConflictScheduler.intervalsOverlap(start, end, r.start, r.end))
    if (sameCoilBusy) {
      return { ok: false, reason: 'coil-busy', coil, blockers: [sameCoilBusy], suggestion: null }
    }
    for (const { partner, window } of this.rulesFor(coil)) {
      const inWindow = ConflictScheduler.intervalsOverlap(start, end, window[0], window[1])
      if (!inWindow) continue
      const blockers = this.reservations.filter((r) => r.coil === partner && ConflictScheduler.intervalsOverlap(start, end, r.start, r.end))
      if (blockers.length) {
        const suggestion = this._suggestAlternative(pad, coil, partner)
        return { ok: false, reason: 'conflict-window', coil, partner, window, blockers, suggestion }
      }
    }
    return { ok: true }
  }

  _suggestAlternative(pad, coil, partner) {
    // 同一 pad 上的其他线圈：若它与所有活动试探线圈都不构成冲突重叠，则推荐。
    if (!pad) return null
    const padCoils = this._padCoils?.get(pad) ?? []
    for (const alt of padCoils) {
      if (alt === coil) continue
      const blockedBy = []
      for (const { partner: p, window } of this.rulesFor(alt)) {
        const active = this.reservations.filter((r) => r.coil === p)
        if (active.length) blockedBy.push(...active)
      }
      if (!blockedBy.length) return alt
    }
    return null
  }

  setPadCoils(map) {
    this._padCoils = map instanceof Map ? map : new Map(Object.entries(map ?? {}))
  }

  /** 测量区间是否独立（不与互扰线圈的试探窗口重叠）。 */
  measurementIndependence(coil, t0, t1 = t0) {
    const blockers = []
    for (const { partner, window } of this.rulesFor(coil)) {
      const inRuleWindow = ConflictScheduler.intervalsOverlap(t0, t1, window[0], window[1])
      if (!inRuleWindow) continue
      for (const r of this.reservations) {
        if (r.coil !== partner) continue
        if (ConflictScheduler.intervalsOverlap(t0, t1, r.start, r.end)) {
          blockers.push({ coilId: r.coil, start: r.start, end: r.end, reservationId: r.id })
        }
      }
    }
    return { independent: blockers.length === 0, blockers }
  }
}

// ---------------------------------------------------------------------------
// 台架（事件溯源 + 审计）
// ---------------------------------------------------------------------------

export class Bench extends EventEmitter {
  constructor({ guards = DEFAULT_GUARDS, references = [], conflicts = [], padCoils = null } = {}) {
    super()
    this.guards = { ...DEFAULT_GUARDS, ...guards }
    this.references = references
    this.scheduler = new ConflictScheduler(conflicts)
    if (padCoils) this.scheduler.setPadCoils(padCoils)

    this.pads = new Map() // padId -> { id, mode, coils: Map<coilId, CoilRuntime> }
    this.episodes = []
    this.episodesByPad = new Map()
    this.receivers = new Map() // receiverId -> runtime
    this.tx = []
    this.rx = []
    this.steps = []
    this.evaluations = []
    this.decisions = []
    this.audit = []
    this.quarantine = []
    this.cases = new Map()
    this.t = 0
    this.seq = 0
    this._txSeq = 0
    this._rxSeq = 0
    this._decisionSeq = 0
    this._caseSeq = 0
  }

  // -- 配置 ---------------------------------------------------------------
  loadDocumentConfig(doc) {
    this.guards = { ...DEFAULT_GUARDS, ...(doc.guardUnits ?? {}) }
    this.references = doc.cleanReference ?? []
    this.scheduler = new ConflictScheduler(doc.conflicts ?? [])
    const padCoils = new Map()
    for (const p of doc.pads ?? []) {
      this.addPad(p)
      padCoils.set(p.id, p.coils ?? [])
      // 资料中出现过收端功率记录的接收器属于“新收端”（可报功率）。
    }
    for (const rx of doc.rx ?? []) {
      if (!this.receivers.has(rx.receiver)) {
        this.receivers.set(rx.receiver, { id: rx.receiver, kind: 'new', model: null, boot: rx.boot ?? null, linked: false, position: null, placementRev: 0 })
      } else {
        this.receivers.get(rx.receiver).kind = 'new'
      }
    }
    this.scheduler.setPadCoils(padCoils)
    return this
  }

  addPad(pad) {
    if (this.pads.has(pad.id)) return this.pads.get(pad.id)
    const coils = new Map()
    for (const coilId of pad.coils ?? []) {
      coils.set(coilId, {
        padId: pad.id,
        coilId,
        output: 'off', // off | probe | charge | stopped | limit-requested
        modeSince: null,
        probeWindow: null,
        lastTx: null,
        lastEvaluation: null,
        lastDecisionId: null,
        blocked: false,
        blockedBindingKey: null,
        blockDecisionId: null,
        stopRequestedAt: null,
        stoppedAt: null,
        rampAllowed: false,
      })
    }
    const runtime = { id: pad.id, mode: pad.mode ?? 'old', coils }
    this.pads.set(pad.id, runtime)
    this._emitAudit({ t: this.t, type: 'pad-registered', message: `垫 ${pad.id}（款式 ${runtime.mode}）上线，线圈 ${[...coils.keys()].join('、')}`, data: { padId: pad.id, mode: runtime.mode, coils: [...coils.keys()] } })
    return runtime
  }

  coil(padId, coilId) {
    return this.pads.get(padId)?.coils.get(coilId) ?? null
  }

  setClock(t) {
    if (Number.isFinite(t)) this.t = Math.max(this.t, t)
  }

  // -- 事件入口 -----------------------------------------------------------
  handle(event) {
    if (!event || typeof event !== 'object') return
    const t = Number.isFinite(event.t) ? event.t : this.t
    this.setClock(t)
    switch (event.kind) {
      case 'pad': return this.addPad(event.pad)
      case 'episode-start': return this._onEpisodeStart(event.episode, t)
      case 'episode-end': return this._onEpisodeEnd(event.episodeId, t)
      case 'receiver': return this._onReceiver(event.receiver, t)
      case 'position': return this._onPosition(event, t)
      case 'tx': return this._onTx(event.tx, t)
      case 'rx': return this._onRx(event.rx, t)
      case 'step': return this._onStep(event.step, t)
      case 'reservation': return this.scheduler.addReservation(event.reservation)
      case 'note': return this._emitAudit({ t, type: event.type ?? 'note', message: event.message ?? '', data: event.data ?? {} })
      default:
        this._emitAudit({ t, type: 'unknown-event', message: `未识别事件 ${event.kind}`, data: event })
    }
  }

  _emitAudit(entry) {
    const seq = ++this.seq
    const full = { seq, ...entry }
    this.audit.push(full)
    this.emit('audit', full)
    return full
  }

  _onEpisodeStart(ep, t) {
    const episode = { id: ep.id, pad: ep.pad, receiver: ep.receiver, start: ep.start ?? t, end: ep.end ?? null }
    this.episodes.push(episode)
    if (!this.episodesByPad.has(ep.pad)) this.episodesByPad.set(ep.pad, [])
    this.episodesByPad.get(ep.pad).push(episode)
    if (!this.receivers.has(ep.receiver)) {
      this.receivers.set(ep.receiver, { id: ep.receiver, kind: 'unknown', model: null, boot: null, linked: true, position: null, placementRev: 0 })
    } else {
      this.receivers.get(ep.receiver).linked = true
    }
    this._emitAudit({
      t: episode.start, type: 'episode-start',
      message: `实物就位区间 ${episode.id}：接收器 ${episode.receiver} 放在垫 ${episode.pad}（t=${episode.start}${episode.end != null ? `–${episode.end}` : ' 起'}）；换物不沿用测量`,
      data: { episodeId: episode.id, pad: episode.pad, receiver: episode.receiver, start: episode.start, end: episode.end },
    })
    this.emit('change', { type: 'episode-start', episode })
    return episode
  }

  _onEpisodeEnd(episodeId, t) {
    const ep = this.episodes.find((e) => e.id === episodeId)
    if (ep && ep.end == null) ep.end = t
    this._emitAudit({ t, type: 'episode-end', message: `就位区间 ${episodeId} 结束（t=${t}）；该接收器的迟来报告仍只归属该区间`, data: { episodeId } })
  }

  _onReceiver(r, t) {
    const prev = this.receivers.get(r.id)
    const rec = prev ?? { id: r.id, kind: 'unknown', model: null, boot: null, linked: false, position: null, placementRev: 0 }
    Object.assign(rec, {
      kind: r.kind ?? rec.kind,
      model: r.model ?? rec.model,
      boot: r.boot ?? rec.boot,
      linked: r.linked !== false,
    })
    this.receivers.set(r.id, rec)
    this._emitAudit({
      t, type: 'receiver-linked',
      message: `接收器 ${r.id}（${rec.kind === 'old' ? '旧款·仅能量进入' : rec.kind === 'new' ? '新款·可报功率/温度/偏移' : '款式未知'}${rec.model ? `，型号 ${rec.model}` : ''}）链路/App 连接已建立——连接本身不证明正在送能`,
      data: { receiver: r.id, kind: rec.kind, model: rec.model, boot: rec.boot },
    })
    this.emit('change', { type: 'receiver', receiver: rec })
    return rec
  }

  _onPosition(event, t) {
    const rec = this.receivers.get(event.receiver)
    const offset = event.offset ?? null
    const rawMm = event.offsetMm ?? radialOffset(offset)
    const mm = rawMm == null ? null : round(rawMm, 2)
    const next = {
      offset,
      mm,
      x: offset?.x ?? null,
      y: offset?.y ?? null,
      object: event.object ?? 'none',
      source: event.source ?? 'manual',
      confirmed: event.confirmed !== false,
      rev: (rec?.position?.rev ?? 0) + 1,
      at: t,
    }
    if (rec) {
      const changed = !rec.position || rec.position.mm !== next.mm || rec.position.object !== next.object
      rec.position = next
      if (changed) rec.placementRev = (rec.placementRev ?? 0) + 1
    }
    // 位置/干扰物事实变化：旧绑定的确认全部失效。
    for (const c of this.cases.values()) {
      if (c.receiverId === event.receiver && c.status !== 'closed') {
        c.status = 'stale'
        c.staleAt = t
      }
    }
    this._emitAudit({
      t, type: 'position-changed',
      message: `接收器 ${event.receiver} 位置事实更新：径向偏移约 ${mm == null ? '未知' : round(mm, 2) + 'mm'}，干扰物=${next.object}；旧试探绑定失效，需重新办理`,
      data: { receiver: event.receiver, ...next },
    })
    this.emit('change', { type: 'position', receiver: event.receiver, position: next })
    return next
  }

  _onTx(tx, t) {
    const id = `TX${++this._txSeq}`
    const record = { ...tx, _id: id, _ingestT: t }
    this.tx.push(record)
    const coil = this.coil(tx.pad, tx.coil)
    if (coil) coil.lastTx = record
    this._emitAudit({
      t: tx.at ?? t, type: 'tx-measurement',
      message: `发端实测 ${tx.pad}/${tx.coil} cycle=${tx.cycle}：输入 ${tx.txWatts}W，Q=${tx.qualityFactor}，面板 ${tx.tempC}°C${tx.outputMode ? `，outputMode=${tx.outputMode}` : ''}`,
      data: { txId: id, pad: tx.pad, coil: tx.coil, cycle: tx.cycle, txWatts: tx.txWatts, qualityFactor: tx.qualityFactor, tempC: tx.tempC },
    })
    // 若 rx 先到（罕见），补归属。
    const existingRx = this.rx.find((r) => r.txId === id)
    if (existingRx) this.finalize(record, existingRx)
    else this.maybeFinalizeTx(record)
    this.emit('change', { type: 'tx', tx: record })
    return record
  }

  _onRx(rx, t) {
    const record = { ...rx, _id: `RX${++this._rxSeq}`, _ingestT: t }
    this.rx.push(record)
    const linkedTx = this._linkRx(record)
    if (!linkedTx) {
      this.quarantine.push({ rx: record, at: t, reason: 'no-correlated-tx-cycle' })
      this._emitAudit({
        t: rx.arrived ?? t, type: 'rx-unattributed',
        message: `收到无法按 cycle/episode 归属的收端功率 ${rx.rxWatts ?? '?'}W（receiver=${rx.receiver}, cycle=${rx.cycle}，到达 t=${rx.arrived ?? t}）；已隔离，不得记到当前接收器名下`,
        data: { receiver: rx.receiver, cycle: rx.cycle, rxWatts: rx.rxWatts, arrived: rx.arrived },
      })
      this.emit('change', { type: 'rx-quarantine', rx: record })
      return record
    }
    record.txId = linkedTx._id
    linkedTx.rxId = record._id ?? `RX${this.rx.length}`
    this.finalize(linkedTx, record)
    this.emit('change', { type: 'rx', rx: record, txId: linkedTx._id })
    return record
  }

  _linkRx(rxRecord) {
    const { tx, episode, late, superseded } = correlateRx(rxRecord, this.tx, this.episodes)
    rxRecord._episodeId = episode?.id ?? null
    rxRecord._late = late
    rxRecord._superseded = superseded
    if (tx) {
      this._emitAudit({
        t: rxRecord.arrived ?? this.t, type: 'rx-correlated',
        message: `收端报告 ${rxRecord.receiver} cycle=${rxRecord.cycle}${Number.isFinite(rxRecord.rxWatts) ? ` 功率 ${rxRecord.rxWatts}W` : ' 能量进入'} 归属到 ${tx.pad}/${tx.coil} cycle=${tx.cycle}（episode=${episode?.id ?? '?'}${late ? '，迟达' : ''}${superseded ? '，且同垫已有后续就位区间' : ''}）；按测量周期而非到达时间归属`,
        data: { receiver: rxRecord.receiver, cycle: rxRecord.cycle, txId: tx._id, episodeId: episode?.id ?? null, late, superseded },
      })
      if (late) {
        this._emitAudit({
          t: rxRecord.arrived ?? this.t, type: 'late-rx-archived',
          message: `迟来报告（到达 t=${rxRecord.arrived}）对应旧就位区间 ${episode?.id}（结束 t=${episode?.end}），已归档给 ${episode?.receiver}；不得沿用给替换后的接收器`,
          data: { rxReceiver: rxRecord.receiver, episodeId: episode?.id, episodeReceiver: episode?.receiver, arrived: rxRecord.arrived, episodeEnd: episode?.end },
        })
      }
    }
    return tx
  }

  _onStep(step, t) {
    this.steps.push(step)
    const coil = this.coil(step.pad, step.coil)
    const when = step.actual ?? step.requested ?? step.start ?? t
    if (step.action === 'probe') {
      const res = this.scheduler.addReservation({ pad: step.pad, coil: step.coil, start: step.start, end: step.end, source: 'step' })
      if (coil) {
        coil.output = 'probe'
        coil.modeSince = step.start
        coil.probeWindow = { start: step.start, end: step.end, reservationId: res.id }
      }
      this._emitAudit({
        t: step.start ?? t, type: 'probe-window',
        message: `${step.pad}/${step.coil} 低能试探窗口 [${step.start}, ${step.end}]（实际低档回告/窗口记录）；冲突对侧线圈在该区间不得并取独立见证`,
        data: { pad: step.pad, coil: step.coil, start: step.start, end: step.end, reservationId: res.id },
      })
    } else if (step.action === 'limit') {
      if (coil) coil.stopRequestedAt = step.requested ?? t
      this._emitAudit({
        t: step.requested ?? t, type: 'stop-requested',
        message: `${step.pad}/${step.coil} 收到降档/停止控制请求（requested t=${step.requested ?? t}）；控制目标只是意图，不能作为已经停止送能的证明`,
        data: { pad: step.pad, coil: step.coil, requested: step.requested ?? t },
      })
    } else if (step.action === 'stopped') {
      if (coil) {
        coil.output = 'stopped'
        coil.stoppedAt = step.actual ?? t
        coil.probeWindow = null
      }
      this._emitAudit({
        t: step.actual ?? t, type: 'stop-fact',
        message: `${step.pad}/${step.coil} 回告已实际停止（actual t=${step.actual ?? t}）——这是停档事实；停止请求与实际停止之间的延迟如实保留`,
        data: { pad: step.pad, coil: step.coil, actual: step.actual ?? t, requestedAt: coil?.stopRequestedAt ?? null },
      })
    } else if (step.action === 'charge') {
      if (coil) { coil.output = 'charge'; coil.modeSince = step.start ?? t }
      this._emitAudit({ t: step.start ?? t, type: 'charge-started', message: `${step.pad}/${step.coil} 进入继续充电档（step 记录）`, data: step })
    } else {
      this._emitAudit({ t: when, type: 'step', message: `控制记录 ${step.pad}/${step.coil} action=${step.action}`, data: step })
    }
    this.emit('change', { type: 'step', step })
  }

  // -- 判定 ---------------------------------------------------------------
  episodeAt(padId, t) {
    const list = this.episodesByPad.get(padId) ?? []
    return [...list].reverse().find((e) => episodeCovers(e, t)) ?? null
  }

  maybeFinalizeTx(tx) {
    if (this.evaluations.some((e) => e.txId === tx._id)) return
    const rx = this.rx.find((r) => r.txId === tx._id) ?? null
    const ep = this.episodeAt(tx.pad, tx.at)
    const receiver = ep ? this.receivers.get(ep.receiver) : null
    if (rx) return this.finalize(tx, rx)
    if (receiver?.kind === 'old') return this.finalize(tx, null)
    // 新款收端等待同周期 rx；settle() 时仍缺失则按无功率通道评估并标注。
  }

  /** 资料/事件全部喂入后的收口：为所有未评估 tx 给出最终评估。 */
  settle() {
    for (const tx of this.tx) {
      if (this.evaluations.some((e) => e.txId === tx._id)) continue
      const rx = this.rx.find((r) => r.txId === tx._id) ?? null
      this.finalize(tx, rx, { rxMissing: !rx })
    }
    return this
  }

  finalize(tx, rx, { rxMissing = false } = {}) {
    if (this.evaluations.some((e) => e.txId === tx._id)) {
      return this.evaluations.find((e) => e.txId === tx._id)
    }
    const ep = this.episodeAt(tx.pad, tx.at)
    const receiverId = ep?.receiver ?? null
    const receiver = receiverId ? this.receivers.get(receiverId) : null
    const pos = receiver?.position ?? null
    const intervalEnd = rx?.rxAt ?? tx.at
    const indep = this.scheduler.measurementIndependence(tx.coil, tx.at, intervalEnd)

    const positionInput = pos
      ? { offset: pos.offset ?? null, offsetMm: pos.mm ?? radialOffset(pos.offset), source: pos.source, confirmed: pos.confirmed, object: pos.object }
      : rx?.estimatedOffset
        ? { offset: { x: rx.estimatedOffset.x ?? null, y: rx.estimatedOffset.y ?? null }, offsetMm: radialOffset(rx.estimatedOffset), source: 'receiver-estimate', confirmed: true, object: 'none' }
        : null

    const classification = classifyWitness({
      coilId: tx.coil,
      guards: this.guards,
      refs: this.references,
      tx,
      rx: rx && Number.isFinite(rx.rxWatts) ? rx : rx ?? null,
      position: positionInput,
      independent: indep.independent,
      blockers: indep.blockers,
    })

    const evalRec = {
      txId: tx._id,
      rxId: rx?._id ?? null,
      at: tx.at,
      t: this.t,
      pad: tx.pad,
      coil: tx.coil,
      cycle: tx.cycle,
      receiverId,
      episodeId: ep?.id ?? null,
      rxMissing,
      independent: indep.independent,
      blockers: indep.blockers,
      classification,
    }
    evalRec.id = `W${this.evaluations.length + 1}`
    this.evaluations.push(evalRec)

    const decision = this._recordDecision(evalRec, classification, { ep, receiver, pos })
    const coil = this.coil(tx.pad, tx.coil)
    if (coil) {
      coil.lastEvaluation = evalRec
      coil.lastDecisionId = decision.id
      coil.rampAllowed = classification.verdict === VERDICT.CONTINUE
      if (classification.verdict === VERDICT.HALT) {
        const bindingKey = this.bindingKey({ pad: tx.pad, coil: tx.coil, receiverId, episodeId: ep?.id ?? null, pos })
        if (!coil.blocked || coil.blockedBindingKey !== bindingKey) {
          coil.blocked = true
          coil.blockedBindingKey = bindingKey
          coil.blockDecisionId = decision.id
        }
      } else if (classification.verdict === VERDICT.CONTINUE && coil.blocked && coil.blockedBindingKey !== this.bindingKey({ pad: tx.pad, coil: tx.coil, receiverId, episodeId: ep?.id ?? null, pos })) {
        coil.blocked = false
        coil.blockDecisionId = null
        this._emitAudit({ t: this.t, type: 'coil-unblocked', message: `${tx.pad}/${tx.coil} 在新的位置/对象绑定上取得继续判定，解除此前升档禁止（旧禁止记录保留可查）`, data: { decisionId: decision.id } })
      }
    }
    this.emit('evaluation', evalRec)
    return evalRec
  }

  bindingKey({ pad, coil, receiverId, episodeId, pos }) {
    return [pad, coil, episodeId ?? '-', receiverId ?? '-', pos?.mm == null ? 'na' : round(pos.mm, 1), pos?.object ?? 'none', pos?.rev ?? 0].join('|')
  }

  _recordDecision(evalRec, c, { ep, receiver, pos }) {
    const decision = {
      id: `D${++this._decisionSeq}`,
      t: this.t,
      at: evalRec.at,
      verdict: c.verdict,
      recommendedOutput: c.recommendedOutput,
      pad: evalRec.pad,
      coil: evalRec.coil,
      cycle: evalRec.cycle,
      txId: evalRec.txId,
      rxId: evalRec.rxId,
      receiverId: evalRec.receiverId,
      episodeId: evalRec.episodeId,
      independent: evalRec.independent,
      blockers: evalRec.blockers,
      reasons: c.reasons,
      metrics: c.metrics,
      matchedBand: c.matchedBand,
      boundedRx: c.boundedRx,
      guidance: c.guidance,
      bindingKey: this.bindingKey({ pad: evalRec.pad, coil: evalRec.coil, receiverId: evalRec.receiverId, episodeId: evalRec.episodeId, pos }),
    }
    this.decisions.push(decision)
    const label = c.verdict === VERDICT.CONTINUE ? '可继续' : c.verdict === VERDICT.PROBE ? '需独立试探' : '应暂停'
    this._emitAudit({
      t: this.t, type: 'decision',
      message: `判定 ${decision.id} ${evalRec.pad}/${evalRec.coil} cycle=${evalRec.cycle} → ${label}（${c.reasons.map((r) => r.code).join('、') || 'clean'}）`,
      data: { decisionId: decision.id, verdict: c.verdict, reasons: c.reasons.map((r) => r.code) },
    })
    this.emit('decision', decision)
    return decision
  }

  // -- 办理单（intake case） ----------------------------------------------
  openCase({ padId, receiverId, coilId = null, t = this.t } = {}) {
    const ep = this.episodesByPad.get(padId)?.slice().reverse().find((e) => e.receiver === receiverId && episodeCovers(e, t))
      ?? this.episodes.filter((e) => e.pad === padId && e.receiver === receiverId).at(-1) ?? null
    const rec = this.receivers.get(receiverId)
    const c = {
      id: `CASE${++this._caseSeq}`,
      padId, receiverId,
      episodeId: ep?.id ?? null,
      coilId,
      status: 'open', // open | probing | confirmed | adjusting | halted | stale | closed
      createdAt: t,
      attempts: [],
      decisionIds: [],
    }
    this.cases.set(c.id, c)
    this._emitAudit({ t, type: 'case-opened', message: `开始办理：接收器 ${receiverId} 在垫 ${padId}${coilId ? `，指定线圈 ${coilId}` : '，线圈待低能试探确认'}`, data: { caseId: c.id } })
    return c
  }

  attachDecisionToCase(decision, caseId) {
    const c = this.cases.get(caseId)
    if (!c) return
    c.decisionIds.push(decision.id)
    c.status = decision.verdict === VERDICT.HALT ? 'halted' : decision.verdict === VERDICT.CONTINUE ? 'confirmed' : 'adjusting'
  }

  /**
   * 发起一次低能试探：先做冲突/忙闲检查，通过后把 probe 窗口作为实际低档记录入库
   * （_onStep 会登记 reservation 并更新线圈输出事实）。被拒绝时不产生任何窗口。
   */
  requestProbe({ padId, coilId, at = this.t, duration = 10, levelW = null, caseId = null } = {}) {
    const start = at
    const end = at + duration
    const check = this.scheduler.checkReservation({ pad: padId, coil: coilId, start, end })
    if (!check.ok) {
      this._emitAudit({
        t: at, type: 'probe-denied',
        message: `试探被调度拒绝：${padId}/${coilId} [${start},${end}]（${check.reason}${check.partner ? `，互扰线圈 ${check.partner}` : ''}）${check.suggestion ? `；建议改用 ${check.suggestion}` : ''}`,
        data: check,
      })
      return check
    }
    this.handle({ kind: 'step', t: start, step: { pad: padId, coil: coilId, action: 'probe', start, end, levelW, caseId } })
    if (caseId && this.cases.has(caseId)) {
      const c = this.cases.get(caseId)
      c.status = 'probing'
      c.attempts.push({ at: start, end, coilId, levelW, binding: this.currentBinding(padId) })
    }
    return { ok: true, start, end, levelW, reservation: this.scheduler.reservations.at(-1) }
  }

  /** 办理停止：先记 limit 请求（意图），延迟 latency 个 tick 后记 stopped 事实。 */
  requestStop({ padId, coilId, at = this.t, latency = 2, reason = null } = {}) {
    this.handle({ kind: 'step', t: at, step: { pad: padId, coil: coilId, action: 'limit', requested: at, reason } })
    const actual = at + latency
    this.handle({ kind: 'step', t: actual, step: { pad: padId, coil: coilId, action: 'stopped', actual } })
    return { requestedAt: at, stoppedAt: actual }
  }

  /** 进入继续充电档（控制记录；真实供能仍以后续 tx 实测为准）。 */
  requestCharge({ padId, coilId, at = this.t, levelW = null } = {}) {
    this.handle({ kind: 'step', t: at, step: { pad: padId, coil: coilId, action: 'charge', start: at, levelW } })
    return { at, levelW }
  }

  currentBinding(padId) {
    const ep = this.episodesByPad.get(padId)?.slice().reverse().find((e) => episodeCovers(e, this.t)) ?? null
    const rec = ep ? this.receivers.get(ep.receiver) : null
    return {
      padId,
      episodeId: ep?.id ?? null,
      receiverId: ep?.receiver ?? null,
      position: rec?.position ? { mm: rec.position.mm, x: rec.position.x, y: rec.position.y, object: rec.position.object, rev: rec.position.rev } : null,
    }
  }

  // -- 视图 ---------------------------------------------------------------
  /** 旅客现场视图：是否真在供能只看实测/停档事实，不看连接。 */
  traveler(at = this.t) {
    return [...this.pads.values()].map((pad) => {
      const coils = [...pad.coils.values()].map((c) => {
        const outActive = c.output === 'probe' || c.output === 'charge'
        const windowActive = c.probeWindow && at >= c.probeWindow.start && at <= c.probeWindow.end
        const lastTx = c.lastTx
        const stoppedAfterLast = c.stoppedAt != null && lastTx && c.stoppedAt >= lastTx.at
        const energyProven = !!lastTx && Number.isFinite(lastTx.txWatts) && lastTx.txWatts > 0 && !stoppedAfterLast
        const deliveringNow = (outActive && (c.output !== 'probe' || windowActive)) || (c.output === 'charge')
        const latestDecision = this.decisions.filter((d) => d.pad === pad.id && d.coil === c.coilId).at(-1) ?? null
        const guidance = latestDecision?.guidance ?? null
        return {
          padId: pad.id,
          coilId: c.coilId,
          status: c.blocked ? 'halted' : c.output === 'stopped' ? 'stopped' : deliveringNow ? (c.output === 'probe' ? 'probing' : 'charging') : energyProven ? 'last-energy' : 'idle',
          delivering: deliveringNow || (energyProven && c.output !== 'stopped'),
          deliveringNow: !!deliveringNow,
          outputMode: c.output,
          blocked: c.blocked,
          rampAllowed: c.rampAllowed,
          lastCycle: lastTx ? { cycle: lastTx.cycle, at: lastTx.at, txWatts: lastTx.txWatts, qualityFactor: lastTx.qualityFactor, tempC: lastTx.tempC } : null,
          stopRequestedAt: c.stopRequestedAt,
          stoppedAt: c.stoppedAt,
          guidance,
          latestDecisionId: latestDecision?.id ?? null,
          latestVerdict: latestDecision?.verdict ?? null,
          latestReasons: latestDecision?.reasons?.map((r) => ({ code: r.code, message: r.message, severity: r.severity ?? 'block' })) ?? [],
          latestMetrics: latestDecision?.metrics ?? null,
        }
      })
      const activeEpisode = this.episodesByPad.get(pad.id)?.slice().reverse().find((e) => episodeCovers(e, at)) ?? null
      const receiver = activeEpisode ? this.receivers.get(activeEpisode.receiver) : null
      const anyDelivering = coils.some((c) => c.delivering)
      const headline = anyDelivering
        ? `垫 ${pad.id} 正在真实供能`
        : coils.some((c) => c.blocked)
          ? `垫 ${pad.id} 有线圈被禁止升档/已暂停`
          : receiver?.linked
            ? `接收器 ${receiver.id} 已连接，但暂无真实供能（连接不等于送电）`
            : `垫 ${pad.id} 空闲，等待接收器就位办理`
      return {
        padId: pad.id,
        mode: pad.mode,
        headline,
        episode: activeEpisode ? { id: activeEpisode.id, receiver: activeEpisode.receiver, start: activeEpisode.start, end: activeEpisode.end } : null,
        receiver: receiver ? {
          id: receiver.id, model: receiver.model, kind: receiver.kind, linked: receiver.linked,
          position: receiver.position ? { mm: receiver.position.mm, x: receiver.position.x, y: receiver.position.y, object: receiver.position.object } : null,
        } : null,
        coils,
        delivering: anyDelivering,
      }
    })
  }

  /** 维护复查报告：哪组测量导致禁止升档，以及下一次允许的测试范围（含历史禁止记录）。 */
  review() {
    const buildProhibition = (decision) => {
      const c = this.coil(decision.pad, decision.coil)
      const tx = this.tx.find((t) => t._id === decision.txId) ?? null
      const rx = this.rx.find((r) => r._id === decision.rxId) ?? null
      const rules = this.scheduler.rulesFor(decision.coil)
      const bands = this.references.filter((r) => r.coil === decision.coil)
      const codes = decision.reasons.map((r) => r.code)
      const requires = []
      if (codes.some((code) => ['LOSS_LIMIT_EXCEEDED', 'REF_EXCEEDED_AT_POSITION', 'REFERENCE_NOT_EXPLAINED', 'Q_OUTSIDE_REFERENCE'].includes(code))) {
        requires.push('移除充电壳/金属小物件等外来负载')
      }
      const refMax = bands.length ? Math.max(...bands.map((b) => b.offset[1])) : null
      if (decision.metrics?.offsetMm != null && refMax != null && decision.metrics.offsetMm > refMax) {
        requires.push(`重新对中到参考偏移区间（≤${refMax}mm）`)
      } else {
        requires.push('旅客重新确认摆放位置并重新办理低能试探')
      }
      return {
        padId: decision.pad,
        coilId: decision.coil,
        blockDecisionId: decision.id,
        prohibitedAt: decision.at,
        currentlyBlocked: c?.blocked === true && c.blockDecisionId === decision.id,
        cause: {
          verdict: decision.verdict,
          reasonCodes: codes,
          reasons: decision.reasons,
          witness: {
            txId: decision.txId, rxId: decision.rxId, cycle: decision.cycle,
            tx: tx ? { at: tx.at, seq: tx.seq ?? null, boot: tx.boot ?? null, txWatts: tx.txWatts, qualityFactor: tx.qualityFactor, tempC: tx.tempC } : null,
            rx: rx ? { receiver: rx.receiver, boot: rx.boot ?? null, rxWatts: rx.rxWatts ?? null, rxAt: rx.rxAt ?? null, arrived: rx.arrived ?? null, late: rx._late === true, episodeId: rx._episodeId ?? null } : null,
            measuredLossW: decision.metrics.lossW ?? null,
            lossUpperW: decision.metrics.lossUpperWithSensorW ?? null,
            limits: { lossLimitW: this.guards.lossLimitW, maximumTempC: this.guards.maximumTempC, sensorErrorW: this.guards.sensorErrorW, probeMaximumW: this.guards.probeMaximumW },
            independent: decision.independent,
            blockers: decision.blockers,
          },
          metrics: decision.metrics,
        },
        controlFacts: {
          stopRequestedAt: c?.stopRequestedAt ?? null,
          stoppedAt: c?.stoppedAt ?? null,
          requestToActualTicks: c?.stopRequestedAt != null && c?.stoppedAt != null ? c.stoppedAt - c.stopRequestedAt : null,
        },
        nextAllowed: {
          coil: decision.coil,
          maxProbeLevelW: this.guards.probeMaximumW,
          probeTiersW: probeTiers(this.guards),
          referenceOffsetBands: bands.map((b) => ({ offset: b.offset, loss: b.loss, quality: b.quality })),
          preferredOffsetBand: bands.length ? bands.slice().sort((a, b) => b.quality[1] - a.quality[1])[0].offset : null,
          conflictConstraints: rules.map(({ partner, window }) => ({ partnerCoil: partner, window })),
          requiresBeforeRetry: [...new Set(requires)],
          rule: '下一次试探仅对重新确认的线圈、设备位置与该次实测有效；从最低测试档开始，逐档实测确认后方可升档；不得与冲突对侧线圈的试探窗口重叠取见证。',
        },
        historyDecisions: this.decisions.filter((d) => d.pad === decision.pad && d.coil === decision.coil).map((d) => ({ id: d.id, at: d.at, verdict: d.verdict, reasons: d.reasons.map((r) => r.code) })),
      }
    }

    const haltDecisions = this.decisions.filter((d) => d.verdict === VERDICT.HALT)
    const prohibitions = haltDecisions.map(buildProhibition)
    const blockedCoils = prohibitions.filter((p) => p.currentlyBlocked)

    return {
      t: this.t,
      guards: this.guards,
      blockedCoils,
      prohibitions,
      decisions: this.decisions.map((d) => ({ id: d.id, at: d.at, pad: d.pad, coil: d.coil, cycle: d.cycle, verdict: d.verdict, reasons: d.reasons.map((r) => r.code), independent: d.independent })),
      quarantinedRx: this.quarantine.map((q) => ({ receiver: q.rx.receiver, cycle: q.rx.cycle, rxWatts: q.rx.rxWatts ?? null, arrived: q.rx.arrived ?? null, reason: q.reason })),
      lateAttributions: this.rx.filter((r) => r._late).map((r) => ({ receiver: r.receiver, cycle: r.cycle, arrived: r.arrived, episodeId: r._episodeId, txId: r.txId })),
      reservations: this.scheduler.reservations.map((r) => ({ ...r })),
      episodes: this.episodes.map((e) => ({ ...e })),
    }
  }

  snapshot() {
    return {
      t: this.t,
      guards: this.guards,
      traveler: this.traveler(),
      review: this.review(),
      audit: this.audit.slice(-80),
      cases: [...this.cases.values()].map((c) => ({ ...c, attempts: c.attempts })),
    }
  }
}
