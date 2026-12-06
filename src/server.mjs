// 本机台架 HTTP 服务（仅绑定 127.0.0.1）：
//   GET  /                旅客/维护一体看板（web/index.html，零外部依赖）
//   GET  /api/health      健康与模式
//   GET  /api/state       台架完整快照（旅客视图 + 维护复查 + 审计）
//   GET  /api/traveler    旅客视图
//   GET  /api/review      维护复查报告
//   GET  /api/events      SSE 事件流（审计/判定/变更）
//   POST /api/command     办理动作（接入/移动/干扰物/试探/充电/停止）
//   POST /api/replay      用 data/inputs.json 做一次独立回查（不影响实时台架）

import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { replayDocument } from './replay.mjs'
import { loadFixture, DEFAULT_FIXTURE } from './scenario.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const INDEX_HTML = join(HERE, '..', 'web', 'index.html')

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('请求体过大')); req.destroy()(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (err) { reject(err) }
    })
    req.on('error', reject)
  })
}

export function createHttpApp(lab, { fixturePath = DEFAULT_FIXTURE } = {}) {
  let htmlCache = null
  const getHtml = async () => (htmlCache ??= await readFile(INDEX_HTML, 'utf8'))

  const handleCommand = async (body) => {
    switch (body.cmd) {
      case 'attach': {
        const receiverId = body.receiverId ?? `R${Date.now().toString(36)}`
        const rec = lab.attach({
          receiverId,
          kind: body.kind === 'old' ? 'old' : 'new',
          model: body.model,
          padId: body.padId ?? 'P2',
          x: Number(body.x ?? 0),
          y: Number(body.y ?? 0),
          object: body.object ?? 'none',
          boot: body.boot,
        })
        return { ok: true, result: { receiver: rec.id, padId: rec.padId, kind: rec.kind } }
      }
      case 'move':
        return { ok: true, result: lab.move(body.receiverId, Number(body.x ?? 0), Number(body.y ?? 0)) }
      case 'object':
        if (!['none', 'case', 'metal'].includes(body.object)) throw new Error('object 必须是 none/case/metal')
        return { ok: true, result: lab.setObject(body.receiverId, body.object) }
      case 'probe':
        return { ok: true, result: lab.probe({
          padId: body.padId, coilId: body.coilId, receiverId: body.receiverId,
          levelW: body.levelW ?? 0.9, duration: body.duration ?? 6,
        }) }
      case 'charge':
        return { ok: true, result: lab.charge({ padId: body.padId, coilId: body.coilId, levelW: body.levelW ?? 1.3 }) }
      case 'stop':
        return { ok: true, result: lab.stop({ padId: body.padId, coilId: body.coilId, reason: body.reason }) }
      default:
        throw new Error(`未知命令 ${body.cmd}`)
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const path = url.pathname
    try {
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(await getHtml())
        return
      }
      if (req.method === 'GET' && path === '/api/health') {
        sendJson(res, 200, { ok: true, mode: 'local-device-simulation', host: '127.0.0.1', t: lab.t })
        return
      }
      if (req.method === 'GET' && path === '/api/state') {
        sendJson(res, 200, lab.snapshot())
        return
      }
      if (req.method === 'GET' && path === '/api/traveler') {
        sendJson(res, 200, { traveler: lab.bench.traveler() })
        return
      }
      if (req.method === 'GET' && path === '/api/review') {
        sendJson(res, 200, lab.bench.review())
        return
      }
      if (req.method === 'GET' && path === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        })
        res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ t: lab.t })}\n\n`)
        const push = (type) => (payload) => {
          try { res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`) } catch { /* 连接已关闭 */ }
        }
        const onAudit = push('audit')
        const onDecision = push('decision')
        const onChange = push('change')
        lab.bench.on('audit', onAudit)
        lab.bench.on('decision', onDecision)
        lab.bench.on('change', onChange)
        const hb = setInterval(() => { try { res.write(': ping\n\n') } catch { /* noop */ } }, 15000)
        req.on('close', () => {
          clearInterval(hb)
          lab.bench.off('audit', onAudit)
          lab.bench.off('decision', onDecision)
          lab.bench.off('change', onChange)
        })
        return
      }
      if (req.method === 'POST' && path === '/api/command') {
        const body = await readBody(req)
        const out = await handleCommand(body)
        out.state = lab.snapshot()
        if (out.result && out.result.ok === false) {
          const reason = out.result.error
            ?? (out.result.check ? `试探被调度拒绝：${out.result.check.reason}${out.result.check.suggestion ? `；建议线圈 ${out.result.check.suggestion}` : ''}` : '操作未执行')
          sendJson(res, 409, { ok: false, error: reason, result: out.result, state: out.state })
          return
        }
        sendJson(res, 200, out)
        return
      }
      if (req.method === 'POST' && path === '/api/replay') {
        const doc = await loadFixture(fixturePath)
        const replayBench = replayDocument(doc)
        sendJson(res, 200, { ok: true, review: replayBench.review(), traveler: replayBench.traveler() })
        return
      }
      sendJson(res, 404, { ok: false, error: `未找到 ${path}` })
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message ?? String(err) })
    }
  })

  return { server, fixturePath }
}

export function startHttpServer(lab, { httpPort = 0, host = '127.0.0.1', fixturePath = DEFAULT_FIXTURE } = {}) {
  const { server } = createHttpApp(lab, { fixturePath })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(httpPort, host, () => {
      const addr = server.address()
      resolve({ server, host, port: addr.port, close: () => new Promise((r) => server.close(r)) })
    })
  })
}
