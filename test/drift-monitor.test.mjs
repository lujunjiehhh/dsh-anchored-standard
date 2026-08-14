import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DriftMonitor } from '../preset/drift-monitor.mjs'

test('drift monitor writes replayable metrics and warns without changing execution', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'drift-'))
  const listeners = new Map()
  const warnings = []
  const ctx = {
    on(event, callback) { listeners.set(event, callback) },
    logger: { warn(value) { warnings.push(value) } },
    agents: { get() { return undefined } },
  }
  const monitor = new DriftMonitor(ctx, { artifactRoot: '.dsh/anchored', drift: { warningScore: 0.01 } })
  monitor.apply()
  const agent = { id: 's1', session: { header: { id: 's1', cwd } } }
  const pre = listeners.get('tools/pre-execute')
  for (let i = 0; i < 4; i++) await pre({ agent, name: 'read' }, async () => ({ kind: 'allow' }))
  await monitor.flush()
  const directory = join(cwd, '.dsh', 'anchored', 'audit')
  const files = await readdir(directory)
  assert.equal(files.length, 1)
  assert.match(await readFile(join(directory, files[0]), 'utf8'), /"kind":"tool-pre"/)
  assert.ok(warnings.length >= 1)
})
