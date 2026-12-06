import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Lab } from '../src/lab.mjs'
import { startHttpServer } from '../src/server.mjs'

const doc = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'))

test('HTTP 看板 API：健康、页面、命令办理与回查', async (t) => {
  const lab = new Lab(doc, { seed: 3 })
  const http = await startHttpServer(lab, { httpPort: 0 })
  t.after(() => http.close())
  const B = `http://127.0.0.1:${http.port}`

  const health = await (await fetch(`${B}/api/health`)).json()
  assert.equal(health.ok, true)
  assert.equal(health.mode, 'local-device-simulation')

  const html = await (await fetch(`${B}/`)).text()
  assert.match(html, /无线充电垫耦合测量台架/)
  assert.match(html, /维护复查/)

  const post = async (body) => {
    const r = await fetch(`${B}/api/command`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    return { status: r.status, json: await r.json() }
  }

  let r = await post({ cmd: 'attach', receiverId: 'WEB-R1', kind: 'new', padId: 'P2', x: 6, y: 2 })
  assert.equal(r.status, 200)
  r = await post({ cmd: 'probe', padId: 'P2', coilId: 'C21', levelW: 0.9 })
  assert.equal(r.json.result.decision.verdict, 'probe')

  r = await post({ cmd: 'move', receiverId: 'WEB-R1', x: 2, y: 1 })
  assert.equal(r.status, 200)
  r = await post({ cmd: 'probe', padId: 'P2', coilId: 'C21', levelW: 0.9 })
  assert.equal(r.json.result.decision.verdict, 'continue')

  r = await post({ cmd: 'object', receiverId: 'WEB-R1', object: 'metal' })
  assert.equal(r.status, 200)
  r = await post({ cmd: 'probe', padId: 'P2', coilId: 'C21', levelW: 0.9 })
  assert.equal(r.json.result.decision.verdict, 'halt')
  // HALT 后闭环停档，状态快照反映禁止与停止事实
  const state = await (await fetch(`${B}/api/state`)).json()
  const c21 = state.traveler.find((p) => p.padId === 'P2').coils.find((c) => c.coilId === 'C21')
  assert.equal(c21.blocked, true)
  assert.equal(c21.delivering, false)
  assert.ok(c21.stoppedAt != null)

  // 未知命令 → 400；未知线圈的办理 → 409 结构化错误
  const badCmd = await post({ cmd: 'frobnicate' })
  assert.equal(badCmd.status, 400)
  const badCoil = await post({ cmd: 'probe', padId: 'P1', coilId: 'C99' })
  assert.equal(badCoil.status, 409)
  assert.match(badCoil.json.error, /没有线圈/)

  const replay = await (await fetch(`${B}/api/replay`, { method: 'POST' })).json()
  assert.equal(replay.ok, true)
  assert.equal(replay.review.prohibitions.length, 1)
  assert.equal(replay.review.prohibitions[0].coilId, 'C11')
})

test('SSE 事件流推送 hello 并可关闭', async (t) => {
  const lab = new Lab(doc, { seed: 4 })
  const http = await startHttpServer(lab, { httpPort: 0 })
  t.after(() => http.close())
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 1500)
  t.after(() => clearTimeout(timer))
  const res = await fetch(`http://127.0.0.1:${http.port}/api/events`, { signal: ac.signal })
  assert.match(res.headers.get('content-type'), /text\/event-stream/)
  const reader = res.body.getReader()
  const { value } = await reader.read()
  const text = new TextDecoder().decode(value)
  assert.match(text, /event: hello/)
  await reader.cancel().catch(() => {})
})
