// 纯文本渲染：旅客现场视图与维护复查报告（CLI / 脚本输出共用）。

const VERDICT_CN = { continue: '可继续', probe: '需独立试探', halt: '应暂停' }
const STATUS_CN = {
  idle: '空闲',
  probing: '低能试探中',
  charging: '正在供能',
  halted: '已禁止升档/暂停',
  stopped: '已停止',
  'last-energy': '最后实测有能（无停止回告）',
}

const line = (s = '') => s

export function renderTraveler(views) {
  const out = []
  out.push('━━━ 旅客现场视图（只认真实能量测量与停档事实，App 连接不算供能）━━━')
  for (const p of views) {
    out.push(line())
    out.push(`【垫 ${p.padId} · ${p.mode === 'old' ? '旧款垫（发端输入/Q/温度）' : '新款垫（配收端功率）'}】${p.headline}`)
    if (p.receiver) {
      const pos = p.receiver.position
      out.push(`  就位接收器：${p.receiver.id}（${p.receiver.kind === 'old' ? '旧款·仅能量进入' : '新款·可报功率/温度/偏移'}${p.receiver.model ? `，${p.receiver.model}` : ''}）`
        + (pos ? `；位置偏移约 ${pos.mm == null ? '?' : pos.mm}mm（x=${pos.x ?? '?'}, y=${pos.y ?? '?'}）；干扰物：${({ none: '无', case: '充电壳', metal: '金属小物件' })[pos.object] ?? pos.object}` : '；位置未上报'))
    } else {
      out.push('  暂无接收器就位')
    }
    for (const c of p.coils) {
      const energy = c.lastCycle
        ? `最近实测 cycle=${c.lastCycle.cycle}：发端输入 ${c.lastCycle.txWatts}W，Q=${c.lastCycle.qualityFactor}，面板 ${c.lastCycle.tempC}°C（t=${c.lastCycle.at}）`
        : '暂无实测'
      out.push(`  · 线圈 ${c.coilId}：${STATUS_CN[c.status] ?? c.status}${c.deliveringNow ? ' ● 正在送能' : c.delivering ? ' ◐ 有能量证据' : ' ○ 未送能'}`)
      out.push(`      ${energy}`)
      if (c.stopRequestedAt != null || c.stoppedAt != null) {
        out.push(`      控制事实：停止请求 t=${c.stopRequestedAt ?? '-'}，实际停止回告 t=${c.stoppedAt ?? '-'}${c.stopRequestedAt != null && c.stoppedAt != null ? `（延迟 ${c.stoppedAt - c.stopRequestedAt} tick）` : ''}`)
      }
      if (c.guidance) {
        out.push(`      现场提示：${c.guidance.headline}`)
        for (const a of c.guidance.actions ?? []) out.push(`        → ${a.text}`)
      }
    }
  }
  return out.join('\n')
}

