import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const bytes = name => readFile(new URL('../' + name, import.meta.url))
test('资料保留设备差异和台架记录', async () => {
  const d = JSON.parse(await bytes('data/inputs.json'))
  assert(d.rx[0].arrived>d.episodes[1].start)
  assert.notEqual(d.rx[0].receiver,d.episodes[1].receiver)
  assert(d.tx[1].txWatts-d.rx[1].rxWatts>d.guardUnits.lossLimitW)
  assert(d.steps[0].start>=d.conflicts[0].window[0]&&d.steps[0].end<=d.conflicts[0].window[1])
  assert(d.steps[1].requested<d.steps[2].actual)
})
