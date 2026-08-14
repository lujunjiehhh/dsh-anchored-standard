import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative, resolve } from 'node:path'
import {
  compileWorkflowScript,
  ensureArtifactLayout,
  readTaskPacket,
  taskPacketHash,
} from './task-packet.mjs'

export const name = 'anchored-bridge'
export const inject = ['workflowEngine', 'jobs', 'shellEnv', 'agents']

const TERMINAL = new Set(['completed', 'failed', 'cancelled'])
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const writeQueues = new Map()

function stringConfig(value, field, fallback) {
  const resolved = value ?? fallback
  if (typeof resolved !== 'string' || resolved.trim().length === 0) throw new TypeError(`${name}: ${field} must be a non-empty string`)
  return resolved.trim()
}

function positiveInteger(value, field, fallback) {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 1) throw new TypeError(`${name}: ${field} must be a positive safe integer`)
  return resolved
}

function safeId(value) {
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) throw new TypeError(`${name}: invalid request id`)
  return value
}

function cwdOf(agent) { return agent?.session?.header?.cwd ?? process.cwd() }

async function writeJson(path, value) {
  const prior = writeQueues.get(path) ?? Promise.resolve()
  const queued = prior.catch(() => {}).then(async () => {
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
    const content = `${JSON.stringify(value, null, 2)}\n`
    await writeFile(temporary, content, 'utf8')
    try {
      await rename(temporary, path)
    } catch (error) {
      // Windows does not replace an existing destination with rename(). The
      // state writer owns this file, so a direct replacement is the fallback.
      if (error?.code !== 'EPERM' && error?.code !== 'EEXIST') throw error
      await writeFile(path, content, 'utf8')
      await unlink(temporary).catch(() => {})
    }
  })
  writeQueues.set(path, queued)
  try { await queued } finally { if (writeQueues.get(path) === queued) writeQueues.delete(path) }
}

function statePath(root, jobId) { return join(root, 'state', `${jobId}.json`) }