export function renderReview(review) {
  const out = []
  out.push('━━━ 维护人员复查报告 ━━━')
  out.push(`公开上限：试探最高档 ${review.guards.probeMaximumW}W；损耗异常上限 ${review.guards.lossLimitW}W；面板温度上限 ${review.guards.maximumTempC}°C；传感器误差 ${review.guards.sensorErrorW}W`)
  out.push(`判定总数 ${review.decisions.length}；当前禁止升档线圈 ${review.blockedCoils.length}；历史暂停记录 ${review.prohibitions.length}；隔离未归属报告 ${review.quarantinedRx.length}`)

  if (review.lateAttributions.length) {
    out.push(line())
    out.push('迟来报告归属（按 cycle/episode，不按到达时间）：')
    for (const l of review.lateAttributions) {
      out.push(`  · ${l.receiver} cycle=${l.cycle} 于 t=${l.arrived} 才到达 → 归属 episode ${l.episodeId} / tx ${l.txId}（旧区间，不沿用给替换接收器）`)
    }
  }
  if (review.quarantinedRx.length) {
    out.push(line())
    out.push('未归属/隔离报告：')
    for (const q of review.quarantinedRx) out.push(`  · ${q.receiver} cycle=${q.cycle} rx=${q.rxWatts ?? '?'}W arrived=${q.arrived ?? '?'}：${q.reason}`)
  }
  if (review.reservations.length) {
    out.push(line())
    out.push('冲突窗口/试探预约：')
    for (const r of review.reservations) out.push(`  · ${r.coil} [${r.start}, ${r.end}]（来源 ${r.source}）`)
  }

  for (const p of review.prohibitions) {
    out.push(line())
    out.push(`■ 禁止升档记录 ${p.blockDecisionId}：${p.padId}/${p.coilId} @测量时刻 t=${p.prohibitedAt}（${p.currentlyBlocked ? '当前仍禁止' : '已在新绑定后解除，记录留存'}）`)
    const w = p.cause.witness
    if (w.tx) {
      out.push(`  导致判定的测量组：tx ${w.txId}（${p.padId}/${p.coilId} cycle=${w.cycle}，seq=${w.tx?.seq ?? '-'} boot=${w.tx?.boot ?? '-'}，at=${w.tx?.at ?? '-'}）`)
      out.push(`    发端实测：txWatts=${w.tx.txWatts}W，Q=${w.tx.qualityFactor}，temp=${w.tx.tempC}°C`)
    }
    if (w.rx) {
      out.push(`    收端报告：${w.rx.receiver} boot=${w.rx.boot ?? '-'} rxWatts=${w.rx.rxWatts ?? '仅能量进入'}，rxAt=${w.rx.rxAt ?? '-'} arrived=${w.rx.arrived ?? '-'}${w.rx.late ? '（迟达，已归旧 episode）' : ''}${w.rx.episodeId ? `，episode=${w.rx.episodeId}` : ''}`)
    } else {
      out.push('    收端报告：无同周期功率（旧款有界估计）')
    }
    out.push(`    损耗：实测 ${w.measuredLossW ?? '-'}W${w.lossUpperW != null ? `（含传感器误差上界 ${w.lossUpperW}W）` : ''}；公开损耗上限 ${w.limits.lossLimitW}W；温度上限 ${w.limits.maximumTempC}°C`)
    out.push(`    见证独立性：${w.independent ? '独立（测量区间未与互扰试探重叠）' : '不独立（' + w.blockers.map((b) => `${b.coilId}[${b.start},${b.end}]`).join('、') + '）'}`)
    out.push('  触发原因：')
    for (const r of p.cause.reasons) out.push(`    - [${r.code}] ${r.message}`)
    const cf = p.controlFacts
    out.push(`  停档事实链：停止请求 requested=${cf.stopRequestedAt ?? '-'} → 实际停止 actual=${cf.stoppedAt ?? '-'}${cf.requestToActualTicks != null ? `（间隔 ${cf.requestToActualTicks} tick；请求本身不是输出证明）` : ''}`)
    const n = p.nextAllowed
    out.push('  下一次允许的测试范围：')
    out.push(`    · 线圈 ${n.coil}；测试档 ${n.probeTiersW.join('/')} W，最高 ≤ ${n.maxProbeLevelW}W`)
    out.push(`    · 允许偏移参考带：${n.referenceOffsetBands.map((b) => `[${b.offset[0]},${b.offset[1]}]mm`).join('、') || '无参考曲线（需先补曲线/独立试探）'}；首选中心带 ${JSON.stringify(n.preferredOffsetBand)}`)
    if (n.conflictConstraints.length) out.push(`    · 冲突约束：${n.conflictConstraints.map((c) => `避开 ${c.partnerCoil} 窗口 [${c.window[0]},${c.window[1]}] 的重叠试探`).join('；')}`)
    out.push(`    · 重试前置：${n.requiresBeforeRetry.join('；')}`)
    out.push(`    · 规则：${n.rule}`)
  }
  if (!review.prohibitions.length) out.push(line(), '（没有暂停/禁止升档记录）')
  return out.join('\n')
}

export function renderDecisionLine(d) {
  return `  ${d.id} t=${d.at} ${d.pad}/${d.coil} cycle=${d.cycle} → ${VERDICT_CN[d.verdict]}（${d.reasons.map((r) => r.code).join('、') || 'clean'}）`
}

export function renderChecks(checks) {
  const out = ['━━━ 场景自检 ━━━']
  for (const c of checks) out.push(`${c.ok ? '✅' : '❌'} ${c.name}${c.detail ? ` —— ${c.detail}` : ''}`)
  out.push(`结果：${checks.filter((c) => c.ok).length}/${checks.length} 通过`)
  return out.join('\n')
}
