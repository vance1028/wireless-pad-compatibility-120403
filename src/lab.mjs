// Lab：把本地设备模拟器与台架核心接成一个可办理的实验台。
// 所有设备事件经同一 Bench 入库判定；Lab 不直接改写判定状态。
// 脚本化场景用显式逻辑 tick；HTTP 服务可用 startRealtime() 按秒产生周期遥测。

import { EventEmitter } from 'node:events'
import { Bench, probeTiers, VERDICT } from './domain.mjs'
import { DeviceSimulator } from './simulator.mjs'

export class Lab extends EventEmitter {
  constructor(doc, { seed = 20261206 } = {}) {
    super()
    this.doc = doc
    this.bench = new Bench()
    this.bench.loadDocumentConfig(doc)
    this.sim = new DeviceSimulator(doc, { seed })
    this.t = 0
    this.actionStep = 8 // 连续人工操作之间的逻辑 tick 步长（大于试探窗口时长）
    // 实时模式下持续供能的线圈：key `${pad}:${coil}` -> { mode, levelW }
    this.running = new Map()
    this._timer = null
    this._autoStopped = new Set()
    this.bench.on('audit', (e) => this.emit('audit', e))
    this.bench.on('change', (e) => this.emit('change', e))
    // 判定 HALT → 台架闭环执行停档（limit 请求 + stopped 事实），并撤掉持续供能。
    this.bench.on('decision', (d) => {
      this.emit('decision', d)
      if (d.verdict === VERDICT.HALT && !this._autoStopped.has(d.id)) {
        this._autoStopped.add(d.id)
        this.stop({ padId: d.pad, coilId: d.coil, at: Number.isFinite(d.at) ? d.at : this.t, reason: `halt-${d.id}` })
      }
    })
  }

  setTime(t) {
    this.t = Math.max(this.t, Math.round(t))
    this.bench.setClock(this.t)
    return this.t
  }

  /** 没有显式时间的操作（HTTP/REPL 连续办理）按一个办理步长推进逻辑时钟，避免相邻试探窗口误判重叠。 */
  resolveAt(at) {
    if (at != null) return this.setTime(at)
    this.t += this.actionStep
    this.bench.setClock(this.t)
    return this.t
  }

  /** 外部 TCP 设备事件入口：先把逻辑时钟对齐到事件时间，再入库。 */
  ingest(event) {
    if (event && Number.isFinite(event.t)) this.setTime(event.t)
    this.bench.handle(event)
    return this
  }

  // -- 设备接入与物理事实（旅客动作/模拟干扰） ------------------------------
  attach(spec) {
    const t = this.resolveAt(spec.at)
    const rec = this.sim.attach(spec)
    this.bench.handle({ kind: 'receiver', t, receiver: { id: rec.id, kind: rec.kind, model: rec.model, boot: rec.boot, linked: true } })
    this.bench.handle({
      kind: 'episode-start', t,
      episode: { id: spec.episodeId ?? `EP-${rec.id}-${t}`, pad: spec.padId, receiver: rec.id, start: t },
    })
    this.bench.handle({
      kind: 'position', t, receiver: rec.id,
      offset: rec.offset, offsetMm: Math.hypot(rec.offset.x, rec.offset.y),
      object: rec.object, source: spec.positionSource ?? 'operator', confirmed: true,
    })
    this.emit('lab-event', { type: 'attach', receiver: rec })
    return rec
  }

  move(receiverId, x, y, { at, source = 'traveler' } = {}) {
    const t = this.resolveAt(at)
    const rec = this.sim.setPosition(receiverId, { x, y })
    this.bench.handle({
      kind: 'position', t, receiver: receiverId,
      offset: { x: rec.offset.x, y: rec.offset.y }, offsetMm: Math.hypot(rec.offset.x, rec.offset.y),
      object: rec.object, source, confirmed: true,
    })
    this.emit('lab-event', { type: 'move', receiver: rec })
    return rec
  }

  setObject(receiverId, object, { at } = {}) {
    const t = this.resolveAt(at)
    const rec = this.sim.setObject(receiverId, object)
    this.bench.handle({
      kind: 'position', t, receiver: receiverId,
      offset: { x: rec.offset.x, y: rec.offset.y }, offsetMm: Math.hypot(rec.offset.x, rec.offset.y),
      object: rec.object, source: 'operator', confirmed: true,
    })
    this.emit('lab-event', { type: 'object', receiver: rec, object })
    return rec
  }

  // -- 办理流程 -------------------------------------------------------------
  /** 打开一张办理单（开始用垫）。 */
  openCase(padId, receiverId, coilId = null, { at } = {}) {
    const t = this.resolveAt(at)
    return this.bench.openCase({ padId, receiverId, coilId, t })
  }

