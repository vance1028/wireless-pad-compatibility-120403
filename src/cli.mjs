#!/usr/bin/env node
// 台架命令行入口：
//   node src/cli.mjs replay [inputs.json] [--json]   回放合成交接资料并输出判定/复查
//   node src/cli.mjs scenario                         运行两幕引导剧本（含自检）
//   node src/cli.mjs serve [--http-port 8787] [--tcp-port 8788] [--no-tcp]
//   node src/cli.mjs repl                            交互式办理（管道输入也可逐行执行）
// 全部仅连接本机模拟；不访问网络设备或外部服务。

import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { replayDocument } from './replay.mjs'
import { runGuidedScenario, runOverlapReplay, runLiveLifecycle, loadFixture, DEFAULT_FIXTURE } from './scenario.mjs'
import { startHttpServer } from './server.mjs'
import { createTcpIngestServer } from './transport.mjs'
import { Lab } from './lab.mjs'
import { renderTraveler, renderReview, renderChecks, renderDecisionLine } from './render.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

function parseArgs(argv) {
  const flags = { _: [], json: false, noTcp: false }
  for (const a of argv) {
    if (a === '--json') flags.json = true
    else if (a === '--no-tcp') flags.noTcp = true
    else if (a.startsWith('--http-port=')) flags.httpPort = Number(a.split('=')[1])
    else if (a.startsWith('--tcp-port=')) flags.tcpPort = Number(a.split('=')[1])
    else if (a === '--http-port') flags._httpNext = true
    else if (a === '--tcp-port') flags._tcpNext = true
    else if (flags._httpNext) { flags.httpPort = Number(a); flags._httpNext = false }
    else if (flags._tcpNext) { flags.tcpPort = Number(a); flags._tcpNext = false }
    else flags._.push(a)
  }
  return flags
}

const HELP = `
无线充电垫耦合测量台架（Node.js 标准库，仅本机模拟）

用法:
  node src/cli.mjs replay [资料路径] [--json]   时序回放 data/inputs.json
  node src/cli.mjs scenario                      完整引导剧本 + 25 项自检
  node src/cli.mjs serve [--http-port 8787] [--tcp-port 8788] [--no-tcp]
                                                 启动看板(HTTP/SSE)与 TCP JSONL 接入
  node src/cli.mjs repl                          交互式办理命令

REPL 命令:
  status                         旅客视图
  review                         维护复查报告
  audit [n]                      最近审计条目
  attach <pad> <receiver> [old|new] [x] [y]
  move <receiver> <x> <y>
  object <receiver> <none|case|metal>
  probe <pad> <coil> [levelW]
  charge <pad> <coil> [levelW]
  stop <pad> <coil>
  replay                         回查 data/inputs.json
  scenario                       运行引导剧本
  help / quit
`

async function cmdReplay(args) {
  const positional = args._.slice(1)
  const path = positional[0] ? (positional[0].startsWith('/') ? positional[0] : join(process.cwd(), positional[0])) : DEFAULT_FIXTURE
  const doc = await loadFixture(path)
  const bench = replayDocument(doc)
  if (args.json) {
    console.log(JSON.stringify({ traveler: bench.traveler(), review: bench.review(), decisions: bench.decisions }, null, 2))
    return 0
  }
  console.log(`回放资料：${path}`)
  console.log('判定时间线：')
  for (const d of bench.decisions) console.log(renderDecisionLine(d))
  console.log('\n' + renderTraveler(bench.traveler()))
  console.log('\n' + renderReview(bench.review()))
  return 0
}

async function cmdScenario() {
  const logs = []
  const result = await runGuidedScenario({ log: (m) => { logs.push(m); console.log(m) } })
  console.log('\n' + renderTraveler(result.actB.bench.traveler()))
  console.log('\n' + renderReview(result.actB.bench.review()))
  console.log('\n' + renderChecks(result.checks))
  const failed = result.checks.filter((c) => !c.ok)
  if (failed.length) { console.error(`\n场景自检失败 ${failed.length} 项`) ; return 1 }
  console.log('\n全部场景自检通过。')
  return 0
}

