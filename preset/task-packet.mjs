import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, normalize, relative, resolve } from 'node:path'

export const ARTIFACT_DIRS = ['tasks', 'requests', 'runs', 'results', 'state', 'audit']

const MODEL_FIELDS = ['objective', 'requirements', 'relevantContext', 'verification', 'outputPath']
const FORBIDDEN_FIELDS = new Set(['agent', 'agentId', 'agent_id', 'parent', 'role', 'persona', 'provider', 'model', 'timeout', 'retry', 'concurrency', 'sessionId', 'runId'])

function nonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError(`task packet ${field} must be a non-empty string`)
  return value.trim()
}

function stringArray(value, field, required = false) {
  if (value === undefined && !required) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.trim().length === 0)) {
    throw new TypeError(`task packet ${field} must be an array of non-empty strings`)
  }
  return value.map(item => item.trim())
}

export function assertArtifactPath(root, requested) {
  const candidate = nonEmptyString(requested, 'outputPath')
  if (isAbsolute(candidate)) throw new TypeError('artifact path must be relative to artifactRoot')
  const absoluteRoot = resolve(root)
  const rootRelative = candidate.replace(/^\.dsh[\\/]anchored[\\/]/, '')
  const absolute = resolve(absoluteRoot, rootRelative)
  const escape = relative(absoluteRoot, absolute)
  if (escape === '..' || escape.startsWith(`..${relative('', '')}`) || isAbsolute(escape)) {
    throw new TypeError(`artifact path escapes artifactRoot: ${candidate}`)
  }
  return normalize(absolute)
}

export function validateTaskPacket(raw, root) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('task packet must be an object')
  const unknown = Object.keys(raw).filter(key => !MODEL_FIELDS.includes(key) && !FORBIDDEN_FIELDS.has(key))
  if (unknown.length > 0) throw new TypeError(`task packet has unsupported fields: ${unknown.join(', ')}`)
  const packet = {
    objective: nonEmptyString(raw.objective, 'objective'),
    requirements: stringArray(raw.requirements, 'requirements'),
    relevantContext: stringArray(raw.relevantContext, 'relevantContext'),
    verification: stringArray(raw.verification, 'verification', true),
    outputPath: assertArtifactPath(root, raw.outputPath),
  }
  if (!packet.verification.length) throw new TypeError('task packet verification must not be empty')
  return Object.freeze(packet)
}

export function taskPacketHash(packet) {
  return createHash('sha256').update(JSON.stringify(packet)).digest('hex')
}

export function compileWorkerPrompt(packet) {
  const lines = [
    packet.objective,
    '',
    'Requirements:',
    ...packet.requirements.map(item => `- ${item}`),
    '',
    'Relevant context:',
    ...packet.relevantContext.map(item => `- ${item}`),
    '',
    'Verification:',
    ...packet.verification.map(item => `- ${item}`),
    '',
    `Write the result to: ${packet.outputPath}`,
    'Return a concise summary after the artifact is written.',
  ]
  return lines.join('\n')
}

export async function ensureArtifactLayout(root) {
  await mkdir(root, { recursive: true })
  await Promise.all(ARTIFACT_DIRS.map(directory => mkdir(join(root, directory), { recursive: true })))
}

function parseList(lines) {
  return lines
    .filter(line => /^\s*[-*]\s+/.test(line))
    .map(line => line.replace(/^\s*[-*]\s+/, '').trim())
    .filter(Boolean)
}

