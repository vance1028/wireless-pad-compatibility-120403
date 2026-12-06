import test from 'node:test'
import assert from 'node:assert/strict'
import { runGuidedScenario } from '../src/scenario.mjs'

test('引导剧本两幕全部自检通过（25 项）', async () => {
  const logs = []
  const result = await runGuidedScenario({ log: (m) => logs.push(m) })
  const failed = result.checks.filter((c) => !c.ok)
  assert.deepEqual(failed, [], `失败检查: ${failed.map((c) => c.name + ' :: ' + c.detail).join('；')}`)
  assert.ok(result.checks.length >= 25)
  // 关键叙事都在日志/结果中
  assert.ok(logs.some((m) => m.includes('OFFSET_OUTSIDE_REFERENCE') || m.includes('偏心')))
  assert.ok(result.actA.review.prohibitions.some((p) => p.coilId === 'C11'))
  assert.ok(result.actB.review.prohibitions.some((p) => p.coilId === 'C21'))
})