async function cmdServe(args) {
  const doc = await loadFixture(DEFAULT_FIXTURE)
  const lab = new Lab(doc, { seed: 7 })
  // 预置两台“已连接但未供能”的模拟接收器，打开看板即可看到连接≠送电。
  lab.attach({ receiverId: 'R-DEMO-NEW', kind: 'new', model: 'NX-Power-3', padId: 'P2', x: 1, y: 0, at: 1 })
  lab.attach({ receiverId: 'R-DEMO-OLD', kind: 'old', model: 'OLD-ENTRY', padId: 'P1', x: 0.5, y: 0, at: 2 })
  lab.startRealtime({ intervalMs: 1000 })

  const http = await startHttpServer(lab, { httpPort: args.httpPort ?? 8787 })
  console.log(`\n台架看板（旅客 + 维护）: http://127.0.0.1:${http.port}/`)

  let tcp = null
  if (!args.noTcp) {
    const tcpPort = args.tcpPort ?? 8788
    tcp = await createTcpIngestServer({
      port: tcpPort,
      onEvent: (msg) => {
        if (Array.isArray(msg?.events)) for (const e of msg.events) lab.ingest(e)
        else lab.ingest(msg)
      },
      onError: (err, line) => console.error('TCP 事件解析失败:', err.message, typeof line === 'string' ? line.slice(0, 120) : ''),
    })
    console.log(`TCP JSONL 设备接入: 127.0.0.1:${tcp.address().port}（每行一个事件，支持分片）`)
    console.log('示例: node scripts/send-device.mjs --port ' + tcp.address().port)
  }
  console.log('仅监听回环地址；Ctrl+C 退出。\n')

  const shutdown = async () => {
    lab.stopRealtime()
    await http.close()
    if (tcp) await new Promise((r) => tcp.close(r))
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  // 保持事件循环
  await new Promise(() => {})
}

async function runRepl() {
  const doc = await loadFixture(DEFAULT_FIXTURE)
  const lab = new Lab(doc, { seed: 11 })
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'bench> ' })
  console.log(HELP)
  rl.prompt()
  rl.on('line', async (raw) => {
    const line = raw.trim()
    if (!line) { rl.prompt(); return }
    const [cmd, ...a] = line.split(/\s+/)
    try {
      switch (cmd) {
        case 'help': console.log(HELP); break
        case 'quit': case 'exit': rl.close(); return
        case 'status': console.log(renderTraveler(lab.bench.traveler())); break
        case 'review': console.log(renderReview(lab.bench.review())); break
        case 'audit': {
          const n = Number(a[0]) || 20
          for (const e of lab.bench.audit.slice(-n).reverse()) console.log(`#${e.seq} t=${e.t} ${e.type} ${e.message}`)
          break
        }
        case 'attach': {
          const [pad, rid, kind = 'new', x = 0, y = 0] = a
          if (!pad || !rid) throw new Error('用法: attach <pad> <receiver> [old|new] [x] [y]')
          const rec = lab.attach({ padId: pad, receiverId: rid, kind: kind === 'old' ? 'old' : 'new', x: Number(x), y: Number(y) })
          console.log(`已接入 ${rec.id} → ${pad}（${rec.kind}，偏移 ${rec.offset.x},${rec.offset.y}）；当前仅连接，未供能`)
          break
        }
        case 'move': {
          const [rid, x, y] = a
          if (!rid) throw new Error('用法: move <receiver> <x> <y>')
          const rec = lab.move(rid, Number(x), Number(y))
          console.log(`已移动 ${rid} → (${rec.offset.x}, ${rec.offset.y})；旧绑定失效，请重新 probe`)
          break
        }
        case 'object': {
          const [rid, obj] = a
          if (!rid || !['none', 'case', 'metal'].includes(obj)) throw new Error('用法: object <receiver> <none|case|metal>')
          lab.setObject(rid, obj)
          console.log(`${rid} 干扰物事实 = ${obj}`)
          break
        }
        case 'probe': {
          const [pad, coil, lvl] = a
          const r = lab.probe({ padId: pad, coilId: coil, levelW: lvl ? Number(lvl) : 0.9 })
          if (!r.ok) { console.log('试探未执行:', JSON.stringify(r.check ?? r.error)); break }
          console.log(renderDecisionLine(r.decision))
          console.log(r.decision.guidance.headline)
          for (const act of r.decision.guidance.actions ?? []) console.log('  →', act.text)
          break
        }
        case 'charge': {
          const [pad, coil, lvl] = a
          const r = lab.charge({ padId: pad, coilId: coil, levelW: lvl ? Number(lvl) : 1.3 })
          console.log(r.ok ? `已进入继续充电档 ${pad}/${coil}` : `充电被拒绝: ${r.error}`)
          if (r.decision) console.log(renderDecisionLine(r.decision))
          break
        }
        case 'stop': {
          const [pad, coil] = a
          const f = lab.stop({ padId: pad, coilId: coil })
          console.log(`停止请求 t=${f.requestedAt}，实际停止事实 t=${f.stoppedAt}`)
          break
        }
        case 'replay': {
          const act = runOverlapReplay(doc, { log: () => {} })
          console.log(renderReview(act.review))
          break
        }
        case 'scenario': {
          const res = await runGuidedScenario({ log: (m) => console.log(m) })
          console.log(renderChecks(res.checks))
          break
        }
        default: console.log(`未知命令 ${cmd}，输入 help`)
      }
    } catch (err) {
      console.error('命令错误:', err.message)
    }
    rl.prompt()
  })
  rl.on('close', () => process.exit(0))
}

const args = parseArgs(process.argv.slice(2))
const command = args._[0]
if (command === 'replay') process.exitCode = await cmdReplay(args)
else if (command === 'scenario') process.exitCode = await cmdScenario()
else if (command === 'serve') await cmdServe(args)
else if (command === 'repl') await runRepl()
else { console.log(HELP); if (command) process.exitCode = 1 }
