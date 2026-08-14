import assert from 'node:assert/strict'
import test from 'node:test'
import { compileWorkerPrompt, compileWorkflowScript, parsePlanMarkdown, validateTaskPacket } from '../preset/task-packet.mjs'

const root = 'C:/fixture/.dsh/anchored'

test('task packets reject missing verification and identity fields never reach the worker prompt', () => {
  assert.throws(() => validateTaskPacket({ objective: 'inspect', requirements: [], outputPath: 'results/a.md' }, root), /verification/)
  const packet = validateTaskPacket({
    objective: 'inspect auth',
    requirements: ['find refresh state'],
    relevantContext: ['packages/auth'],
    verification: ['write findings'],
    outputPath: '.dsh/anchored/results/T001.md',
    provider: 'hidden',
    agentId: 'hidden',
  }, root)
  const prompt = compileWorkerPrompt(packet)
  assert.match(prompt, /inspect auth/)
  assert.doesNotMatch(prompt, /hidden|provider|agentId/)
})

test('task packets reject traversal and plans compile official combinators', () => {
  assert.throws(() => validateTaskPacket({ objective: 'x', verification: ['y'], outputPath: '../outside.md' }, root), /escapes/)
  const plan = `# Plan\n\n## T001: inspect\n## Verification\n- record result\n\n## T002: test\ndependsOn: T001\n## Verification\n- run tests\n`
  const tasks = parsePlanMarkdown(plan, root)
  assert.equal(tasks.length, 2)
  const script = compileWorkflowScript(tasks)
  assert.match(script, /parallel|pipeline/)
  assert.match(script, /agent\(/)
})

test('JSON plans keep scheduler fields out of task packets', () => {
  const plan = parsePlanMarkdown('```json\n{"tasks":[{"id":"T001","dependsOn":[],"objective":"inspect","verification":["record"]}]}\n```', root)
  assert.equal(plan[0].id, 'T001')
  assert.equal(plan[0].packet.objective, 'inspect')
  assert.equal('id' in plan[0].packet, false)
})