export function parseTaskMarkdown(text, root, fallbackId = 'TASK') {
  const jsonFence = text.match(/```json\s*([\s\S]*?)```/i)
  if (jsonFence) return validateTaskPacket(JSON.parse(jsonFence[1]), root)
  const lines = text.split(/\r?\n/)
  const heading = lines.find(line => /^#\s+/.test(line))
  const objectiveLine = lines.find(line => /^\s*objective\s*:/i.test(line))
  const requirementsAt = lines.findIndex(line => /^##\s+requirements?\s*$/i.test(line))
  const contextAt = lines.findIndex(line => /^##\s+(relevant\s+)?context\s*$/i.test(line))
  const verificationAt = lines.findIndex(line => /^##\s+verification\s*$/i.test(line))
  const outputLine = lines.find(line => /^\s*(outputPath|output)\s*:/i.test(line))
  const section = (start, end) => start < 0 ? [] : parseList(lines.slice(start + 1, end < 0 ? lines.length : end))
  const nextSection = index => [requirementsAt, contextAt, verificationAt].filter(value => value > index).sort((a, b) => a - b)[0] ?? lines.length
  const id = heading?.replace(/^#\s+/, '').split(/[: -]/, 1)[0]?.trim() || fallbackId
  const objective = objectiveLine?.replace(/^\s*objective\s*:\s*/i, '').trim()
    || heading?.replace(/^#\s+/, '').replace(/^\S+\s*[:\-]\s*/, '').trim()
  const outputPath = outputLine?.replace(/^\s*(outputPath|output)\s*:\s*/i, '').trim()
    || `.dsh/anchored/results/${id}.md`
  return validateTaskPacket({
    objective,
    requirements: section(requirementsAt, nextSection(requirementsAt)),
    relevantContext: section(contextAt, nextSection(contextAt)),
    verification: section(verificationAt, nextSection(verificationAt)),
    outputPath,
  }, root)
}

export async function readTaskPacket(filePath, root, fallbackId) {
  return parseTaskMarkdown(await readFile(filePath, 'utf8'), root, fallbackId)
}

export function parsePlanMarkdown(text, root) {
  const jsonFence = text.match(/```json\s*([\s\S]*?)```/i)
  if (jsonFence) {
    const parsed = JSON.parse(jsonFence[1])
    if (!Array.isArray(parsed.tasks)) throw new TypeError('plan JSON must contain tasks')
    return parsed.tasks.map((task, index) => ({
      id: nonEmptyString(task.id ?? `T${String(index + 1).padStart(3, '0')}`, 'task id'),
      dependsOn: stringArray(task.dependsOn, 'dependsOn'),
      packet: validateTaskPacket({
        objective: task.objective,
        requirements: task.requirements,
        relevantContext: task.relevantContext,
        verification: task.verification,
        outputPath: task.outputPath || `.dsh/anchored/results/${task.id ?? `T${String(index + 1).padStart(3, '0')}`}.md`,
      }, root),
    }))
  }
  const lines = text.split(/\r?\n/)
  const tasks = []
  let current
  const flush = () => { if (current) tasks.push(current); current = undefined }
  for (const line of lines) {
    const heading = line.match(/^##\s+([^:]+?)(?:\s*:\s*(.*))?\s*$/)
    const sectionHeading = /^(requirements?|verification|relevant\s+context|context)$/i.test(heading?.[1]?.trim() ?? '')
    if (heading && !sectionHeading) {
      flush()
      current = { id: heading[1].trim(), objective: heading[2]?.trim() ?? '', requirements: [], relevantContext: [], verification: [], dependsOn: [] }
      continue
    }
    if (!current) continue
    const field = line.match(/^\s*(objective|dependsOn|outputPath)\s*:\s*(.*)$/i)
    if (field) {
      const key = field[1].toLowerCase()
      if (key === 'dependson') current.dependsOn = field[2].split(',').map(item => item.trim()).filter(Boolean)
      else current[key] = field[2].trim()
    }
    if (/^##\s+requirements?\s*$/i.test(line)) current._section = 'requirements'
    else if (/^##\s+(relevant\s+)?context\s*$/i.test(line)) current._section = 'relevantContext'
    else if (/^##\s+verification\s*$/i.test(line)) current._section = 'verification'
    else if (current._section && /^\s*[-*]\s+/.test(line)) current[current._section].push(line.replace(/^\s*[-*]\s+/, '').trim())
  }
  flush()
  if (!tasks.length) throw new TypeError('plan must contain at least one ## task section')
  return tasks.map(task => ({
    id: nonEmptyString(task.id, 'task id'),
    dependsOn: task.dependsOn,
    packet: validateTaskPacket({
      objective: task.objective,
      requirements: task.requirements,
      relevantContext: task.relevantContext,
      verification: task.verification,
      outputPath: task.outputPath || `.dsh/anchored/results/${task.id}.md`,
    }, root),
  }))
}

function topologicalBatches(tasks) {
  const ids = new Set(tasks.map(task => task.id))
  for (const task of tasks) for (const dependency of task.dependsOn) if (!ids.has(dependency)) throw new TypeError(`unknown task dependency: ${dependency}`)
  const remaining = new Map(tasks.map(task => [task.id, task]))
  const batches = []
  while (remaining.size) {
    const ready = [...remaining.values()].filter(task => task.dependsOn.every(dependency => !remaining.has(dependency)))
    if (!ready.length) throw new TypeError('plan dependencies contain a cycle')
    batches.push(ready)
    for (const task of ready) remaining.delete(task.id)
  }
  return batches
}

export function compileWorkflowScript(tasks) {
  const batches = topologicalBatches(tasks)
  const lines = ['const results = {}']
  for (const batch of batches) {
    if (batch.length > 1) {
      lines.push(`const batch = await parallel([${batch.map(task => `() => agent(${JSON.stringify(compileWorkerPrompt(task.packet))}, { label: ${JSON.stringify(task.id)} })`).join(', ')}])`)
      for (const [index, task] of batch.entries()) lines.push(`results[${JSON.stringify(task.id)}] = batch[${index}]`)
    } else {
      const task = batch[0]
      lines.push(`const ${safeIdentifier(task.id)} = await pipeline([null], async () => agent(${JSON.stringify(compileWorkerPrompt(task.packet))}, { label: ${JSON.stringify(task.id)} }))`)
      lines.push(`results[${JSON.stringify(task.id)}] = ${safeIdentifier(task.id)}[0]`)
    }
  }
  lines.push('return results')
  return lines.join('\n')
}

function safeIdentifier(value) {
  return `task_${value.replace(/[^a-zA-Z0-9_$]/g, '_')}`
}