  /**
   * 低能试探：先过冲突调度，再让模拟器产生一个功率周期并把 tx/rx 喂入 Bench。
   * 返回 { ok, probe?, evaluation?, decision?, check? }。
   */
  probe({ padId, coilId, receiverId = null, levelW = null, at = null, duration = 6, caseId = null } = {}) {
    const t = this.resolveAt(at)
    const level = levelW ?? probeTiers(this.bench.guards)[1] ?? 0.9
    if (!this.bench.pads.has(padId)) return { ok: false, error: `未知垫 ${padId}` }
    if (!this.bench.coil(padId, coilId)) return { ok: false, error: `垫 ${padId} 没有线圈 ${coilId}` }
    const rec = receiverId ? this.sim.receivers.get(receiverId) : this.sim.receiverOnPad(padId)
    if (!rec) return { ok: false, error: `垫 ${padId} 上没有就位的模拟接收器，请先接入` }

    const probe = this.bench.requestProbe({ padId, coilId, at: t, duration, levelW: level, caseId })
    if (!probe.ok) return { ok: false, stage: 'schedule', check: probe }

    const cycle = this.sim.nextCycle()
    const { tx, rx, physics } = this.sim.measure({ padId, coilId, levelW: level, t: t + 1, cycle, outputMode: 'probe' })
    // tx 时刻落在窗口内；按物理顺序先 tx 后 rx（rxAt=t+2）。
    this.bench.handle({ kind: 'tx', t: tx.at, tx })
    if (rx) this.bench.handle({ kind: 'rx', t: rx.arrived, rx })
    this.bench.settle()

    const evaluation = this.bench.evaluations.at(-1)
    const decision = this.bench.decisions.at(-1)
    if (caseId && decision) this.bench.attachDecisionToCase(decision, caseId)
    // 试探是短窗口：不把线圈置为持续供能；窗口结束由时钟/视图按区间解释。
    this.running.delete(`${padId}:${coilId}`)
    this.emit('lab-event', { type: 'probe-done', padId, coilId, decision })
    return { ok: true, probe, physics, evaluation, decision }
  }

  /** 核对通过后继续充电：登记 charge 档并产生一个实测周期作为本次见证，随后进入实时周期。 */
  charge({ padId, coilId, levelW = 1.3, at = null, caseId = null } = {}) {
    const t = this.resolveAt(at)
    const coil = this.bench.coil(padId, coilId)
    if (!coil) return { ok: false, error: `垫 ${padId} 没有线圈 ${coilId}` }
    const latest = this.bench.decisions.filter((d) => d.pad === padId && d.coil === coilId).at(-1)
    if (latest && latest.verdict === VERDICT.HALT) {
      return { ok: false, error: `${padId}/${coilId} 已被判定暂停升档（${latest.id}），需按维护复查范围处理后重新办理`, decision: latest }
    }
    this.bench.requestCharge({ padId, coilId, at: t, levelW })
    this.running.set(`${padId}:${coilId}`, { mode: 'charge', levelW })
    const cycle = this.sim.nextCycle()
    const { tx, rx } = this.sim.measure({ padId, coilId, levelW, t: t + 1, cycle, outputMode: 'charge' })
    this.bench.handle({ kind: 'tx', t: tx.at, tx })
    if (rx) this.bench.handle({ kind: 'rx', t: rx.arrived, rx })
    this.bench.settle()
    const decision = this.bench.decisions.at(-1)
    if (caseId && decision) this.bench.attachDecisionToCase(decision, caseId)
    this.emit('lab-event', { type: 'charge-started', padId, coilId })
    return { ok: true, decision }
  }

  /** 停止送能：limit 请求 + stopped 事实（逻辑上间隔 2 tick）。 */
  stop({ padId, coilId, at = null, reason = null } = {}) {
    const t = this.resolveAt(at)
    this.running.delete(`${padId}:${coilId}`)
    const facts = this.bench.requestStop({ padId, coilId, at: t, latency: 2, reason })
    this.setTime(facts.stoppedAt)
    this.emit('lab-event', { type: 'stopped', padId, coilId, ...facts })
    return { ok: true, ...facts }
  }

  /** 位置调整后重新办理：新办理单 + 一次低能试探。 */
  reprocess(padId, coilId, { receiverId = null, levelW = null, at = null } = {}) {
    const rec = receiverId ? this.sim.receivers.get(receiverId) : this.sim.receiverOnPad(padId)
    if (!rec) return { ok: false, error: `垫 ${padId} 上没有接收器` }
    const t = this.resolveAt(at)
    const c = this.openCase(padId, rec.id, coilId, { at: t })
    return this.probe({ padId, coilId, receiverId: rec.id, levelW, at: t + 1, caseId: c.id })
  }

  // -- 实时模式（HTTP 台架使用） -------------------------------------------
  startRealtime({ intervalMs = 1000 } = {}) {
    if (this._timer) return
    this._timer = setInterval(() => this.tick(), intervalMs)
    this._timer.unref?.()
  }

  stopRealtime() {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
  }

  /** 一个实时 tick：为每个持续充电线圈产生一个周期测量。 */
  tick() {
    this.t += 1
    this.bench.setClock(this.t)
    for (const [key, run] of this.running) {
      const [padId, coilId] = key.split(':')
      const rec = this.sim.receiverOnPad(padId)
      if (!rec) { this.running.delete(key); continue }
      const cycle = this.sim.nextCycle()
      const { tx, rx } = this.sim.measure({ padId, coilId, levelW: run.levelW, t: this.t, cycle, outputMode: run.mode })
      this.bench.handle({ kind: 'tx', t: this.t, tx })
      if (rx) this.bench.handle({ kind: 'rx', t: rx.arrived, rx })
      this.bench.settle()
    }
    this.emit('tick', { t: this.t })
  }

  snapshot() {
    return this.bench.snapshot()
  }
}

export { VERDICT }
