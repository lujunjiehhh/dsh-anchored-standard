import { appendFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export const name = 'anchored-drift-monitor'

const DEFAULT_DRIFT = {
  warningScore: 0.5,
  repeatToolCalls: 3,
  repeatReads: 4,
  repeatBuilds: 3,
  approvalRequests: 2,
}

function sessionIdOf(agent) { return agent?.session?.header?.id ?? agent?.id ?? 'unknown' }
function cwdOf(agent) { return agent?.session?.header?.cwd ?? process.cwd() }
function textOf(value) {
  try { return JSON.stringify(value) } catch { return String(value) }
}

export class DriftMonitor {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.artifactRoot = config.artifactRoot ?? '.dsh/anchored'
    this.drift = { ...DEFAULT_DRIFT, ...(config.drift ?? {}) }
    this.metrics = new Map()
    this.warned = new Set()
    this.pending = Promise.resolve()
  }

  metric(agent) {
    const id = sessionIdOf(agent)
    let metric = this.metrics.get(id)
    if (!metric) {
      metric = { letMe: 0, weNeed: 0, lets: 0, toolCalls: 0, repeatToolCalls: 0, reads: 0, builds: 0, approvals: 0, retries: 0, startedAt: Date.now(), lastTool: undefined }
      this.metrics.set(id, metric)
    }
    return metric
  }

  score(metric) {
    const repeat = Math.max(0, metric.repeatToolCalls - this.drift.repeatToolCalls + 1)
    const reads = Math.max(0, metric.reads - this.drift.repeatReads + 1)
    const builds = Math.max(0, metric.builds - this.drift.repeatBuilds + 1)
    const approvals = Math.max(0, metric.approvals - this.drift.approvalRequests + 1)
    return Math.min(1, repeat * 0.2 + reads * 0.1 + builds * 0.15 + approvals * 0.1 + metric.letMe * 0.01)
  }

  async record(agent, kind, detail = {}) {
    const metric = this.metric(agent)
    const score = this.score(metric)
    const record = { time: Date.now(), sessionId: sessionIdOf(agent), kind, score, metrics: { ...metric }, ...detail }
    const directory = resolve(cwdOf(agent), this.artifactRoot, 'audit')
    await mkdir(directory, { recursive: true })
    await appendFile(join(directory, `${sessionIdOf(agent)}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8')
    if (score >= this.drift.warningScore && !this.warned.has(sessionIdOf(agent))) {
      this.warned.add(sessionIdOf(agent))
      this.ctx.logger?.warn?.({ type: 'anchored-drift-warning', sessionId: sessionIdOf(agent), score, metrics: { ...metric } })
    }
  }

  enqueue(agent, kind, detail) {
    this.pending = this.pending.then(() => this.record(agent, kind, detail)).catch(error => {
      this.ctx.logger?.warn?.(`anchored drift audit write failed: ${String(error)}`)
    })
    return this.pending
  }

  flush() { return this.pending }

  apply() {
    this.ctx.on('session/event', (session, event) => {
      const agent = this.ctx.agents?.get?.(session.header.id)
      const metric = this.metric(agent ?? { id: session.header.id, session })
      const body = textOf(event)
      metric.letMe += (body.match(/\blet me\b/gi) ?? []).length
      metric.weNeed += (body.match(/\bwe need\b/gi) ?? []).length
      metric.lets += (body.match(/\blet['’]s\b/gi) ?? []).length
      if (event.type === 'tool/call') metric.toolCalls += 1
      if (/approval|question/i.test(event.type)) metric.approvals += 1
      void this.enqueue(agent ?? { id: session.header.id, session }, 'session-event', { eventType: event.type })
    })
    this.ctx.on('tools/pre-execute', (exec, next) => {
      const metric = this.metric(exec.agent)
      const tool = exec.name
      if (metric.lastTool === tool) metric.repeatToolCalls += 1
      metric.lastTool = tool
      if (/^(read|grep|glob|search)/i.test(tool)) metric.reads += 1
      if (/build|test|check|compile/i.test(tool)) metric.builds += 1
      void this.enqueue(exec.agent, 'tool-pre', { tool })
      return next()
    })
    this.ctx.on('tools/post-execute', (exec, result, next) => {
      if (result?.isError) this.metric(exec.agent).retries += 1
      void this.enqueue(exec.agent, 'tool-post', { tool: exec.name, error: result?.isError === true })
      return next()
    })
  }
}

export function apply(ctx, config) {
  const monitor = new DriftMonitor(ctx, config)
  monitor.apply()
  return monitor
}
