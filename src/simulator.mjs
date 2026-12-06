// 本机设备模拟：只在进程内/本机 TCP 上产生合成遥测，不连接任何真实设备。
//
// 物理模型与 data/inputs.json 的干净参考曲线对齐：
//  - 干净摆放时，损耗/Q 从对应参考带按偏移位置采样，数值落在公开曲线包络内；
//  - 偏移超出参考覆盖区间时按带内斜率外推（表现为可调整的定位问题）；
//  - 充电壳/金属小物件追加额外损耗、拉低 Q、抬升面板温度（异常负载）；
//  - 旧款接收器只回 “energyEntering”，新款回 rxWatts/tempC/estimatedOffset；
//  - 每次测量返回一对 tx/rx 事件（rx 的 rxAt/arrived 略晚），由 Lab 决定何时喂入 Bench。

import { DEFAULT_GUARDS, REFERENCE_BASIS_W, round, radialOffset } from './domain.mjs'

export function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const lerp = (a, b, t) => a + (b - a) * t
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

/** 按干净参考带采样某偏移下的干净损耗（基准功率）与 Q。 */
export function sampleCleanCurve(bands, offsetMm, rng = Math.random) {
  if (!bands.length) {
    // 没有参考曲线的线圈：给出典型干净量级，但台架仍会以 NO_REFERENCE_CURVE 处理。
    const d = offsetMm ?? 0
    return { lossBase: round(0.2 + d * 0.02 + (rng() - 0.5) * 0.02, 4), quality: Math.round(24 - d * 0.6), band: null }
  }
  const d = Math.max(0, offsetMm ?? 0)
  const containing = bands.find((b) => d >= b.offset[0] - 1e-9 && d <= b.offset[1] + 1e-9)
  if (containing) {
    const [o0, o1] = containing.offset
    const frac = clamp((d - o0) / Math.max(1e-9, o1 - o0), 0, 1)
    const lossBase = lerp(containing.loss[0], containing.loss[1], frac) + (rng() - 0.5) * 0.01
    const quality = lerp(containing.quality[1], containing.quality[0], frac) + (rng() - 0.5) * 0.6
    return { lossBase: round(lossBase, 4), quality: round(quality, 2), band: containing }
  }
  // 超出覆盖：用最外侧带的斜率外推。
  const last = bands[bands.length - 1]
  const [o0, o1] = last.offset
  const over = d - o1
  const lossSlope = (last.loss[1] - last.loss[0]) / Math.max(1e-9, o1 - o0)
  const qSlope = (last.quality[0] - last.quality[1]) / Math.max(1e-9, o1 - o0)
  const lossBase = last.loss[1] + lossSlope * over + (rng() - 0.5) * 0.01
  const quality = last.quality[0] + qSlope * over + (rng() - 0.5) * 0.6
  return { lossBase: round(Math.max(0.02, lossBase), 4), quality: round(quality, 2), band: last, extrapolated: true }
}

export class DeviceSimulator {
  constructor(doc = {}, { seed = 20261206 } = {}) {
    this.doc = doc
    this.guards = { ...DEFAULT_GUARDS, ...(doc.guardUnits ?? {}) }
    this.references = doc.cleanReference ?? []
    this.pads = new Map((doc.pads ?? []).map((p) => [p.id, { ...p, coils: [...(p.coils ?? [])] }]))
    this.rng = mulberry32(seed)
    this.receivers = new Map()
    this._bootSeq = 0
    this.cycleSeq = 100
    this.padBoots = new Map()
    for (const p of doc.pads ?? []) {
      this.padBoots.set(p.id, p.boot ?? (p.id === 'P1' ? 'b2' : `b${p.id.slice(1)}`))
    }
  }

  nextCycle() {
    this.cycleSeq += 1
    return this.cycleSeq
  }

  padBoot(padId) {
    return this.padBoots.get(padId) ?? `b${padId}`
  }

  /** 接入/替换一台模拟接收器。外观相同也分配新的 receiver id/boot，测量不沿用。 */
  attach({ receiverId, kind = 'new', model = null, padId, x = 0, y = 0, object = 'none', boot = null }) {
    const id = receiverId ?? `R${this.receivers.size + 1}-${Date.now() % 100000}`
    const recBoot = boot ?? `g${10 + (++this._bootSeq)}${Math.floor(this.rng() * 90)}`
    const state = {
      id,
      kind, // 'old' 仅能量进入；'new' 报功率/温度/偏移
      model: model ?? (kind === 'old' ? 'OLD-ENTRY' : 'NX-POWER'),
      padId,
      boot: recBoot,
      offset: { x: Number(x) || 0, y: Number(y) || 0 },
      object, // 'none' | 'case' | 'metal'
      placementRev: 1,
      attachedAt: 0,
    }
    this.receivers.set(id, state)
    return state
  }