export class AnchoredBridge {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.artifactRoot = stringConfig(config.artifactRoot, 'artifactRoot', '.dsh/anchored')
    this.subagentProvider = stringConfig(config.subagentProvider, 'subagentProvider', 'spawn')
    this.maxAttempts = positiveInteger(config.maxAttempts, 'maxAttempts', 2)
    this.pollIntervalMs = positiveInteger(config.pollIntervalMs, 'pollIntervalMs', 100)
    this.promptTemplateVersion = stringConfig(config.promptTemplateVersion, 'promptTemplateVersion', 'minimal-v1')
    this.bootstrapShells = Array.isArray(config.bootstrapShells) ? [...config.bootstrapShells] : ['bash', 'pwsh']
    this.commonTools = Array.isArray(config.commonTools) ? [...config.commonTools] : ['read']
    this.roots = new Set()
    this.agents = new WeakSet()
    this.active = new Map()
    this.ticking = false
  }

  rootForCwd(cwd) { return resolve(cwd, this.artifactRoot) }

  async rememberAgent(agent) {
    this.agents.add(agent)
    const root = this.rootForCwd(cwdOf(agent))
    this.roots.add(root)
    await ensureArtifactLayout(root)
  }

  async state(root, jobId) {
    const path = statePath(root, jobId)
    await writeQueues.get(path)?.catch(() => {})
    try { return JSON.parse(await readFile(path, 'utf8')) } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
  }

  async requestDone(root, requestPath, request, extra = {}) {
    await writeJson(requestPath, { ...request, ...extra, processedAt: Date.now() })
    await this.processRoot(root)
  }

  resolveParent(request) {
    const agent = this.ctx.agents?.get?.(request.sessionId)
    if (agent !== undefined) return agent
    if (this.ctx.agent !== undefined) return this.ctx.agent
    throw new Error(`anchored request ${request.requestId} has no live session owner`)
  }

  async startTask(root, request, packetPath, current) {
    const parent = this.resolveParent(request)
    const packet = await readTaskPacket(packetPath, root, request.taskId ?? request.requestId)
    const script = compileWorkflowScript([{ id: request.taskId ?? request.requestId, dependsOn: [], packet }])
    const workflowHash = taskPacketHash({ script, promptTemplateVersion: this.promptTemplateVersion })
    const state = {
      ...current,
      requestId: request.requestId,
      taskId: request.taskId ?? request.requestId,
      status: 'running',
      attempt: (current?.attempt ?? 0) + 1,
      packetHash: taskPacketHash(packet),
      promptTemplateVersion: this.promptTemplateVersion,
      workflowHash,
      startedAt: Date.now(),
      promptAudit: {
        promptTemplateVersion: this.promptTemplateVersion,
        bootstrapTools: [...this.bootstrapShells, ...this.commonTools],
        promotedTools: [],
        packetHash: taskPacketHash(packet),
        workflowHash,
        requestId: request.requestId,
      },
    }
    await writeJson(statePath(root, state.requestId), state)
    await writeJson(join(root, 'runs', `${state.requestId}.json`), state)
    const run = this.ctx.workflowEngine.start({
      script,
      meta: { name: `anchored-${state.taskId.toLowerCase()}`, description: 'Artifact-backed task execution' },
      parent,
      subagentProvider: this.subagentProvider,
    })
    state.runId = run.id
    await writeJson(join(root, 'runs', `${state.requestId}.json`), state)
    const finalize = async () => {
      try {
        const result = await run.result
        const latest = await this.state(root, state.requestId)
        if (latest?.status === 'cancelled') {
          await writeJson(statePath(root, state.requestId), { ...state, ...latest, status: 'cancelled', finishedAt: Date.now() })
          await writeJson(join(root, 'runs', `${state.requestId}.json`), { ...state, ...latest, status: 'cancelled', finishedAt: Date.now() })
          return { status: 'killed', detail: 'workerctl cancellation' }
        }
        if (result.stopReason !== 'completed') {
          const error = result.error ?? result.stopReason
          if (state.attempt < this.maxAttempts) {
            await writeJson(statePath(root, state.requestId), { ...state, status: 'queued', error: String(error), retryAt: Date.now() })
            await writeJson(join(root, 'runs', `${state.requestId}.json`), { ...state, status: 'queued', error: String(error), retryAt: Date.now() })
            return { status: 'failed', detail: String(error) }
          }
          await writeJson(statePath(root, state.requestId), { ...state, status: 'failed', error: String(error), finishedAt: Date.now() })
          await writeJson(join(root, 'runs', `${state.requestId}.json`), { ...state, status: 'failed', error: String(error), finishedAt: Date.now() })
          return { status: 'failed', detail: String(error) }
        }
        const value = result.value?.[state.taskId] ?? result.value
        const outputPath = packet.outputPath
        await writeFile(outputPath, `# ${state.taskId}\n\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`, 'utf8')
        await writeJson(statePath(root, state.requestId), { ...state, status: 'completed', finishedAt: Date.now(), resultPath: outputPath, result: value })
        await writeJson(join(root, 'runs', `${state.requestId}.json`), { ...state, status: 'completed', finishedAt: Date.now(), resultPath: outputPath })
        return { status: 'completed', output: typeof value === 'string' ? value : JSON.stringify(value) }
      } catch (error) {
        await writeJson(statePath(root, state.requestId), { ...state, status: 'failed', finishedAt: Date.now(), error: String(error) })
        await writeJson(join(root, 'runs', `${state.requestId}.json`), { ...state, status: 'failed', finishedAt: Date.now(), error: String(error) })
        return { status: 'failed', detail: String(error) }
      } finally {
        await run.dispose()
        this.active.delete(state.requestId)
      }
    }
    // Defer settlement one microtask so the jobs registry id is recorded before
    // an already-completed workflow writes its terminal state.
    const hooks = { cancel: reason => run.cancel(reason ?? 'workerctl cancellation'), done: Promise.resolve().then(() => finalize()) }
    let registryJobId
    if (this.ctx.jobs?.start) {
      registryJobId = this.ctx.jobs.start({ kind: 'workflow', label: `anchored task ${state.taskId}`, owner: parent, run: () => hooks })
      state.registryJobId = registryJobId
      await writeJson(statePath(root, state.requestId), { ...state, registryJobId })
    }
    this.active.set(state.requestId, { root, run, hooks, registryJobId })
  }

  async processSubmit(root, request, requestPath) {
    const jobId = safeId(request.requestId)
    const existing = await this.state(root, jobId)
    if (existing && TERMINAL.has(existing.status)) return
    if (this.active.has(jobId)) return
    if (Array.isArray(request.dependsOn) && request.dependsOn.length) {
      const dependencyStates = await Promise.all(request.dependsOn.map(dependency => this.state(root, `${request.planId ?? ''}${request.planId ? '-' : ''}${dependency}`)))
      if (dependencyStates.some(dependency => dependency?.status !== 'completed')) return
    }
    const packetPath = resolve(request.path)
    const escape = relative(root, packetPath)
    if (escape === '..' || escape.startsWith('..\\') || escape.startsWith('../') || resolve(packetPath) !== packetPath) {
      throw new Error(`task path must be inside artifactRoot: ${request.path}`)
    }
    const current = existing ?? { requestId: jobId, status: 'queued', attempt: 0 }
    if (current.attempt >= this.maxAttempts && current.status === 'queued') {
      await writeJson(statePath(root, jobId), { ...current, status: 'failed', error: 'max attempts exhausted', finishedAt: Date.now() })
      return
    }
    await this.startTask(root, request, packetPath, current)
    if (!request.processedAt) await writeJson(requestPath, { ...request, processedAt: Date.now() })
  }

  async processCancel(root, request, requestPath) {
    const jobId = safeId(request.jobId)
    const runtime = this.active.get(jobId)
    if (runtime) runtime.run.cancel(request.reason ?? 'workerctl cancellation')
    const current = await this.state(root, jobId)
    if (current && !TERMINAL.has(current.status)) {
      const cancelled = { ...current, status: 'cancelled', cancelRequestedAt: Date.now() }
      await writeJson(statePath(root, jobId), cancelled)
      await writeJson(join(root, 'runs', `${jobId}.json`), cancelled)
    }
    await writeJson(requestPath, { ...request, processedAt: Date.now() })
  }

  async processRoot(root) {
    await ensureArtifactLayout(root)
    const files = (await readdir(join(root, 'requests'))).filter(file => file.endsWith('.json'))
    for (const file of files) {
      const requestPath = join(root, 'requests', file)
      let request
      try { request = JSON.parse(await readFile(requestPath, 'utf8')) } catch { continue }
      if (request.processedAt && request.command !== 'cancel') {
        if (request.command !== 'submit') continue
        const prior = await this.state(root, request.requestId)
        if (prior === undefined || TERMINAL.has(prior.status)) continue
      }
      try {
        if (request.command === 'submit') await this.processSubmit(root, request, requestPath)
        else if (request.command === 'cancel') await this.processCancel(root, request, requestPath)
        else if (request.command === 'apply') await this.processApply(root, request, requestPath)
        else throw new Error(`unsupported workerctl command: ${request.command}`)
      } catch (error) {
        const id = request.requestId ?? request.jobId ?? file.replace(/\.json$/, '')
        await writeJson(statePath(root, safeId(id)), { requestId: id, status: 'failed', attempt: 1, error: String(error), finishedAt: Date.now() })
        await writeJson(requestPath, { ...request, processedAt: Date.now(), error: String(error) })
      }
    }
  }

  async processApply(root, request, requestPath) {
    const plan = await readFile(resolve(request.path), 'utf8')
    const { parsePlanMarkdown } = await import('./task-packet.mjs')
    const tasks = parsePlanMarkdown(plan, root)
    await writeJson(join(root, 'state', `${request.requestId}.plan.json`), { requestId: request.requestId, status: 'running', taskCount: tasks.length, startedAt: Date.now() })
    for (const task of tasks) {
      const taskId = `${request.requestId}-${task.id}`
      await writeJson(join(root, 'requests', `${taskId}.json`), { command: 'submit', requestId: taskId, planId: request.requestId, taskId: task.id, dependsOn: task.dependsOn, path: join(root, 'tasks', `${task.id}.md`), sessionId: request.sessionId })
      const outputPath = relative(root, task.packet.outputPath).replaceAll('\\', '/')
      await writeFile(join(root, 'tasks', `${task.id}.md`), `# ${task.id}: ${task.packet.objective}\n\nObjective: ${task.packet.objective}\n\n## Requirements\n${task.packet.requirements.map(item => `- ${item}`).join('\n')}\n\n## Relevant Context\n${task.packet.relevantContext.map(item => `- ${item}`).join('\n')}\n\n## Verification\n${task.packet.verification.map(item => `- ${item}`).join('\n')}\n\nOutput: ${outputPath}\n`, 'utf8')
    }
    await writeJson(requestPath, { ...request, processedAt: Date.now() })
  }

  async tick() {
    if (this.ticking) return
    this.ticking = true
    try { for (const root of this.roots) await this.processRoot(root) } catch (error) { this.ctx.logger?.warn?.(`anchored bridge poll failed: ${String(error)}`) } finally { this.ticking = false }
  }

  start() {
    const timer = setInterval(() => { void this.tick() }, this.pollIntervalMs)
    this.ctx.effect?.(() => () => clearInterval(timer), `${name}: poller`)
    return timer
  }
}

export function apply(ctx, config = {}) {
  const bridge = new AnchoredBridge(ctx, config)
  ctx.jobs.attachController?.('anchored-bridge')
  ctx.on?.('agent/created', ({ agent }) => { void bridge.rememberAgent(agent) })
  ctx.on?.('tools/pre-execute', (exec, next) => {
    if (exec.agent) void bridge.rememberAgent(exec.agent)
    return next()
  })
  if (ctx.shellEnv?.register) {
    ctx.shellEnv.register({
      name: 'anchored-bridge',
      variables: {
        DSH_ANCHORED_ROOT: { description: 'Absolute artifact root for the Anchored Orchestrator.' },
        DSH_ANCHORED_WORKERCTL: { description: 'Absolute workerctl launcher path for the Anchored Orchestrator.' },
      },
      resolve(exec) {
        if (exec.agent === undefined || !bridge.agents.has(exec.agent)) return {}
        const cwd = cwdOf(exec.agent)
        return {
          DSH_ANCHORED_ROOT: bridge.rootForCwd(cwd),
          DSH_ANCHORED_WORKERCTL: fileURLToPath(new URL('./bin/workerctl.mjs', import.meta.url)),
        }
      },
    })
  }
  bridge.start()
  return bridge
}
