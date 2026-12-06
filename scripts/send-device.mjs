#!/usr/bin/env node
// 独立模拟设备 → 台架 TCP JSONL 来件示例（仅 127.0.0.1）。
// 用法: node scripts/send-device.mjs --port 8788 [--chunk 16] [--http 8787]
// 默认把每条消息按 --chunk 字节极端分片写出，验证台架的分片重组与周期归属。

import { sendJsonLines } from '../src/transport.mjs'

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1]
  return fallback
}

const port = Number(arg('port', '8788'))
const chunk = Number(arg('chunk', '16'))
const httpPort = arg('http', null)

// 一组完整的本地设备事件：新接收器 TCP-R1 在 P2/C21 对中摆放，一个干净试探周期。
const events = [
  { kind: 'receiver', t: 200, receiver: { id: 'TCP-R1', kind: 'new', model: 'TCP-DEVICE-X', boot: 'gt1', linked: true } },
  { kind: 'episode-start', t: 200, episode: { id: 'TCP-E1', pad: 'P2', receiver: 'TCP-R1', start: 200 } },
  { kind: 'position', t: 200, receiver: 'TCP-R1', offset: { x: 1, y: 0.2 }, offsetMm: 1.02, object: 'none', source: 'device', confirmed: true },
  { kind: 'step', t: 201, step: { pad: 'P2', coil: 'C21', action: 'probe', start: 201, end: 207, levelW: 0.9 } },
  { kind: 'tx', t: 202, tx: { pad: 'P2', coil: 'C21', boot: 'b5', cycle: 501, txWatts: 1.28, qualityFactor: 25, tempC: 33, at: 202, outputMode: 'probe' } },
  { kind: 'rx', t: 204, rx: { receiver: 'TCP-R1', boot: 'gt1', cycle: 501, rxWatts: 1.1, tempC: 31, rxAt: 203, arrived: 204, estimatedOffset: { x: 1.1, y: 0.2, mm: 1.12 } } },
]

await sendJsonLines(port, events, { host: '127.0.0.1', fragmentSize: chunk })
console.log(`已向 127.0.0.1:${port} 发送 ${events.length} 条 JSON 行（分片 ${chunk}B/片），cycle=501`)

if (httpPort) {
  const res = await fetch(`http://127.0.0.1:${httpPort}/api/state`)
  if (res.ok) {
    const state = await res.json()
    const d = state.review.decisions.find((x) => x.cycle === 501)
    console.log('台架最新判定 cycle=501:', d ? `${d.id} ${d.verdict}（${d.reasons.join(',') || 'clean'}）` : '尚未看到该周期判定')
  } else {
    console.log('HTTP 状态查询失败:', res.status)
  }
}