  /** 同一块垫上当前就位的接收器（台架办理以 pad 上的 episode 为准）。 */
  receiverOnPad(padId) {
    return [...this.receivers.values()].filter((r) => r.padId === padId).at(-1) ?? null
  }

  setPosition(receiverId, { x, y } = {}) {
    const rec = this.receivers.get(receiverId)
    if (!rec) throw new Error(`模拟器没有接收器 ${receiverId}`)
    if (Number.isFinite(x)) rec.offset.x = Number(x)
    if (Number.isFinite(y)) rec.offset.y = Number(y)
    rec.placementRev += 1
    return rec
  }

  setObject(receiverId, object) {
    const rec = this.receivers.get(receiverId)
    if (!rec) throw new Error(`模拟器没有接收器 ${receiverId}`)
    rec.object = object
    rec.placementRev += 1
    return rec
  }

  /**
   * 产生一个功率施加周期的发端/收端事件。
   * 返回 { tx, rx, physics }；事件尚未进入 Bench，由 Lab 按顺序 handle。
   */
  measure({ padId, coilId, levelW = 0.9, t = 0, cycle = null, outputMode = 'probe' }) {
    const pad = this.pads.get(padId)
    if (!pad) throw new Error(`模拟器没有垫 ${padId}`)
    if (!pad.coils.includes(coilId)) throw new Error(`垫 ${padId} 没有线圈 ${coilId}`)
    const rec = this.receiverOnPad(padId)
    const offsetMm = rec ? radialOffset(rec.offset) : 0
    const bands = this.references.filter((r) => r.coil === coilId)
    const clean = sampleCleanCurve(bands, offsetMm, this.rng)

    const scale = levelW / REFERENCE_BASIS_W
    let loss = clean.lossBase * scale
    let quality = clean.quality
    let objectHeat = 0
    const object = rec?.object ?? 'none'
    if (object === 'case') {
      loss += (0.2 + this.rng() * 0.06) * scale
      quality -= 3 + this.rng() * 2
      objectHeat += 5
    } else if (object === 'metal') {
      loss += (0.66 + this.rng() * 0.08) * scale
      quality -= 11 + this.rng() * 3
      objectHeat += 9
    }
    loss += (this.rng() - 0.5) * 0.02
    quality += (this.rng() - 0.5) * 0.8
    loss = Math.max(0.02, round(loss, 3))
    quality = Math.round(quality)

    const txWatts = round(Math.max(0.05, levelW + (this.rng() - 0.5) * 0.03), 3)
    const couplingHeat = Math.max(0, 20 - quality) * 0.18
    const tempC = round(27 + 2.6 * levelW + objectHeat + couplingHeat + (this.rng() - 0.5) * 0.4, 1)
    const cyc = cycle ?? this.nextCycle()

    const tx = {
      pad: padId,
      coil: coilId,
      boot: this.padBoot(padId),
      seq: null,
      cycle: cyc,
      txWatts,
      qualityFactor: quality,
      tempC,
      at: t,
      outputMode,
    }

    let rx = null
    if (rec?.kind === 'new') {
      const rxWatts = round(Math.max(0, txWatts - loss + (this.rng() - 0.5) * 0.02), 3)
      const rxTemp = round(26 + loss * 5.5 + (object !== 'none' ? 3.5 : 0) + (this.rng() - 0.5) * 0.5, 1)
      const noiseX = (this.rng() - 0.5) * 0.3
      const noiseY = (this.rng() - 0.5) * 0.3
      const ex = round(rec.offset.x + noiseX, 2)
      const ey = round(rec.offset.y + noiseY, 2)
      rx = {
        receiver: rec.id,
        boot: rec.boot,
        cycle: cyc,
        rxWatts,
        tempC: rxTemp,
        rxAt: t + 1,
        arrived: t + 2,
        estimatedOffset: { x: ex, y: ey, mm: round(Math.hypot(ex, ey), 2) },
      }
    } else if (rec) {
      // 旧接收器：稍微偏心也只上报“能量进入”。
      rx = {
        receiver: rec.id,
        boot: rec.boot,
        cycle: cyc,
        rxWatts: null,
        energyEntering: true,
        rxAt: t + 1,
        arrived: t + 2,
      }
    }
    return { tx, rx, physics: { lossW: loss, quality, tempC, offsetMm, object, clean } }
  }
}
