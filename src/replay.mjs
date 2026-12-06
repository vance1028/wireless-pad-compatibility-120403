// data/inputs.json 的时序回放：把合成资料按“台架可见时间”合并为事件流喂给 Bench。
//
// 关键顺序约定：
//  - episode 按 start/end 产生就位区间；
//  - tx 以发端测量时刻 at 可见；
//  - rx 以到达时刻 arrived 才进入台架（但其归属用 rxAt/cycle/episode 判断）；
//  - step：probe 用 start 登记窗口，limit 用 requested（意图），stopped 用 actual（停档事实）。
// 资料中没有的测量绝不编造（例如 P2 C21 只有 probe 窗口记录，就不产生 P2 判定）。

import { Bench } from './domain.mjs'

/** 把整份资料展开为带排序键的事件列表。 */
export function timelineFromDocument(doc) {
  const events = []
  const push = (t, order, kind, payload) => events.push({ t, order, kind, ...payload })

  for (const ep of doc.episodes ?? []) {
    push(ep.start, 0, 'episode-start', { episode: ep })
    if (ep.end != null) push(ep.end, 6, 'episode-end', { episodeId: ep.id })
  }
  for (const tx of doc.tx ?? []) {
    push(tx.at, 1, 'tx', { tx })
  }
  for (const rx of doc.rx ?? []) {
    push(rx.arrived, 2, 'rx', { rx })
  }
  for (const step of doc.steps ?? []) {
    if (step.action === 'probe') push(step.start, 3, 'step', { step })
    else if (step.action === 'limit') push(step.requested ?? step.start ?? 0, 3, 'step', { step })
    else if (step.action === 'stopped') push(step.actual ?? step.requested ?? 0, 4, 'step', { step })
    else push(step.at ?? step.start ?? 0, 3, 'step', { step })
  }

  events.sort((a, b) => a.t - b.t || a.order - b.order)
  return events
}

/** 构造一个已加载资料配置的 Bench（不喂事件）。 */
export function benchFromDocument(doc) {
  const bench = new Bench()
  bench.loadDocumentConfig(doc)
  return bench
}

/** 完整回放一份资料，返回结算后的 Bench（可用 bench.review()/traveler()）。 */
export function replayDocument(doc, { bench = null, onEvent = null } = {}) {
  const b = bench ?? benchFromDocument(doc)
  for (const ev of timelineFromDocument(doc)) {
    b.handle(ev)
    onEvent?.(ev, b)
  }
  b.settle()
  return b
}
