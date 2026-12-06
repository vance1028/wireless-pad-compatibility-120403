import test from 'node:test'
import assert from 'node:assert/strict'
import { createTcpIngestServer, sendJsonLines } from '../src/transport.mjs'
import { Bench } from '../src/domain.mjs'
import { readFile } from 'node:fs/promises'

const doc = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'))

const waitFor = async (predicate, { timeout = 3000, interval = 10 } = {}) => {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, interval))
  }
  throw new Error('等待条件超时')
}

test('TCP JSONL 任意分片到达可重组并逐条入库', async (t) => {
  const received = []
  const server = await createTcpIngestServer({
    port: 0,
    onEvent: (msg) => received.push(msg),
    onError: (err) => { throw err },
  })
  t.after(() => server.close())
  const port = server.address().port

  const messages = [
    { kind: 'note', message: 'hello-1' },
    { kind: 'note', message: 'hello-2' },
    { kind: 'note', message: 'hello-3' },
  ]
  await sendJsonLines(port, messages, { fragmentSize: 1 }) // 每字节一片
  await waitFor(() => received.length === 3)
  assert.deepEqual(received.map((m) => m.message), ['hello-1', 'hello-2', 'hello-3'])
})

test('TCP 推送完整设备事件流 → Bench 完成 cycle=501 判定（分片 7B）', async (t) => {
  const bench = new Bench()
  bench.loadDocumentConfig(doc)
  const server = await createTcpIngestServer({ port: 0, onEvent: (msg) => bench.handle(msg) })
  t.after(() => server.close())
  const port = server.address().port

  const events = [
    { kind: 'receiver', t: 200, receiver: { id: 'TCP-R1', kind: 'new', boot: 'gt1', linked: true } },
    { kind: 'episode-start', t: 200, episode: { id: 'TCP-E1', pad: 'P2', receiver: 'TCP-R1', start: 200 } },
    { kind: 'position', t: 200, receiver: 'TCP-R1', offset: { x: 1, y: 0.2 }, offsetMm: 1.02, object: 'none', confirmed: true },
    { kind: 'step', t: 201, step: { pad: 'P2', coil: 'C21', action: 'probe', start: 201, end: 207 } },
    { kind: 'tx', t: 202, tx: { pad: 'P2', coil: 'C21', boot: 'b5', cycle: 501, txWatts: 1.28, qualityFactor: 25, tempC: 33, at: 202, outputMode: 'probe' } },
    { kind: 'rx', t: 204, rx: { receiver: 'TCP-R1', boot: 'gt1', cycle: 501, rxWatts: 1.1, tempC: 31, rxAt: 203, arrived: 204, estimatedOffset: { x: 1.1, y: 0.2, mm: 1.12 } } },
  ]
  await sendJsonLines(port, events, { fragmentSize: 7 })
  await waitFor(() => bench.decisions.some((d) => d.cycle === 501))
  bench.settle()
  const d = bench.decisions.find((x) => x.cycle === 501)
  assert.equal(d.verdict, 'continue')
  const view = bench.traveler().find((p) => p.padId === 'P2').coils.find((c) => c.coilId === 'C21')
  assert.equal(view.latestDecisionId, d.id)
})
