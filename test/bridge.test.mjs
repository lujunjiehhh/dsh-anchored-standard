import assert from 'node:assert/strict'
import { mkdtemp, readFile, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AnchoredBridge } from '../preset/anchored-bridge.mjs'

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'anchored-'))
  const root = join(cwd, '.dsh', 'anchored')
  await mkdir(join(root, 'tasks'), { recursive: true })
  await mkdir(join(root, 'requests'), { recursive: true })
  await mkdir(join(root, 'state'), { recursive: true })
  await writeFile(join(root, 'tasks', 'T001.md'), '# T001: inspect\n\nObjective: inspect\n\n## Verification\n- record result\n\nOutput: results/T001.md\n')
  const callbacks = new Map()
  const parent = { id: 'session-1', session: { header: { id: 'session-1', cwd } } }
  const run = { result: Promise.resolve({ stopReason: 'completed', value: { T001: 'done' }, agentsStarted: 1 }), dispose: async () => {}, cancel: () => {} }
  const ctx = {
    workflowEngine: { start(request) { ctx.started = request; return run } },
    agents: { get() { return parent } },
    jobs: { start(spec) { ctx.jobHooks = spec.run(); return 'workflow-1' } },
    logger: { warn() {} },
    on(event, callback) { callbacks.set(event, callback); return () => callbacks.delete(event) },
    effect() {},
  }
  return { cwd, root, parent, ctx, callbacks }
}

test('bridge submits through workflowEngine, persists state, and writes the result artifact', async () => {
  const f = await fixture()
  const bridge = new AnchoredBridge(f.ctx, { artifactRoot: '.dsh/anchored', pollIntervalMs: 10 })
  bridge.roots.add(f.root)
  await writeFile(join(f.root, 'requests', 'job-1.json'), JSON.stringify({ command: 'submit', requestId: 'job-1', path: join(f.root, 'tasks', 'T001.md'), sessionId: 'session-1' }))
  await bridge.processRoot(f.root)
  await f.ctx.jobHooks.done
  const state = JSON.parse(await readFile(join(f.root, 'state', 'job-1.json'), 'utf8'))
  assert.equal(state.status, 'completed', JSON.stringify(state))
  assert.equal(state.registryJobId, 'workflow-1')
  assert.match(await readFile(join(f.root, 'results', 'T001.md'), 'utf8'), /done/)
  assert.equal(f.ctx.started.parent, f.parent)
  assert.match(f.ctx.started.script, /agent\(/)
})

test('bridge cancellation maps to the workflow run cancel path', async () => {
  const f = await fixture()
  let cancelled = false
  f.ctx.workflowEngine.start = () => ({
    result: new Promise(() => {}),
    dispose: async () => {},
    cancel: () => { cancelled = true },
  })
  const bridge = new AnchoredBridge(f.ctx, { artifactRoot: '.dsh/anchored' })
  bridge.roots.add(f.root)
  await writeFile(join(f.root, 'requests', 'job-2.json'), JSON.stringify({ command: 'submit', requestId: 'job-2', path: join(f.root, 'tasks', 'T001.md'), sessionId: 'session-1' }))
  await bridge.processRoot(f.root)
  await writeFile(join(f.root, 'requests', 'cancel-1.json'), JSON.stringify({ command: 'cancel', requestId: 'cancel-1', jobId: 'job-2' }))
  await bridge.processRoot(f.root)
  assert.equal(cancelled, true)
})

test('a fresh bridge resumes a non-terminal request from durable state', async () => {
  const f = await fixture()
  await writeFile(join(f.root, 'state', 'job-restart.json'), JSON.stringify({ requestId: 'job-restart', status: 'running', attempt: 1 }))
  await writeFile(join(f.root, 'requests', 'job-restart.json'), JSON.stringify({ command: 'submit', requestId: 'job-restart', path: join(f.root, 'tasks', 'T001.md'), sessionId: 'session-1', processedAt: Date.now() }))
  const bridge = new AnchoredBridge(f.ctx, { artifactRoot: '.dsh/anchored' })
  bridge.roots.add(f.root)
  await bridge.processRoot(f.root)
  await f.ctx.jobHooks.done
  const state = JSON.parse(await readFile(join(f.root, 'state', 'job-restart.json'), 'utf8'))
  assert.equal(state.status, 'completed')
  assert.equal(state.attempt, 2)
})

test('apply preserves DAG order while independent execution stays in the workflow engine', async () => {
  const f = await fixture()
  const starts = []
  const hooks = []
  f.ctx.workflowEngine.start = request => {
    starts.push(request)
    return { id: `run-${starts.length}`, result: Promise.resolve({ stopReason: 'completed', value: 'done', agentsStarted: 1 }), dispose: async () => {}, cancel: () => {} }
  }
  f.ctx.jobs.start = spec => { const job = spec.run(); hooks.push(job); return `workflow-${hooks.length}` }
  const planPath = join(f.root, 'PLAN.md')
  await writeFile(planPath, '# Plan\n\n## T001: inspect\n## Verification\n- record\n\n## T002: verify\ndependsOn: T001\n## Verification\n- test\n')
  await writeFile(join(f.root, 'requests', 'plan-1.json'), JSON.stringify({ command: 'apply', requestId: 'plan-1', path: planPath, sessionId: 'session-1' }))
  const bridge = new AnchoredBridge(f.ctx, { artifactRoot: '.dsh/anchored' })
  bridge.roots.add(f.root)
  await bridge.processRoot(f.root)
  await bridge.processRoot(f.root)
  await hooks[0].done
  await bridge.processRoot(f.root)
  await hooks[1].done
  assert.equal(starts.length, 2)
  assert.match(starts[0].script, /T001/)
  assert.match(starts[1].script, /T002/)
})
