import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, modelPacket } from '../preset/identity-firewall.mjs'

test('identity firewall preserves only model task fields', () => {
  const packet = modelPacket({
    objective: 'inspect', requirements: [], relevantContext: [], verification: ['check'], outputPath: 'result.md',
    agentId: 'hidden', provider: 'hidden', role: 'hidden',
  })
  assert.deepEqual(Object.keys(packet), ['objective', 'requirements', 'relevantContext', 'verification', 'outputPath'])
})

test('identity firewall rejects orchestration tools without changing safe assemblies', async () => {
  let listener
  apply({ on(_event, callback) { listener = callback } })
  const safe = { tools: [{ name: 'bash' }, { name: 'read' }] }
  assert.equal(await listener(undefined, {}, async () => safe), safe)
  await assert.rejects(listener(undefined, {}, async () => ({ tools: [{ name: 'workflow' }] })), /leaked/)
})
